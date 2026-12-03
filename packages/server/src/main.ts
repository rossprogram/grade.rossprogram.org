import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createPool } from './db.ts';
import { BossJobs, startBoss } from './jobs.ts';
import { createMailer } from './mail.ts';
import { LayerHost } from './layers/host.ts';
import { migrate } from './migrate.ts';
import { S3Storage } from './storage.ts';

const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db, (m) => console.log(`migrate: ${m}`));
const storage = new S3Storage(config.s3);
if (config.s3.ensureBucket) await storage.ensureBucket();
const boss = await startBoss(config.databaseUrl);
const layers = new LayerHost(db);

const app = await buildApp(
  { config, db, storage, jobs: new BossJobs(boss), mailer: createMailer(config.mail), layers },
  { logger: config.production },
);
await app.listen({ host: config.host, port: config.port });
console.log(`web listening on http://${config.host}:${config.port}`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    await app.close();
    await layers.closeAll();
    await boss.stop({ graceful: true });
    await db.end();
    process.exit(0);
  });
}
