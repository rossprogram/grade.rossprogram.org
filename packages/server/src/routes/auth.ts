import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authOf } from '../access.ts';
import {
  CODE_MAX_ATTEMPTS,
  CODE_TTL_MS,
  CODE_WINDOW_MS,
  codeHash,
  CODES_PER_EMAIL,
  newCode,
  newToken,
  normalizeEmail,
  RateLimiter,
  safeEqual,
  SESSION_COOKIE,
  SESSION_MAX_AGE_S,
  sha256,
} from '../auth.ts';
import type { Deps } from '../app.ts';
import { many, one, tx } from '../db.ts';
import { badRequest, forbidden, HttpError, isUuid, notFound, parse } from '../http.ts';

const EmailBody = z.object({ email: z.string().trim().pipe(z.email().max(320)) });
const VerifyBody = z.object({ email: z.string().max(320), code: z.string().regex(/^\d{6}$/, 'six digits') });
const WRONG_CODE = 'That code is wrong or has expired. Request a new one.';

export function authRoutes({ db, config, mailer, layers }: Deps) {
  const requestLimit = new RateLimiter(config.authRequestsPerIp, CODE_WINDOW_MS);
  const verifyLimit = new RateLimiter(2 * config.authRequestsPerIp, CODE_WINDOW_MS);

  return async (app: FastifyInstance) => {
    /**
     * Step 1 of login. The response is the same whether or not the email is
     * rostered, so the endpoint can't be used to discover who is enrolled.
     */
    app.post('/api/auth/request', async (req) => {
      if (!requestLimit.hit(req.ip)) throw new HttpError(429, 'Too many requests. Try again later.');
      const email = normalizeEmail(parse(EmailBody, req.body).email);
      const eligible = await one(
        db,
        `select 1 from person p
          where p.email = $1 and (p.is_superuser or exists (select 1 from membership m where m.person_id = p.id and course_open(m.course_id)))`,
        [email],
      );
      if (eligible) {
        const code = newCode();
        const issued = await tx(db, async (c) => {
          await c.query('select pg_advisory_xact_lock(hashtext($1))', [email]);
          const recent = await one<{ n: number }>(
            c,
            `select count(*)::int as n from login_code where email = $1 and created_at > now() - make_interval(secs => $2)`,
            [email, CODE_WINDOW_MS / 1000],
          );
          if ((recent?.n ?? 0) >= CODES_PER_EMAIL) return false;
          // A new code invalidates any earlier one.
          await c.query('update login_code set expires_at = now() where email = $1 and consumed_at is null and expires_at > now()', [
            email,
          ]);
          await c.query(
            `insert into login_code (email, code_hash, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
            [email, codeHash(config.secret, email, code), CODE_TTL_MS / 1000],
          );
          return true;
        });
        // (new) Sent inline rather than queued, so the plaintext code is never stored in the job table.
        if (issued) {
          await mailer.send({
            to: email,
            subject: `Your sign-in code: ${code}`,
            text:
              `Your code for ${config.publicUrl.replace(/^https?:\/\//, '')} is\n\n    ${code}\n\n` +
              `It works once, for the next 10 minutes. If you didn't ask for it, you can ignore this email.\n`,
          });
        }
      }
      return { ok: true };
    });

    /** Step 2: the attempt limit is the real protection, enforced in the same transaction as the comparison. */
    app.post('/api/auth/verify', async (req, reply) => {
      if (!verifyLimit.hit(req.ip)) throw new HttpError(429, 'Too many attempts. Try again later.');
      const body = parse(VerifyBody, req.body);
      const email = normalizeEmail(body.email);
      const token = newToken();
      const ok = await tx(db, async (c) => {
        const row = await one<{ id: string; code_hash: Buffer; attempts: number }>(
          c,
          `select id, code_hash, attempts from login_code
            where email = $1 and consumed_at is null and expires_at > now()
            order by created_at desc limit 1 for update`,
          [email],
        );
        if (!row || row.attempts >= CODE_MAX_ATTEMPTS) return false;
        await c.query('update login_code set attempts = attempts + 1 where id = $1', [row.id]);
        if (!safeEqual(row.code_hash, codeHash(config.secret, email, body.code))) return false;
        await c.query('update login_code set consumed_at = now() where id = $1', [row.id]);
        const person = await one<{ id: string }>(c, 'select id from person where email = $1', [email]);
        if (!person) return false;
        await c.query('insert into session (token_hash, person_id) values ($1, $2)', [sha256(token), person.id]);
        return true;
      });
      if (!ok) throw badRequest(WRONG_CODE);
      reply.setCookie(SESSION_COOKIE, token, {
        path: '/',
        httpOnly: true,
        secure: config.cookieSecure,
        sameSite: 'lax',
        maxAge: SESSION_MAX_AGE_S,
      });
      return { ok: true };
    });

    app.post('/api/auth/logout', async (req, reply) => {
      await db.query('delete from session where id = $1', [authOf(req).sessionId]);
      layers.disconnectSession(authOf(req).sessionId);
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { ok: true };
    });

    /** Superuser only: read another person's view. Writes are refused until it's cleared. */
    app.post('/api/auth/view-as', async (req) => {
      const auth = authOf(req);
      if (!auth.actor.is_superuser) throw forbidden();
      const { personId } = parse(z.object({ personId: z.string().nullable() }), req.body);
      if (personId !== null && !isUuid(personId)) throw notFound();
      const target = personId && personId !== auth.actor.id ? personId : null;
      if (target && !(await one(db, 'select 1 from person where id = $1', [target]))) throw notFound();
      await db.query('update session set view_as_person_id = $1 where id = $2', [target, auth.sessionId]);
      // Open sockets carry the old identity's access; make them reconnect.
      layers.disconnectSession(auth.sessionId);
      return { ok: true };
    });

    app.get('/api/me', async (req) => {
      const auth = authOf(req);
      const p = auth.person;
      const courses = await many<{ id: string; title: string; role: string | null }>(
        db,
        p.is_superuser
          ? `select c.id, c.title, m.role from course c
               left join membership m on m.course_id = c.id and m.person_id = $1
              order by c.created_at desc`
          : `select c.id, c.title, m.role from membership m join course c on c.id = m.course_id
              where m.person_id = $1 and course_open(c.id) order by c.created_at desc`,
        [p.id],
      );
      const prefs = await one<{ notify_messages: boolean }>(db, 'select notify_messages from person where id = $1', [p.id]);
      return {
        person: { id: p.id, email: p.email, name: p.name, isSuperuser: p.is_superuser },
        preferences: { notifyMessages: prefs?.notify_messages ?? true },
        viewingAs: auth.readOnly ? { actorName: auth.actor.name || auth.actor.email } : null,
        canViewAs: auth.actor.is_superuser,
        courses,
      };
    });

    /** Your own preferences (refused while viewing as someone, like every write). */
    app.patch('/api/me/preferences', async (req) => {
      const { notifyMessages } = parse(z.object({ notifyMessages: z.boolean() }), req.body);
      await db.query('update person set notify_messages = $2 where id = $1', [authOf(req).person.id, notifyMessages]);
      return { notifyMessages };
    });

    /** Superuser: everyone, for the view-as picker. */
    app.get('/api/people', async (req) => {
      if (!authOf(req).actor.is_superuser) throw forbidden();
      return many(
        db,
        `select p.id, p.email, p.name, p.is_superuser as "isSuperuser",
                coalesce(json_agg(json_build_object('courseId', c.id, 'course', c.title, 'role', m.role))
                  filter (where c.id is not null), '[]') as memberships
           from person p
           left join membership m on m.person_id = p.id
           left join course c on c.id = m.course_id
          group by p.id order by p.name, p.email`,
      );
    });
  };
}
