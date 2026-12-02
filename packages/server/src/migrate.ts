import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createPool, tx, type Pool } from './db.ts';

const DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

/** Apply pending `migrations/*.sql` files in name order, each in its own transaction. */
export async function migrate(pool: Pool, log: (msg: string) => void = () => {}): Promise<void> {
  await pool.query(
    'create table if not exists schema_migration (name text primary key, applied_at timestamptz not null default now())',
  );
  const files = (await readdir(DIR)).filter((f) => f.endsWith('.sql')).sort();
  for (const name of files) {
    await tx(pool, async (c) => {
      // Serialise concurrent migrators (web and worker starting together).
      await c.query('select pg_advisory_xact_lock(7262011)');
      const done = await c.query('select 1 from schema_migration where name = $1', [name]);
      if (done.rowCount) return;
      await c.query(await readFile(DIR + name, 'utf8'));
      await c.query('insert into schema_migration (name) values ($1)', [name]);
      log(`applied ${name}`);
    });
  }
}

if (import.meta.main) {
  const { loadConfig } = await import('./config.ts');
  const pool = createPool(loadConfig().databaseUrl);
  await migrate(pool, console.log);
  await pool.end();
}
