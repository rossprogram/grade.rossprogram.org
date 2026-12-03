import { loadConfig } from '@grade/server/config.ts';
import { createPool } from '@grade/server/db.ts';
import { startBoss } from '@grade/server/jobs.ts';
import { createMailer } from '@grade/server/mail.ts';
import { migrate } from '@grade/server/migrate.ts';
import { S3Storage } from '@grade/server/storage.ts';
import { AnthropicProblemModel, type ProblemModel } from './ai/model.ts';
import { createTexCompiler } from './texCompiler.ts';
import { startWorker } from './worker.ts';

// The worker (ARCHITECTURE.md §1): everything slow or dependent on an outside
// service. Jobs are idempotent and keyed by the row they act on (§5.2).

const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db);
const boss = await startBoss(config.databaseUrl);
const tex = createTexCompiler(config.tex);
console.log(`TeX compiler: ${config.tex.compiler}`);

// Problem extraction and splitting need Anthropic credentials, and a course
// must switch them on (course.ai_enabled). Without either, grading works
// unsplit and problem lists are typed by hand.
let model: ProblemModel | null = null;
try {
  model = new AnthropicProblemModel(config.splitModel);
} catch (err) {
  console.log(`AI features off: ${(err as Error).message}`);
}

await startWorker({ db, boss, storage: new S3Storage(config.s3), mailer: createMailer(config.mail), tex, model, config });
console.log('worker ready');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    await boss.stop({ graceful: true });
    await db.end();
    process.exit(0);
  });
}
