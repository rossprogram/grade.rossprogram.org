import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { one } from '../src/db.ts';
import { withFooter } from '../src/mail.ts';
import { MESSAGE_EMAIL_GAP_MS, sendMessageDigest } from '../src/notify.ts';
import { login, seed, setup, type Client, type Ctx } from './helpers.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let inst: Client, grader: Client, ada: Client;

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [inst, grader, ada] = await Promise.all(['inst@x.test', 'grader@x.test', 'ada@x.test'].map((e) => login(ctx, e)));
});
afterAll(() => ctx.close());
beforeEach(async () => {
  ctx.jobs.sent = [];
  ctx.mailer.sent = [];
  // Recorded jobs never run here, so release their markers as if they had.
  await ctx.db.query('update person set digest_queued_at = null');
});

const say = (c: Client, body: string, student?: string) => c.post(`/api/assignments/${ids.assignmentId}/thread/messages`, { body, student });
const digestsFor = (personId: string) => ctx.jobs.sent.filter((j) => j.name === 'message-digest' && (j.data as { personId: string }).personId === personId);
const digest = (personId: string) => sendMessageDigest({ db: ctx.db, mailer: ctx.mailer, jobs: ctx.jobs, config: { publicUrl: 'https://grade.test', mail: { help: 'ross@rossprogram.org' } } }, personId);
const lastEmailAt = async (personId: string) =>
  (await one<{ message_email_at: Date | null }>(ctx.db, 'select message_email_at from person where id = $1', [personId]))!.message_email_at;
/** Let a day pass: shift every timestamp the digest compares back together. */
async function passTime(hours: number) {
  const back = `make_interval(hours => ${Number(hours)})`;
  await ctx.db.query(`update person set message_email_at = message_email_at - ${back} where message_email_at is not null`);
  await ctx.db.query(`update message set created_at = created_at - ${back}`);
  await ctx.db.query(`update thread_read set read_through = read_through - ${back}`);
}

describe('who hears about a message', () => {
  it('a student’s message notifies the course staff, not the student', async () => {
    await say(ada, 'Is $n = 0$ included?');
    expect(digestsFor(ids.instructor)).toHaveLength(1);
    expect(digestsFor(ids.grader)).toHaveLength(1);
    expect(digestsFor(ids.ada)).toHaveLength(0);
    expect(digestsFor(ids.ben)).toHaveLength(0);
  });

  it('queues at most one digest per person until it runs', async () => {
    await say(ada, 'One');
    await say(ada, 'Two');
    await say(ada, 'Three');
    expect(digestsFor(ids.grader)).toHaveLength(1);
    expect(digestsFor(ids.instructor)).toHaveLength(1);
    // A marker left by a lost job stops mattering after two days.
    await ctx.db.query(`update person set digest_queued_at = now() - interval '3 days' where id = $1`, [ids.grader]);
    await say(ada, 'Four');
    expect(digestsFor(ids.grader)).toHaveLength(2);
  });

  it('a staff message notifies the student only', async () => {
    await say(grader, 'Yes.', ids.ada);
    expect(digestsFor(ids.ada)).toHaveLength(1);
    expect(digestsFor(ids.instructor)).toHaveLength(0);
  });

  it('nobody who turned emails off', async () => {
    expect((await inst.req('PATCH', '/api/me/preferences', { notifyMessages: false })).statusCode).toBe(200);
    expect((await inst.get('/api/me')).json().preferences).toEqual({ notifyMessages: false });
    await say(ada, 'Another question');
    expect(digestsFor(ids.instructor)).toHaveLength(0);
    expect(digestsFor(ids.grader)).toHaveLength(1);
    await inst.req('PATCH', '/api/me/preferences', { notifyMessages: true });
  });
});

describe('the daily digest', () => {
  it('sends the first one at once: course, set and count, but no message text', async () => {
    // (Writing in a thread marks it read for the writer, so the grader writes after Ada's last message.)
    await say(grader, 'Yes.', ids.ada);
    expect(await digest(ids.ada)).toBe('sent (1)');
    const [mail] = ctx.mailer.sent;
    expect(mail!.to).toBe('ada@x.test');
    expect(mail!.text).toContain('* Number Theory · Set 1 (1 new message)');
    expect(mail!.text).toContain(`https://grade.test/a/${ids.assignmentId}`);
    expect(mail!.text).not.toContain('Yes.');
    expect(await lastEmailAt(ids.ada)).not.toBeNull();
  });

  it('holds a second one until the day is up', async () => {
    await say(grader, 'Also check problem 3.', ids.ada);
    ctx.jobs.sent = [];
    const r = await digest(ids.ada);
    expect(r).toMatch(/^later: /);
    expect(ctx.mailer.sent).toHaveLength(0);
    const [requeued] = digestsFor(ids.ada);
    const wait = requeued!.startAfter!.getTime() - (await lastEmailAt(ids.ada))!.getTime();
    expect(Math.abs(wait - MESSAGE_EMAIL_GAP_MS)).toBeLessThan(1000);
    // Queued at the right time when the message arrives, too.
    await say(grader, 'And 4.', ids.ada);
    expect(digestsFor(ids.ada).at(-1)!.startAfter).toBeInstanceOf(Date);
  });

  it('after a day, sends only what arrived since the last email and is still unread', async () => {
    await passTime(25);
    expect(await digest(ids.ada)).toBe('sent (2)'); // "Also check problem 3." and "And 4.", not the first "Yes."
  });

  it('sends nothing once the student has read the thread', async () => {
    await say(grader, 'One more thing.', ids.ada);
    await ada.get(`/api/assignments/${ids.assignmentId}/thread`); // reading marks it read
    await passTime(25);
    expect(await digest(ids.ada)).toBe('nothing unread');
    expect(ctx.mailer.sent).toHaveLength(0);
  });

  it('respects turning emails off after the digest was queued', async () => {
    await say(grader, 'Ping.', ids.ada);
    await ada.req('PATCH', '/api/me/preferences', { notifyMessages: false });
    await passTime(25);
    expect(await digest(ids.ada)).toBe('off');
  });

  it('tells staff about unread student messages across the course', async () => {
    await say(ada, 'Thanks! Last question.');
    expect(await digest(ids.grader)).toBe('sent (1)');
    expect(ctx.mailer.sent[0]!.to).toBe('grader@x.test');
  });
});

describe('emails come from a no-reply address', () => {
  it('and each says where to write instead', () => {
    const e = withFooter({ to: 'a@x.test', subject: 's', text: 'Hello\n' }, 'ross@rossprogram.org');
    expect(e.text).toBe('Hello\n\n--\nReplies to this address are not read. For help, write to ross@rossprogram.org.\n');
  });
});
