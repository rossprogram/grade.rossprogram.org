import Anthropic from '@anthropic-ai/sdk';
import type { PgBoss } from 'pg-boss';
import type { Config } from '@grade/server/config.ts';
import type { Pool } from '@grade/server/db.ts';
import { BossJobs, type JobPayloads } from '@grade/server/jobs.ts';
import type { Mailer } from '@grade/server/mail.ts';
import { sendMessageDigest, type DigestConfig } from '@grade/server/notify.ts';
import { purgeExpired } from '@grade/server/retention.ts';
import type { Storage } from '@grade/server/storage.ts';
import type { ProblemModel } from './ai/model.ts';
import { compileProblemSet } from './compileProblemSet.ts';
import { extractProblems } from './extractProblems.ts';
import { processSubmission } from './processSubmission.ts';
import { splitProblems } from './splitProblems.ts';
import type { TexCompiler } from './texCompiler.ts';

// The worker's jobs and how they chain (ARCHITECTURE.md §5.2). Separate from
// main.ts so tests can run it against a real queue with stand-in services.

export type WorkerDeps = {
  db: Pool;
  boss: PgBoss;
  storage: Storage;
  mailer: Mailer;
  tex: TexCompiler | null;
  model: ProblemModel | null;
  config: DigestConfig;
  log?: (line: string) => void;
};

/** How often idle workers look for jobs; tests poll faster. */
export async function startWorker(d: WorkerDeps, opts: { pollingIntervalSeconds?: number } = {}): Promise<void> {
  const { db, boss, storage, mailer, tex, model } = d;
  const log = d.log ?? console.log;
  const work = { batchSize: 1, ...(opts.pollingIntervalSeconds ? { pollingIntervalSeconds: opts.pollingIntervalSeconds } : {}) };

  await boss.work<JobPayloads['process-submission']>('process-submission', work, async ([job]) => {
    const id = job!.data.submissionId;
    if ((await processSubmission({ db, storage, tex }, id)) === 'ready') {
      await boss.send('split-problems', { submissionId: id }, { singletonKey: id });
    }
  });

  await boss.work<JobPayloads['compile-problem-set']>('compile-problem-set', work, async ([job]) => {
    const { assignmentId, sourceKey } = job!.data;
    const result = await compileProblemSet({ db, storage, tex }, assignmentId, sourceKey);
    log(`compile-problem-set ${assignmentId}: ${result}`);
    if (result === 'ready') await boss.send('extract-problems', { assignmentId }, { singletonKey: `extract:${assignmentId}:${sourceKey}` });
  });

  await boss.work<JobPayloads['send-email']>('send-email', work, async ([job]) => {
    await mailer.send(job!.data);
  });

  await boss.work<JobPayloads['message-digest']>('message-digest', work, async ([job]) => {
    const result = await sendMessageDigest({ db, mailer, jobs: new BossJobs(boss), config: d.config }, job!.data.personId);
    log(`message-digest ${job!.data.personId}: ${result}`);
  });

  // Retention (privacy policy): daily at 09:17 UTC, deletes courses two years past their program's end.
  await boss.work<JobPayloads['purge-expired']>('purge-expired', work, async () => {
    const r = await purgeExpired(db, storage);
    log(`purge-expired: ${r.courses.length} courses (${r.files} files, ${r.people} people), ${r.codes} codes, ${r.sessions} sessions`);
  });
  await boss.schedule('purge-expired', '17 9 * * *', {});

  // Failures here are logged only: grading never waits on splitting (§5.2).
  // Rate limits and API outages are rethrown so pg-boss retries with backoff.
  const transient = (e: unknown) =>
    e instanceof Anthropic.RateLimitError ||
    e instanceof Anthropic.APIConnectionError ||
    (e instanceof Anthropic.APIError && (e.status ?? 0) >= 500);
  const logOnly = (e: Error) => {
    if (transient(e)) throw e;
    return `failed: ${e.message}`;
  };
  await boss.work<JobPayloads['split-problems']>('split-problems', work, async ([job]) => {
    const result = await splitProblems({ db, storage, model }, job!.data.submissionId).catch(logOnly);
    log(`split-problems ${job!.data.submissionId}: ${result}`);
  });

  await boss.work<JobPayloads['extract-problems']>('extract-problems', work, async ([job]) => {
    const result = await extractProblems({ db, storage, model }, job!.data.assignmentId).catch(logOnly);
    log(`extract-problems ${job!.data.assignmentId}: ${result}`);
  });
}
