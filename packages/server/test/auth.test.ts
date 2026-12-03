import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, login, seed, setup, type Ctx } from './helpers.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
});
afterAll(() => ctx.close());

describe('login', () => {
  it('answers the same for unrostered emails, and sends them nothing', async () => {
    const c = new Client(ctx);
    const r = await c.post('/api/auth/request', { email: 'stranger@x.test' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(ctx.mailer.sent.find((e) => e.to === 'stranger@x.test')).toBeUndefined();
  });

  it('signs in with the emailed code, once', async () => {
    const c = new Client(ctx);
    await c.post('/api/auth/request', { email: 'ADA@x.test ' });
    const code = ctx.mailer.lastCodeFor('ada@x.test')!;
    expect(code).toMatch(/^\d{6}$/);
    expect((await c.post('/api/auth/verify', { email: 'ada@x.test', code })).statusCode).toBe(200);
    const me = (await c.get('/api/me')).json();
    expect(me.person.email).toBe('ada@x.test');
    expect(me.courses.map((x: { title: string }) => x.title)).toEqual(['Number Theory']);
    // Single use.
    expect((await new Client(ctx).post('/api/auth/verify', { email: 'ada@x.test', code })).statusCode).toBe(400);
  });

  it('stops accepting a code after five wrong attempts', async () => {
    const c = new Client(ctx);
    await c.post('/api/auth/request', { email: 'ben@x.test' });
    const code = ctx.mailer.lastCodeFor('ben@x.test')!;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await c.post('/api/auth/verify', { email: 'ben@x.test', code: wrong })).statusCode).toBe(400);
    expect((await c.post('/api/auth/verify', { email: 'ben@x.test', code })).statusCode).toBe(400);
  });

  it('a new code invalidates the previous one', async () => {
    const c = new Client(ctx);
    await c.post('/api/auth/request', { email: 'grader@x.test' });
    const first = ctx.mailer.lastCodeFor('grader@x.test')!;
    await c.post('/api/auth/request', { email: 'grader@x.test' });
    const second = ctx.mailer.lastCodeFor('grader@x.test')!;
    if (first !== second) expect((await c.post('/api/auth/verify', { email: 'grader@x.test', code: first })).statusCode).toBe(400);
    expect((await c.post('/api/auth/verify', { email: 'grader@x.test', code: second })).statusCode).toBe(200);
  });

  it('sends at most three codes per email per window', async () => {
    const before = ctx.mailer.sent.filter((e) => e.to === 'out@x.test').length;
    const c = new Client(ctx);
    for (let i = 0; i < 5; i++) await c.post('/api/auth/request', { email: 'out@x.test' });
    expect(ctx.mailer.sent.filter((e) => e.to === 'out@x.test').length - before).toBe(3);
  });

  it('refuses a code after its ten minutes', async () => {
    // (Separate accounts per test: each email gets three codes per 15 minutes.)
    const c = new Client(ctx);
    await c.post('/api/auth/request', { email: 'ben@x.test' });
    const code = ctx.mailer.lastCodeFor('ben@x.test')!;
    await ctx.db.query(`update login_code set expires_at = now() - interval '1 second' where email = 'ben@x.test' and consumed_at is null`);
    expect((await c.post('/api/auth/verify', { email: 'ben@x.test', code })).statusCode).toBe(400);
  });

  it('refuses a session older than its lifetime', async () => {
    const c = await login(ctx, 'ada@x.test');
    expect((await c.get('/api/me')).statusCode).toBe(200);
    await ctx.db.query(`update session set created_at = now() - interval '181 days' where person_id = $1`, [ids.ada]);
    expect((await c.get('/api/me')).statusCode).toBe(401);
  });

  it('rejects mutations without a matching Origin', async () => {
    const c = await login(ctx, 'inst@x.test');
    const r = await c.req('POST', '/api/auth/logout', {}, { origin: 'https://evil.test' });
    expect(r.statusCode).toBe(403);
    const r2 = await c.req('POST', '/api/auth/logout', {}, { origin: '' });
    expect(r2.statusCode).toBe(403);
  });

  it('logout ends the session', async () => {
    const c = await login(ctx, 'inst@x.test');
    const cookie = c.cookie;
    expect((await c.post('/api/auth/logout')).statusCode).toBe(200);
    c.cookie = cookie; // replay the old cookie
    expect((await c.get('/api/me')).statusCode).toBe(401);
  });
});

describe('view as', () => {
  it('lets a superuser read as someone else, with no writes', async () => {
    const su = await login(ctx, 'blaze@x.test');
    expect((await su.post('/api/auth/view-as', { personId: ids.ada })).statusCode).toBe(200);
    const me = (await su.get('/api/me')).json();
    expect(me.person.email).toBe('ada@x.test');
    expect(me.viewingAs).not.toBeNull();
    // Reads behave as Ada: no roster for a student.
    expect((await su.get(`/api/courses/${ids.courseId}/roster`)).statusCode).toBe(403);
    // No writes at all, even ones Ada could make.
    const w = await su.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: 10, name: 'a.pdf' });
    expect(w.statusCode).toBe(403);
    expect((await su.post('/api/auth/view-as', { personId: null })).statusCode).toBe(200);
    expect((await su.get('/api/me')).json().person.email).toBe('blaze@x.test');
  });

  it('is refused for anyone else', async () => {
    const c = await login(ctx, 'inst@x.test');
    expect((await c.post('/api/auth/view-as', { personId: ids.ada })).statusCode).toBe(403);
  });
});
