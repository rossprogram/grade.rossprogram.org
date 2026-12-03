import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PgBoss } from 'pg-boss';
import { many, one } from '@grade/server/db.ts';
import { BossJobs, startBoss } from '@grade/server/jobs.ts';
import { queueMessageEmails } from '@grade/server/notify.ts';
import { seed, setup, type Ctx } from '../../server/test/helpers.ts';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import type { ProblemModel } from '../src/ai/model.ts';
import type { TexCompiler } from '../src/texCompiler.ts';
import { startWorker } from '../src/worker.ts';

// The worker against a real pg-boss queue: jobs chain into the next ones, and
// the queue's own rules (one queued digest per person) hold.

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let boss: PgBoss;
const calls = { lines: 0, extract: 0 };

const model: ProblemModel = {
  async extractProblems() {
    calls.extract++;
    return ['1', '2'];
  },
  async startsInLines(lines) {
    calls.lines++;
    return { '1': lines.findIndex((l) => l.startsWith('Problem 1.')) + 1 };
  },
  async startsInScan() {
    return {};
  },
};
const tex: TexCompiler = {
  async compile() {
    return { ok: true, pdf: makeSamplePdf(1), log: 'ok', engine: 'pdflatex' };
  },
};

async function until<T>(what: string, check: () => Promise<T | false | null | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const queued = (name: string, personId?: string) =>
  many<{ state: string; start_after: Date }>(
    ctx.db,
    `select state, start_after from pgboss.job where name = $1 and ($2::text is null or data->>'personId' = $2) and state in ('created', 'retry', 'active')`,
    [name, personId ?? null],
  );

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  await ctx.db.query('update course set ai_enabled = true where id = $1', [ids.courseId]);
  await ctx.db.query(`insert into problem (assignment_id, position, label) values ($1, 1, '1'), ($1, 2, '2')`, [ids.assignmentId]);
  boss = await startBoss(ctx.url);
}, 30_000);
afterAll(async () => {
  await boss?.stop({ graceful: false, wait: true }).catch(() => {});
  await ctx.close();
});

describe('message emails through the queue', () => {
  it('two messages close together queue one digest per person', async () => {
    const thread = (await one<{ id: string }>(ctx.db, 'insert into thread (assignment_id, student_id) values ($1, $2) returning id', [ids.assignmentId, ids.ada]))!.id;
    const jobs = new BossJobs(boss);
    for (const body of ['first question', 'second question']) {
      await ctx.db.query('insert into message (thread_id, author_id, body) values ($1, $2, $3)', [thread, ids.ada, body]);
      await queueMessageEmails(ctx.db, jobs, thread, ids.ada);
    }
    expect(await queued('message-digest', ids.grader)).toHaveLength(1);
    expect(await queued('message-digest', ids.instructor)).toHaveLength(1);
  });

  it('the worker sends each person one email, and holds a later message until tomorrow', { timeout: 30_000 }, async () => {
    await startWorker(
      { db: ctx.db, boss, storage: ctx.storage, mailer: ctx.mailer, tex, model, config: { publicUrl: 'https://grade.test', mail: { help: 'ross@rossprogram.org' } }, log: () => {} },
      { pollingIntervalSeconds: 0.5 },
    );
    await until('digest emails', async () => ctx.mailer.sent.filter((m) => /new message/.test(m.subject)).length >= 2);
    const thread = (await one<{ id: string }>(ctx.db, 'select id from thread where student_id = $1', [ids.ada]))!.id;
    await ctx.db.query('insert into message (thread_id, author_id, body) values ($1, $2, $3)', [thread, ids.ada, 'third question']);
    await queueMessageEmails(ctx.db, new BossJobs(boss), thread, ids.ada);
    await new Promise((r) => setTimeout(r, 2000));
    const digests = ctx.mailer.sent.filter((m) => /new message/.test(m.subject));
    expect(digests.map((m) => m.to).sort()).toEqual(['grader@x.test', 'inst@x.test']);
    const later = await queued('message-digest', ids.grader);
    expect(later).toHaveLength(1);
    expect(later[0]!.start_after.getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);
  });
});

describe('job chains', () => {
  it('a processed PDF is split', { timeout: 30_000 }, async () => {
    await ctx.storage.put('q/one.pdf', makeSamplePdf(1));
    const sub = (await one<{ id: string }>(
      ctx.db,
      `insert into submission (assignment_id, student_id, version, source_kind, source_key, byte_size) values ($1, $2, 1, 'pdf', 'q/one.pdf', 1) returning id`,
      [ids.assignmentId, ids.ben],
    ))!.id;
    await boss.send('process-submission', { submissionId: sub });
    await until('submission ready', async () => (await one<{ s: string }>(ctx.db, 'select processing_state as s from submission where id = $1', [sub]))?.s === 'ready');
    const region = await until('a model region', () => one(ctx.db, `select page from problem_region where submission_id = $1 and source = 'model'`, [sub]));
    expect(region).toEqual({ page: 0 });
    expect(calls.lines).toBe(1);
  });

  it('a compiled TeX problem set gets a proposed problem list', { timeout: 30_000 }, async () => {
    await ctx.storage.put('q/ps.tex', new TextEncoder().encode('\\documentclass{article}\\begin{document}x\\end{document}'));
    await ctx.db.query(`update assignment set problem_set_source_key = 'q/ps.tex', problem_set_state = 'compiling' where id = $1`, [ids.assignmentId]);
    await boss.send('compile-problem-set', { assignmentId: ids.assignmentId, sourceKey: 'q/ps.tex' });
    const proposed = await until('a proposed list', async () =>
      (await one<{ p: string[] | null }>(ctx.db, 'select proposed_problems as p from assignment where id = $1', [ids.assignmentId]))?.p,
    );
    expect(proposed).toEqual(['1', '2']);
    expect((await one(ctx.db, 'select problem_set_state as s from assignment where id = $1', [ids.assignmentId]))).toEqual({ s: 'ready' });
  });
});
