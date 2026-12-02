import pg from 'pg';

// timestamptz → Date (pg's default); bigint → number (sizes fit easily).
pg.types.setTypeParser(20, (v) => Number(v));

export type Pool = pg.Pool;
export type Client = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function many<T>(q: Queryable, text: string, params: unknown[] = []): Promise<T[]> {
  return (await q.query(text, params)).rows as T[];
}

export async function one<T>(q: Queryable, text: string, params: unknown[] = []): Promise<T | undefined> {
  return (await q.query(text, params)).rows[0] as T | undefined;
}

export async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (err) {
    await c.query('rollback').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
