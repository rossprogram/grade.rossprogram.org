import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { idParamsOf, resolveAccess } from './access.ts';
import { loadSession, loadToken, SESSION_COOKIE } from './auth.ts';
import type { Config } from './config.ts';
import type { Pool } from './db.ts';
import { forbidden, HttpError, notFound, unauthorized } from './http.ts';
import type { Jobs } from './jobs.ts';
import type { LayerHost } from './layers/host.ts';
import type { Mailer } from './mail.ts';
import { assignmentRoutes } from './routes/assignments.ts';
import { authRoutes } from './routes/auth.ts';
import { courseRoutes } from './routes/courses.ts';
import { feedbackRoutes } from './routes/feedback.ts';
import { progressRoutes } from './routes/progress.ts';
import { tokenRoutes } from './routes/tokens.ts';
import { chatRoutes } from './routes/chat.ts';
import { regionRoutes } from './routes/regions.ts';
import { feedbackTexRoutes } from './routes/feedbackTex.ts';
import { submissionRoutes } from './routes/submissions.ts';
import type { Storage } from './storage.ts';

export type Deps = { config: Config; db: Pool; storage: Storage; jobs: Jobs; mailer: Mailer; layers: LayerHost };

/** Routes reachable without a session. */
const PUBLIC = new Set(['/api/auth/request', '/api/auth/verify', '/api/health']);
/** Mutations still allowed while a superuser is viewing as someone else. */
const READ_ONLY_ALLOWED = new Set(['/api/auth/view-as', '/api/auth/logout']);
/** The only routes a personal API token can reach (§3). */
export const TOKEN_ROUTES = new Set(['/api/submissions/:submissionId/feedback.tex', '/api/assignments/:assignmentId/export.zip']);

export type RouteInfo = { method: string; url: string; websocket: boolean };

export async function buildApp(deps: Deps, opts: { logger?: boolean; onRoute?: (r: RouteInfo) => void } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    // The privacy policy says IP addresses are not stored: log requests without them.
    logger: opts.logger
      ? {
          serializers: {
            req: (req) => ({ method: req.method, url: req.url.replace(/\?.*$/, '') }),
            res: (res) => ({ statusCode: res.statusCode }),
          },
        }
      : false,
    trustProxy: true,
    bodyLimit: 1024 * 1024,
  });
  // Tests list every route to check each one's access rules.
  if (opts.onRoute) {
    const report = opts.onRoute;
    app.addHook('onRoute', (r) => {
      for (const method of [r.method].flat()) report({ method, url: r.url, websocket: Boolean((r as { websocket?: boolean }).websocket) });
    });
  }
  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 4 * 1024 * 1024 } });

  app.decorateRequest('auth', null);
  app.decorateRequest('access', null);

  app.addHook('onRequest', async (req) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (bearer && TOKEN_ROUTES.has(req.routeOptions.url ?? '')) {
      req.auth = await loadToken(deps.db, bearer);
      if (!req.auth) throw unauthorized();
      return;
    }
    const token = req.cookies[SESSION_COOKIE];
    if (token) req.auth = await loadSession(deps.db, token);
  });

  app.addHook('preHandler', async (req) => {
    const path = req.routeOptions.url ?? '';
    if (!path.startsWith('/api/')) return;
    const mutating = req.method !== 'GET' && req.method !== 'HEAD';
    // Cookie auth + SameSite=Lax, plus an Origin check on every mutation (§3)
    // and on WebSocket upgrades, which browsers send cross-site with cookies.
    // A bearer token isn't sent automatically by browsers, so it needs no Origin check.
    if ((mutating || req.headers.upgrade?.toLowerCase() === 'websocket') && req.auth?.via !== 'token') {
      const origin = req.headers.origin;
      if (!origin || new URL(origin).host !== req.headers.host) throw forbidden('Bad origin');
    }
    if (PUBLIC.has(path)) return;
    if (!req.auth) throw unauthorized();
    if (mutating && req.auth.readOnly && !READ_ONLY_ALLOWED.has(path)) {
      throw forbidden('Read-only while viewing as someone else');
    }
    const ids = idParamsOf(req.params);
    if (ids) {
      req.access = await resolveAccess(deps.db, req.auth.person, ids);
      if (!req.access) throw notFound();
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: (err as Error).message });
    req.log.error(err);
    if (!deps.config.production) console.error(err);
    return reply.status(500).send({ error: 'Something went wrong' });
  });

  app.get('/api/health', async () => ({ ok: true }));
  await app.register(authRoutes(deps));
  await app.register(courseRoutes(deps));
  await app.register(assignmentRoutes(deps));
  await app.register(submissionRoutes(deps));
  await app.register(feedbackRoutes(deps));
  await app.register(progressRoutes(deps));
  await app.register(tokenRoutes(deps));
  await app.register(chatRoutes(deps));
  await app.register(regionRoutes(deps));
  await app.register(feedbackTexRoutes(deps));

  // Production: serve the built client, with the SPA's index for unknown paths.
  const dist = deps.config.clientDist && resolve(deps.config.clientDist);
  if (dist && existsSync(dist)) {
    await app.register(fastifyStatic, { root: dist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || (req.method !== 'GET' && req.method !== 'HEAD')) return reply.status(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  }
  return app;
}
