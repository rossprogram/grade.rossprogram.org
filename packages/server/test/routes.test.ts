import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { many, one } from '../src/db.ts';
import { Client, login, PDF, seed, setup, type Ctx } from './helpers.ts';

// Every /api route, called as someone who should be refused. Each route must
// be classified below; a route that isn't fails the first test, so a new route
// can't slip in without deciding who may use it.

type Access =
  | 'public' // no sign-in
  | 'self' // any signed-in person, about themselves
  | 'superuser'
  | 'student' // a student of the course (their own things only)
  | 'staff'; // instructors and graders of the course (or narrower)

const ROUTES: Record<string, Access> = {
  'GET /api/health': 'public',
  'POST /api/auth/request': 'public',
  'POST /api/auth/verify': 'public',

  'POST /api/auth/logout': 'self',
  'GET /api/me': 'self',
  'PATCH /api/me/preferences': 'self',
  'GET /api/tokens': 'self',
  'POST /api/tokens': 'self',
  'DELETE /api/tokens/:tokenId': 'self',

  'POST /api/auth/view-as': 'superuser',
  'GET /api/people': 'superuser',
  'POST /api/courses': 'superuser',
  'GET /api/attention': 'superuser',

  'GET /api/courses/:courseId': 'student',
  'GET /api/courses/:courseId/assignments': 'student',
  'GET /api/assignments/:assignmentId': 'student',
  'GET /api/assignments/:assignmentId/problem-set': 'student',
  'POST /api/assignments/:assignmentId/submissions/upload': 'student',
  'POST /api/assignments/:assignmentId/submissions': 'student',
  'GET /api/assignments/:assignmentId/thread': 'student',
  'POST /api/assignments/:assignmentId/thread/messages': 'student',
  'GET /api/submissions/:submissionId': 'student',
  'GET /api/submissions/:submissionId/file': 'student',
  'GET /api/submissions/:submissionId/compile-log': 'student',
  'GET /api/submissions/:submissionId/feedback': 'student',
  'GET /api/submissions/:submissionId/layer': 'student',

  'PATCH /api/courses/:courseId': 'staff',
  'GET /api/courses/:courseId/roster': 'staff',
  'POST /api/courses/:courseId/roster': 'staff',
  'DELETE /api/courses/:courseId/roster/:personId': 'staff',
  'GET /api/courses/:courseId/attention': 'staff',
  'GET /api/courses/:courseId/settings': 'staff',
  'PATCH /api/courses/:courseId/settings': 'staff',
  'POST /api/courses/:courseId/assignments': 'staff',
  'PATCH /api/assignments/:assignmentId': 'staff',
  'POST /api/assignments/:assignmentId/problem-set/upload': 'staff',
  'POST /api/assignments/:assignmentId/problem-set': 'staff',
  'GET /api/assignments/:assignmentId/problem-set/source': 'staff',
  'GET /api/assignments/:assignmentId/problem-set/log': 'staff',
  'GET /api/assignments/:assignmentId/export.zip': 'staff',
  'GET /api/assignments/:assignmentId/progress': 'staff',
  'POST /api/assignments/:assignmentId/return-all': 'staff',
  'GET /api/assignments/:assignmentId/bank': 'staff',
  'GET /api/submissions/:submissionId/grading': 'staff',
  'POST /api/submissions/:submissionId/return': 'staff',
  'POST /api/submissions/:submissionId/claim': 'staff',
  'POST /api/submissions/:submissionId/stuck': 'staff',
  'GET /api/submissions/:submissionId/regions': 'staff',
  'PUT /api/submissions/:submissionId/regions/:problemId': 'staff',
  'DELETE /api/submissions/:submissionId/regions/:problemId': 'staff',
  'GET /api/submissions/:submissionId/feedback.tex': 'staff',
  'PUT /api/submissions/:submissionId/feedback.tex': 'staff',
};

const refused = (status: number) => status === 401 || status === 403 || status === 404;

const routes: { method: string; url: string; websocket: boolean }[] = [];
let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let params: Record<string, string>;
let anon: Client, outsider: Client, ada: Client;

