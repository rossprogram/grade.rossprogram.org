import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { Client, seed, setup, type Ctx } from './helpers.ts';

let ctx: Ctx;
beforeAll(async () => {
  ctx = await setup({ env: { AUTH_REQUESTS_PER_IP: '3' } });
  await seed(ctx.db);
});
afterAll(() => ctx.close());

describe('per-address limits on signing in', () => {
  it('refuses code requests from one address past the limit, whatever the email', async () => {
    const c = new Client(ctx);
    const codes = ['a@x.test', 'b@x.test', 'c@x.test', 'd@x.test'].map((email) => c.post('/api/auth/request', { email }));
    const statuses = [];
    for (const r of codes) statuses.push((await r).statusCode);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('refuses verify attempts past twice the limit', async () => {
    const c = new Client(ctx);
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push((await c.post('/api/auth/verify', { email: 'ada@x.test', code: '000000' })).statusCode);
    expect(statuses.slice(0, 6)).toEqual([400, 400, 400, 400, 400, 400]);
    expect(statuses[6]).toBe(429);
  });

  it('is 20 per 15 minutes in production unless set', () => {
    expect(loadConfig({ NODE_ENV: 'production', SECRET: 'x'.repeat(40) }).authRequestsPerIp).toBe(20);
  });
});
