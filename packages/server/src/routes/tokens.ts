import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authOf } from '../access.ts';
import type { Deps } from '../app.ts';
import { newToken, sha256 } from '../auth.ts';
import { many, one } from '../db.ts';
import { forbidden, isUuid, notFound, parse } from '../http.ts';

/**
 * Personal API tokens for external editors (§3). The token is shown once at
 * creation; only its hash is stored. It reaches only the feedback.tex and
 * export routes, with its owner's per-course access.
 */
export function tokenRoutes({ db }: Deps) {
  return async (app: FastifyInstance) => {
    app.get('/api/tokens', async (req) => {
      const auth = authOf(req);
      return many(
        db,
        `select id, label, created_at as "createdAt", last_used_at as "lastUsedAt" from api_token
          where person_id = $1 order by created_at desc`,
        [auth.actor.id],
      );
    });

    app.post('/api/tokens', async (req) => {
      const auth = authOf(req);
      if (auth.readOnly) throw forbidden();
      const { label } = parse(z.object({ label: z.string().trim().max(100).default('') }), req.body);
      const token = `grade_${newToken()}`;
      const row = await one<{ id: string }>(db, 'insert into api_token (token_hash, person_id, label) values ($1, $2, $3) returning id', [
        sha256(token),
        auth.actor.id,
        label,
      ]);
      return { id: row!.id, label, token };
    });

    app.delete('/api/tokens/:tokenId', async (req) => {
      const { tokenId } = req.params as { tokenId: string };
      if (!isUuid(tokenId)) throw notFound();
      const r = await db.query('delete from api_token where id = $1 and person_id = $2', [tokenId, authOf(req).actor.id]);
      if (!r.rowCount) throw notFound();
      return { ok: true };
    });
  };
}