beforeAll(async () => {
  ctx = await setup({ onRoute: (r) => routes.push(r) });
  ids = await seed(ctx.db);
  await ctx.db.query('insert into problem (assignment_id, position, label) values ($1, 1, $2)', [ids.assignmentId, '1']);
  const problem = (await one<{ id: string }>(ctx.db, 'select id from problem where assignment_id = $1', [ids.assignmentId]))!.id;
  // A problem set exists, so a student's GET of it can succeed.
  await ctx.storage.put('ps/one.pdf', PDF);
  await ctx.db.query(`update assignment set problem_set_key = 'ps/one.pdf', problem_set_state = 'ready' where id = $1`, [ids.assignmentId]);
  // Ben's submission, returned: the routes students may use on their own submissions must still refuse Ada here.
  const ben = await login(ctx, 'ben@x.test');
  const slot = (await ben.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'b.pdf' })).json();
  await ctx.storage.put(slot.key, PDF);
  const benSub = (await ben.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'b.pdf' })).json().id;
  const inst = await login(ctx, 'inst@x.test');
  await inst.post(`/api/submissions/${benSub}/return`);
  const token = (await inst.post('/api/tokens', { label: 'x' })).json().id;
  params = { courseId: ids.courseId, assignmentId: ids.assignmentId, submissionId: benSub, personId: ids.ben, problemId: problem, tokenId: token };
  anon = new Client(ctx);
  [outsider, ada] = await Promise.all(['out@x.test', 'ada@x.test'].map((e) => login(ctx, e)));
});
afterAll(() => ctx.close());

const apiRoutes = () => routes.filter((r) => r.url.startsWith('/api/') && r.method !== 'HEAD');
const key = (r: { method: string; url: string }) => `${r.method} ${r.url}`;
const fill = (url: string) => url.replace(/:(\w+)/g, (_, p: string) => params[p] ?? `missing-${p}`);
const call = (c: Client, r: { method: string; url: string }) =>
  c.req(r.method as 'GET', fill(r.url) + (r.url.endsWith('/bank') ? `?problem=${params.problemId}` : ''), r.method === 'GET' || r.method === 'DELETE' ? undefined : {});

describe('every API route', () => {
  it('is classified', () => {
    const found = apiRoutes().map(key);
    expect(found.length).toBeGreaterThan(40);
    expect(found.filter((k) => !(k in ROUTES)), 'classify these routes in ROUTES').toEqual([]);
    expect(Object.keys(ROUTES).filter((k) => !found.includes(k)), 'these classified routes no longer exist').toEqual([]);
  });

  it('refuses signed-out visitors, except the public ones', async () => {
    const wrong: string[] = [];
    for (const r of apiRoutes()) {
      if (ROUTES[key(r)] === 'public') continue;
      const res = await call(anon, r);
      if (res.statusCode !== 401) wrong.push(`${key(r)} → ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
  });

  it('hides everything in a course from people outside it', async () => {
    const wrong: string[] = [];
    for (const r of apiRoutes()) {
      const access = ROUTES[key(r)];
      if (access !== 'student' && access !== 'staff') continue;
      const res = await call(outsider, r);
      if (res.statusCode !== 404) wrong.push(`${key(r)} → ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
  });

  it('refuses superuser routes to everyone else', async () => {
    const wrong: string[] = [];
    for (const r of apiRoutes()) {
      if (ROUTES[key(r)] !== 'superuser') continue;
      const res = await call(ada, r);
      if (res.statusCode !== 403) wrong.push(`${key(r)} → ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
  });

  it('refuses students the staff routes, and another student’s submission', async () => {
    const wrong: string[] = [];
    for (const r of apiRoutes()) {
      const access = ROUTES[key(r)];
      const onSomeoneElses = r.url.includes(':submissionId');
      const mustRefuse = access === 'staff' || (access === 'student' && onSomeoneElses);
      if (!mustRefuse) continue;
      const res = await call(ada, r);
      if (!refused(res.statusCode)) wrong.push(`${key(r)} → ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
  });

  it('lets a student use the student routes in their own course', async () => {
    const wrong: string[] = [];
    for (const r of apiRoutes()) {
      if (ROUTES[key(r)] !== 'student' || r.url.includes(':submissionId')) continue;
      const res = await call(ada, r);
      // A bad body may get 400; anything refused means the route shuts students out.
      if (refused(res.statusCode)) wrong.push(`${key(r)} → ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
  });

  it('changed nothing for the people it was refused to', async () => {
    // None of the refused calls above may have written anything.
    expect(await many(ctx.db, `select 1 from course where title = ''`)).toEqual([]);
    const roster = await many(ctx.db, 'select 1 from membership where course_id = $1', [ids.courseId]);
    expect(roster).toHaveLength(4);
  });
});
