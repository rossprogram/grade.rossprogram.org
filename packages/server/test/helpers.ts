import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createPool, one, type Pool } from '../src/db.ts';
import type { JobName, JobPayloads, Jobs } from '../src/jobs.ts';
import type { Email, Mailer } from '../src/mail.ts';
import { LayerHost } from '../src/layers/host.ts';
import { migrate } from '../src/migrate.ts';
import type { Storage } from '../src/storage.ts';

export class MemoryStorage implements Storage {
  objects = new Map<string, Uint8Array>();
  async presignPut(key: string) {
    return `memory://put/${key}`;
  }
  async presignGet(key: string) {
    return `memory://get/${key}`;
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { size: o.length } : null;
  }
  // Copies in and out, as real storage does: no caller shares a buffer with another.
  async readRange(key: string, start: number, end: number) {
    return this.objects.get(key)!.slice(start, end + 1);
  }
  async getBytes(key: string) {
    return this.objects.get(key)!.slice();
  }
  async getStream(key: string) {
    return Readable.from([Buffer.from(this.objects.get(key)!)]);
  }
  async put(key: string, body: Uint8Array) {
    if (body.buffer.byteLength === 0 && body.length === 0 && body.byteOffset === 0) throw new Error(`put ${key}: empty or detached buffer`);
    this.objects.set(key, body.slice());
  }
  async deletePrefix(prefix: string) {
    if (!prefix.endsWith('/') || prefix.length < 3) throw new Error(`refusing to delete prefix ${prefix}`);
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix));
    for (const k of keys) this.objects.delete(k);
    return keys.length;
  }
}

export class RecordingMailer implements Mailer {
  sent: Email[] = [];
  async send(e: Email) {
    this.sent.push(e);
  }
  lastCodeFor(email: string): string | undefined {
    const m = [...this.sent].reverse().find((e) => e.to === email);
    return m?.subject.match(/(\d{6})/)?.[1];
  }
}

export class RecordingJobs implements Jobs {
  sent: { name: JobName; data: unknown; key?: string; startAfter?: Date }[] = [];
  async send<N extends JobName>(name: N, data: JobPayloads[N], opts: { key?: string; startAfter?: Date } = {}) {
    this.sent.push({ name, data, key: opts.key, startAfter: opts.startAfter });
  }
}

const BASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://grade:grade@127.0.0.1:54329/grade';

/** A fresh database, migrated, with the app wired to in-memory storage, mail and jobs. */
export async function setup(
  opts: { onRoute?: Parameters<typeof buildApp>[1] extends infer O ? O extends { onRoute?: infer R } ? R : never : never; env?: Record<string, string> } = {},
) {
  const name = `grade_test_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: BASE_URL, max: 1 });
  await admin.query(`create database ${name}`);
  const url = new URL(BASE_URL);
  url.pathname = `/${name}`;
  const db = createPool(url.toString());
  await migrate(db);
  const storage = new MemoryStorage();
  const mailer = new RecordingMailer();
  const jobs = new RecordingJobs();
  const config = loadConfig({ DATABASE_URL: url.toString(), NODE_ENV: 'test', MAX_UPLOAD_MB: '1', ...opts.env });
  const layers = new LayerHost(db);
  const app = await buildApp({ config, db, storage, mailer, jobs, layers }, { onRoute: opts.onRoute });
  return {
    url: url.toString(),
    app,
    db,
    storage,
    mailer,
    jobs,
    layers,
    async close() {
      await app.close();
      await layers.closeAll();
      await db.end();
      await admin.query(`drop database ${name} with (force)`);
      await admin.end();
    },
  };
}

export type Ctx = Awaited<ReturnType<typeof setup>>;

export const ORIGIN = { host: 'grade.test', origin: 'http://grade.test' };

/** A signed-in (or anonymous) client over app.inject. */
export class Client {
  cookie = '';
  constructor(private readonly ctx: Ctx) {}

  async req(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await this.ctx.app.inject({
      method,
      url,
      payload: body as object | undefined,
      headers: { ...ORIGIN, ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
    });
    const set = res.cookies.find((c) => c.name === 'grade_session');
    if (set) this.cookie = set.value ? `grade_session=${set.value}` : '';
    return res;
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
}

export async function login(ctx: Ctx, email: string): Promise<Client> {
  const c = new Client(ctx);
  await c.post('/api/auth/request', { email });
  const code = ctx.mailer.lastCodeFor(email);
  if (!code) throw new Error(`no code for ${email}`);
  const r = await c.post('/api/auth/verify', { email, code });
  if (r.statusCode !== 200) throw new Error(r.body);
  return c;
}

/** Course with an instructor, a grader, two students; plus an outsider in another course. */
export async function seed(db: Pool) {
  const person = async (email: string, name: string, superuser = false) =>
    (await one<{ id: string }>(db, 'insert into person (email, name, is_superuser) values ($1, $2, $3) returning id', [
      email,
      name,
      superuser,
    ]))!.id;
  const course = async (title: string) =>
    (await one<{ id: string }>(db, 'insert into course (title) values ($1) returning id', [title]))!.id;
  const member = (c: string, p: string, role: string) =>
    db.query('insert into membership (course_id, person_id, role) values ($1, $2, $3)', [c, p, role]);

  const courseId = await course('Number Theory');
  const other = await course('Combinatorics');
  const ids = {
    courseId,
    otherCourseId: other,
    instructor: await person('inst@x.test', 'Inst'),
    grader: await person('grader@x.test', 'Grader'),
    ada: await person('ada@x.test', 'Ada'),
    ben: await person('ben@x.test', 'Ben'),
    outsider: await person('out@x.test', 'Out'),
    superuser: await person('blaze@x.test', 'Blaze', true),
  };
  await member(courseId, ids.instructor, 'instructor');
  await member(courseId, ids.grader, 'grader');
  await member(courseId, ids.ada, 'student');
  await member(courseId, ids.ben, 'student');
  await member(other, ids.outsider, 'student');
  const assignmentId = (await one<{ id: string }>(
    db,
    `insert into assignment (course_id, title, due_at) values ($1, 'Set 1', now() + interval '1 day') returning id`,
    [courseId],
  ))!.id;
  return { ...ids, assignmentId };
}

export const PDF = new TextEncoder().encode('%PDF-1.4\n% test\n');
