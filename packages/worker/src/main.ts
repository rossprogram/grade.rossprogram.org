import { loadConfig } from '@grade/server/config.ts';
import { createPool } from '@grade/server/db.ts';
import { startBoss, type JobPayloads } from '@grade/server/jobs.ts';
import { createMailer } from '@grade/server/mail.ts';
import { BossJobs } from '@grade/server/jobs.ts';
import { sendMessageDigest } from '@grade/server/notify.ts';
import { migrate } from '@grade/server/migrate.ts';
import { S3Storage } from '@grade/server/storage.ts';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicProblemModel, type ProblemModel } from './ai/model.ts';
import { compileProblemSet } from './compileProblemSet.ts';
import { extractProblems } from './extractProblems.ts';
import { processSubmission } from './processSubmission.ts';
import { splitProblems } from './splitProblems.ts';
import { createTexCompiler } from './texCompiler.ts';

// The worker (ARCHITECTURE.md §1): everything slow or dependent on an outside
// service. Jobs are idempotent and keyed by the row they act on (§5.2).

const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db);
const storage = new S3Storage(config.s3);
const mailer = createMailer(config.mail);
const boss = await startBoss(config.databaseUrl);
const tex = createTexCompiler(config.tex);
console.log(`TeX compiler: ${config.tex.compiler}`);

// Problem extraction and splitting need Anthropic credentials, and a course
// must switch them on (course.ai_enabled, superuser only). Without either,
// grading works unsplit and problem lists are typed by hand.
let model: ProblemModel | null = null;
try {
  model = new AnthropicProblemModel(config.splitModel);
} catch (err) {
  console.log(`AI features off: ${(err as Error).message}`);
}

await boss.work<JobPayloads['process-submission']>('process-submission', { batchSize: 1 }, async ([job]) => {
  const id = job!.data.submissionId;
  if ((await processSubmission({ db, storage, tex }, id)) === 'ready') {
    await boss.send('split-problems', { submissionId: id }, { singletonKey: id });
  }
});

await boss.work<JobPayloads['compile-problem-set']>('compile-problem-set', { batchSize: 1 }, async ([job]) => {
  const { assignmentId, sourceKey } = job!.data;
  const result = await compileProblemSet({ db, storage, tex }, assignmentId, sourceKey);
  console.log(`compile-problem-set ${assignmentId}: ${result}`);
  if (result === 'ready') await boss.send('extract-problems', { assignmentId }, { singletonKey: `extract:${assignmentId}:${sourceKey}` });
});

await boss.work<JobPayloads['send-email']>('send-email', { batchSize: 1 }, async ([job]) => {
  await mailer.send(job!.data);
});

await boss.work<JobPayloads['message-digest']>('message-digest', { batchSize: 1 }, async ([job]) => {
  const result = await sendMessageDigest({ db, mailer, jobs: new BossJobs(boss), config }, job!.data.personId);
  console.log(`message-digest ${job!.data.personId}: ${result}`);
});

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
await boss.work<JobPayloads['split-problems']>('split-problems', { batchSize: 1 }, async ([job]) => {
  const result = await splitProblems({ db, storage, model }, job!.data.submissionId).catch(logOnly);
  console.log(`split-problems ${job!.data.submissionId}: ${result}`);
});

await boss.work<JobPayloads['extract-problems']>('extract-problems', { batchSize: 1 }, async ([job]) => {
  const result = await extractProblems({ db, storage, model }, job!.data.assignmentId).catch(logOnly);
  console.log(`extract-problems ${job!.data.assignmentId}: ${result}`);
});

console.log('worker ready');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    await boss.stop({ graceful: true });
    await db.end();
    process.exit(0);
  });
}
