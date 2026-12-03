import { PgBoss } from 'pg-boss';

/** Queue names and payloads shared by the web process and the worker (§5.2). */
export type JobPayloads = {
  'process-submission': { submissionId: string };
  'send-email': { to: string; subject: string; text: string; html?: string };
  'extract-problems': { assignmentId: string };
  'split-problems': { submissionId: string };
  'message-digest': { personId: string };
  'compile-problem-set': { assignmentId: string; sourceKey: string };
  'purge-expired': Record<string, never>;
};
export type JobName = keyof JobPayloads;
export const JOB_NAMES: JobName[] = ['process-submission', 'send-email', 'extract-problems', 'split-problems', 'message-digest', 'compile-problem-set', 'purge-expired'];

export interface Jobs {
  /** Queue a job. `key` makes it idempotent: one queued job per key. */
  send<N extends JobName>(name: N, data: JobPayloads[N], opts?: { key?: string; startAfter?: Date }): Promise<void>;
}

export async function startBoss(connectionString: string): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString });
  boss.on('error', (err) => console.error('pg-boss', err));
  await boss.start();
  for (const name of JOB_NAMES) {
    await boss.createQueue(name, { retryLimit: 5, retryBackoff: true, policy: 'standard' }).catch(() => {});
  }
  return boss;
}

export class BossJobs implements Jobs {
  private readonly boss: PgBoss;
  constructor(boss: PgBoss) {
    this.boss = boss;
  }

  async send<N extends JobName>(name: N, data: JobPayloads[N], opts: { key?: string; startAfter?: Date } = {}): Promise<void> {
    await this.boss.send(name, data, {
      ...(opts.key ? { singletonKey: opts.key } : {}),
      ...(opts.startAfter ? { startAfter: opts.startAfter } : {}),
    });
  }
}
