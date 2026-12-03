import { SESSION_MAX_AGE_S } from './auth.ts';
import { many, tx, type Pool } from './db.ts';
import type { Storage } from './storage.ts';

// What the privacy policy promises about keeping data (privacy.md "How long
// we keep information"; terms.md "Who may use the Service"). Access ending is
// enforced where access is checked (course_open in access.ts and auth.ts);
// deletion happens here, daily, in the worker.

export const ACCESS_AFTER_END = '12 months';
export const KEEP_AFTER_END = '2 years';

/** Where every stored file of a course lives; deleting the prefix deletes them all. */
export const coursePrefix = (courseId: string) => `courses/${courseId}/`;

export type PurgeReport = { courses: string[]; people: number; files: number; codes: number; sessions: number };

export async function purgeExpired(db: Pool, storage: Storage): Promise<PurgeReport> {
  const due = await many<{ id: string }>(db, `select id from course where course_ends_on(id) + interval '${KEEP_AFTER_END}' < now()`);
  const report: PurgeReport = { courses: [], people: 0, files: 0, codes: 0, sessions: 0 };
  for (const { id } of due) {
    // Files first: if this stops partway, the course is still here and the next run finishes it.
    report.files += await storage.deletePrefix(coursePrefix(id));
    report.people += await tx(db, async (c) => {
      const members = (await many<{ person_id: string }>(c, 'select person_id from membership where course_id = $1', [id])).map(
        (r) => r.person_id,
      );
      await c.query('delete from course where id = $1', [id]);
      // People whose only courses are gone (rosters are the only way in, so they're no one's anymore).
      const gone = await c.query(
        `delete from person p where p.id = any($1::uuid[]) and not p.is_superuser
            and not exists (select 1 from membership m where m.person_id = p.id)`,
        [members],
      );
      return gone.rowCount ?? 0;
    });
    report.courses.push(id);
  }
  report.codes = (await db.query(`delete from login_code where expires_at < now() - interval '1 day'`)).rowCount ?? 0;
  report.sessions =
    (await db.query(`delete from session where last_seen_at < now() - make_interval(secs => $1)`, [SESSION_MAX_AGE_S])).rowCount ?? 0;
  return report;
}
