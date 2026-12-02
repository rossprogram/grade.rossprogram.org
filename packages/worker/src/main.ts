import { loadConfig } from '@grade/server/config.ts';
import { createPool } from '@grade/server/db.ts';
import { startBoss, type JobPayloads } from '@grade/server/jobs.ts';
import { createMailer } from '@grade/server/mail.ts';
import { migrate } from '@grade/server/migrate.ts';
import { S3Storage } from '@grade/server/storage.ts';
import { processSubmission } from './processSubmission.ts';

// The worker (ARCHITECTURE.md §1): everything slow or dependent on an outside
// service. Jobs are idempotent and keyed by the row they act on (§5.2).

const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db);
const storage = new S3Storage(config.s3);
const mailer = createMailer(config.mail);
const boss = await startBoss(config.databaseUrl);

await boss.work<JobPayloads['process-submission']>('process-submission', { batchSize: 1 }, async ([job]) => {
  await processSubmission({ db, storage }, job!.data.submissionId);
});

await boss.work<JobPayloads['send-email']>('send-email', { batchSize: 1 }, async ([job]) => {
  await mailer.send(job!.data);
});

console.log('worker ready');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    await boss.stop({ graceful: true });
    await db.end();
    process.exit(0);
  });
}
