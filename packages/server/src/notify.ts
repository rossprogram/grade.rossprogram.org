import type { Config } from './config.ts';
import { many, one, type Pool, type Queryable } from './db.ts';
import type { Jobs } from './jobs.ts';
import type { Mailer } from './mail.ts';

// Email about new chat messages: an option per person (on by default), and
// at most one email a day. The first new message sends one at once; later
// ones wait until the day is up and are sent together, if still unread.
// The email names the course, problem set and count, never message text.

export const MESSAGE_EMAIL_GAP_MS = 24 * 3600 * 1000;

/**
 * Queue a digest for a person unless one is already queued. The job queue
 * doesn't enforce one-per-key, so a marker on the person does, claimed
 * atomically; a marker older than two days is ignored.
 */
async function queueDigest(db: Queryable, jobs: Jobs, personId: string, startAfter: Date | undefined): Promise<boolean> {
  const claimed = await one(
    db,
    `update person set digest_queued_at = now()
      where id = $1 and (digest_queued_at is null or digest_queued_at < now() - interval '2 days') returning id`,
    [personId],
  );
  if (!claimed) return false;
  await jobs.send('message-digest', { personId }, { key: `digest:${personId}`, startAfter });
  return true;
}

/** Queue a digest for whoever should hear about a new message in a thread. */
export async function queueMessageEmails(db: Queryable, jobs: Jobs, threadId: string, authorId: string): Promise<void> {
  const t = await one<{ student_id: string; course_id: string }>(
    db,
    'select t.student_id, a.course_id from thread t join assignment a on a.id = t.assignment_id where t.id = $1',
    [threadId],
  );
  if (!t) return;
  // A student's message goes to the course staff; a staff message to the student.
  const recipients =
    authorId === t.student_id
      ? await many<{ id: string; message_email_at: Date | null }>(
          db,
          `select p.id, p.message_email_at from membership m join person p on p.id = m.person_id
            where m.course_id = $1 and m.role in ('instructor', 'grader') and p.notify_messages and p.id <> $2`,
          [t.course_id, authorId],
        )
      : await many<{ id: string; message_email_at: Date | null }>(
          db,
          'select p.id, p.message_email_at from person p where p.id = $1 and p.notify_messages',
          [t.student_id],
        );
  for (const r of recipients) await queueDigest(db, jobs, r.id, nextAllowed(r.message_email_at));
}

function nextAllowed(last: Date | null): Date | undefined {
  if (!last) return undefined;
  const at = new Date(last.getTime() + MESSAGE_EMAIL_GAP_MS);
  return at > new Date() ? at : undefined;
}

type Unread = { assignment_id: string; title: string; course: string; n: number };

/**
 * Unread messages meant for this person since their last message email: in
 * their own threads as a student, and students' messages in courses they staff.
 */
async function unreadFor(db: Queryable, personId: string, since: Date | null): Promise<Unread[]> {
  return many<Unread>(
    db,
    `select a.id as assignment_id, a.title, c.title as course, count(*)::int as n
       from message m
       join thread t on t.id = m.thread_id
       join assignment a on a.id = t.assignment_id
       join course c on c.id = a.course_id
       left join thread_read r on r.thread_id = t.id and r.person_id = $1
      where m.author_id is distinct from $1
        and m.created_at > coalesce(r.read_through, '-infinity')
        and m.created_at > coalesce($2::timestamptz, '-infinity')
        and (t.student_id = $1
             or (m.author_id = t.student_id and exists (
                  select 1 from membership s where s.course_id = c.id and s.person_id = $1 and s.role in ('instructor', 'grader'))))
      group by a.id, a.title, c.title
      order by c.title, a.title`,
    [personId, since],
  );
}

/** The `message-digest` job. Returns what it did, for the worker's log. */
export async function sendMessageDigest(
  deps: { db: Pool; mailer: Mailer; jobs: Jobs; config: Pick<Config, 'publicUrl'> },
  personId: string,
): Promise<string> {
  const { db, mailer, jobs, config } = deps;
  // This job is now the person's queued digest; release the marker so the next message can queue one.
  await db.query('update person set digest_queued_at = null where id = $1', [personId]);
  const p = await one<{ email: string; notify_messages: boolean; message_email_at: Date | null }>(
    db,
    'select email, notify_messages, message_email_at from person where id = $1',
    [personId],
  );
  if (!p) return 'no such person';
  if (!p.notify_messages) return 'off';
  const later = nextAllowed(p.message_email_at);
  if (later) {
    const queued = await queueDigest(db, jobs, personId, later);
    return queued ? `later: ${later.toISOString()}` : 'later: already queued';
  }
  const unread = await unreadFor(db, personId, p.message_email_at);
  if (unread.length === 0) return 'nothing unread';
  // Claim today's email before sending, so two jobs can never both send.
  const claimed = await one(
    db,
    `update person set message_email_at = now() where id = $1
       and (message_email_at is null or message_email_at < now() - make_interval(secs => $2)) returning id`,
    [personId, MESSAGE_EMAIL_GAP_MS / 1000],
  );
  if (!claimed) return 'already sent today';
  const total = unread.reduce((n, u) => n + u.n, 0);
  await mailer.send({
    to: p.email,
    subject: total === 1 ? 'A new message on grade.rossprogram.org' : `${total} new messages on grade.rossprogram.org`,
    text:
      `You have new messages:\n\n` +
      unread.map((u) => `  ${u.course} · ${u.title}: ${u.n} new\n  ${config.publicUrl}/a/${u.assignment_id}`).join('\n\n') +
      `\n\nYou get at most one of these emails a day. To stop them, turn off message emails on your account page:\n${config.publicUrl}/account\n`,
  });
  return `sent (${total})`;
}
