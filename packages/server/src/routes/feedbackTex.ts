import type { FastifyInstance } from 'fastify';
import { MAX_NOTE_BODY, parseFeedbackTex, TexParseError } from '@grade/shared';
import { authOf, requireStaff } from '../access.ts';
import type { Deps } from '../app.ts';
import { many } from '../db.ts';
import { HttpError } from '../http.ts';
import { applyTexBlocks, etagOf, feedbackTexOf } from '../layers/texSync.ts';
import { ensureLayer, makeReturn } from './feedback.ts';

const MAX_FILE = 256 * 1024;

/**
 * External editors (ARCHITECTURE.md §6): GET and PUT feedback.tex per
 * submission, with a personal token or a session. A PUT is refused (412)
 * unless If-Match carries the current ETag, and stays a draft unless it asks
 * to return.
 */
export function feedbackTexRoutes(deps: Deps) {
  const { db, layers } = deps;
  const returnSubmission = makeReturn(deps);

  const problemsOf = (submissionId: string) =>
    many<{ id: string; label: string }>(
      db,
      `select p.id, p.label from problem p join submission s on s.assignment_id = p.assignment_id
        where s.id = $1 order by p.position`,
      [submissionId],
    );

  return async (app: FastifyInstance) => {
    app.addContentTypeParser(['text/plain', 'text/x-tex', 'application/x-tex'], { parseAs: 'string', bodyLimit: MAX_FILE }, (_req, body, done) =>
      done(null, body),
    );

    app.get('/api/submissions/:submissionId/feedback.tex', async (req, reply) => {
      requireStaff(req);
      const { submissionId } = req.params as { submissionId: string };
      const layerId = await ensureLayer(db, submissionId);
      const problems = await problemsOf(submissionId);
      const text = await layers.read(layerId, (doc) => feedbackTexOf(doc, problems));
      reply.header('etag', etagOf(text)).type('text/x-tex; charset=utf-8');
      return text;
    });

    app.put('/api/submissions/:submissionId/feedback.tex', async (req, reply) => {
      requireStaff(req);
      const auth = authOf(req);
      const { submissionId } = req.params as { submissionId: string };
      if (typeof req.body !== 'string') throw new HttpError(415, 'Send the file as text/x-tex or text/plain');
      const ifMatch = req.headers['if-match'];
      if (!ifMatch) throw new HttpError(412, 'If-Match is required: GET the file first and send its ETag');
      const problems = await problemsOf(submissionId);

      let blocks;
      try {
        blocks = parseFeedbackTex(req.body, new Set(problems.map((p) => p.label)));
      } catch (err) {
        if (err instanceof TexParseError) throw new HttpError(422, err.message);
        throw err;
      }
      const tooLong = blocks.find((b) => b.text.length > MAX_NOTE_BODY);
      if (tooLong) throw new HttpError(422, `a note is longer than ${MAX_NOTE_BODY} characters`);

      const layerId = await ensureLayer(db, submissionId);
      let stats = { kept: 0, written: 0, removed: 0 };
      // Check and apply in one synchronous transaction on the live document,
      // so no browser edit can slip in between.
      await layers.change(layerId, (doc) => {
        const current = etagOf(feedbackTexOf(doc, problems));
        if (ifMatch !== current) throw new HttpError(412, 'The feedback changed since you downloaded it. GET it again and merge.');
        stats = applyTexBlocks(doc, blocks, problems, auth.person.id);
      });
      if (stats.written + stats.removed > 0) {
        await db.query(
          `update feedback_layer set last_edit_at = now(), claimed_by = coalesce(claimed_by, $2),
                  claimed_at = coalesce(claimed_at, now()) where id = $1`,
          [layerId, auth.person.id],
        );
      }
      const returned = (req.query as { return?: string }).return === 'true' ? await returnSubmission(submissionId, auth.person.id) : null;
      const text = await layers.read(layerId, (doc) => feedbackTexOf(doc, problems));
      reply.header('etag', etagOf(text));
      return { ...stats, etag: etagOf(text), returned: returned !== null };
    });
  };
}
