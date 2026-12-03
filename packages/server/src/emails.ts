import { renderEmail, type Site } from './emailTemplate.ts';
import type { Email } from './mail.ts';

// The automated emails, in one place. None contains a message's text or any
// feedback: just enough to know where to look.

const hostOf = (site: Site) => site.publicUrl.replace(/^https?:\/\//, '');

export function signInCodeEmail(site: Site, to: string, code: string): Email {
  return renderEmail(
    {
      to,
      subject: `Your sign-in code: ${code}`,
      preview: 'Enter it on the sign-in page. It works once, for the next 10 minutes.',
      blocks: [
        { kind: 'heading', text: 'Your sign-in code' },
        { kind: 'text', text: `Enter this code on the sign-in page of ${hostOf(site)}:` },
        { kind: 'code', code },
        { kind: 'text', text: 'It works once, for the next 10 minutes.' },
        { kind: 'fine', text: 'If you didn’t ask for a code, you can ignore this email. No one can sign in without it.' },
      ],
    },
    site,
  );
}

export function feedbackReadyEmail(site: Site, to: string, a: { id: string; title: string; course: string }): Email {
  return renderEmail(
    {
      to,
      subject: `Your feedback on ${a.title} is ready`,
      preview: `Course staff have returned feedback on ${a.title}.`,
      blocks: [
        { kind: 'heading', text: 'Your feedback is ready' },
        { kind: 'text', text: `Course staff have returned feedback on ${a.title} in ${a.course}.` },
        { kind: 'button', label: 'Read your feedback', url: `${site.publicUrl}/a/${a.id}` },
        { kind: 'fine', text: 'If staff add to it later, you’ll see the changes there; we won’t email again.' },
      ],
    },
    site,
  );
}

export type UnreadSummary = { assignmentId: string; title: string; course: string; n: number };

export function messageDigestEmail(site: Site, to: string, unread: UnreadSummary[]): Email {
  const total = unread.reduce((n, u) => n + u.n, 0);
  const messages = total === 1 ? 'A new message' : `${total} new messages`;
  return renderEmail(
    {
      to,
      subject: unread.length === 1 ? `${messages} about ${unread[0]!.title}` : `${messages} on ${hostOf(site)}`,
      preview: unread.map((u) => `${u.title}: ${u.n} new`).join(' · '),
      blocks: [
        { kind: 'heading', text: total === 1 ? 'You have a new message' : `You have ${total} new messages` },
        {
          kind: 'list',
          items: unread.map((u) => ({
            title: `${u.course} · ${u.title}`,
            detail: u.n === 1 ? '1 new message' : `${u.n} new messages`,
            url: `${site.publicUrl}/a/${u.assignmentId}`,
          })),
        },
        { kind: 'fine', text: 'You get at most one of these emails a day.', link: { label: 'Turn them off', url: `${site.publicUrl}/account` } },
      ],
    },
    site,
  );
}
