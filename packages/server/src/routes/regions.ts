import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authOf, requireStaff } from '../access.ts';
import type { Deps } from '../app.ts';
import { many, one } from '../db.ts';
import { badRequest, isUuid, notFound, parse } from '../http.ts';

const Start = z.object({ page: z.number().int().min(0), y: z.number().min(0).max(20_000) });

/**
 * Problem regions (§5.4): where each problem starts in a submission. A
 * navigation aid only: the viewer always loads the whole document, so a
 * wrong start costs one scroll, and a grader fixes it with one drag.
 */
export function regionRoutes({ db }: Deps) {
  return async (app: FastifyInstance) => {
    app.get('/api/submissions/:submissionId/regions', async (req) => {
      requireStaff(req);
      const { submissionId } = req.params as { submissionId: string };
      return many(
        db,
        'select problem_id as "problemId", page, y, source from problem_region where submission_id = $1',
        [submissionId],
      );
    });

    /** A grader sets a start: always a staff row, which the model never replaces. */
    app.put('/api/submissions/:submissionId/regions/:problemId', async (req) => {
      requireStaff(req);
      const { submissionId, problemId } = req.params as { submissionId: string; problemId: string };
      if (!isUuid(problemId)) throw notFound();
      const { page, y } = parse(Start, req.body);
      const s = await one<{ page_count: number | null; ok: boolean }>(
        db,
        `select s.page_count, exists (select 1 from problem p where p.id = $2 and p.assignment_id = s.assignment_id) as ok
           from submission s where s.id = $1`,
        [submissionId, problemId],
      );
      if (!s!.ok) throw notFound();
      if (s!.page_count === null || page >= s!.page_count) throw badRequest('No such page');
      await db.query(
        `insert into problem_region (submission_id, problem_id, page, y, source, updated_by) values ($1, $2, $3, $4, 'staff', $5)
         on conflict (submission_id, problem_id) do update
           set page = excluded.page, y = excluded.y, source = 'staff', updated_by = excluded.updated_by, updated_at = now()`,
        [submissionId, problemId, page, y, authOf(req).person.id],
      );
      return { ok: true };
    });

    app.delete('/api/submissions/:submissionId/regions/:problemId', async (req) => {
      requireStaff(req);
      const { submissionId, problemId } = req.params as { submissionId: string; problemId: string };
      if (!isUuid(problemId)) throw notFound();
      await db.query('delete from problem_region where submission_id = $1 and problem_id = $2', [submissionId, problemId]);
      return { ok: true };
    });
  };
}
