import { describe, expect, it } from 'vitest';
import { feedbackReadyEmail, messageDigestEmail, signInCodeEmail } from '../src/emails.ts';
import { withFooter } from '../src/mail.ts';

const site = { publicUrl: 'https://grade.test', help: 'help@x.test' };
const all = () => [
  signInCodeEmail(site, 'a@x.test', '123456'),
  feedbackReadyEmail(site, 'a@x.test', { id: 'A1', title: 'Set <1> & "more"', course: 'Number Theory' }),
  messageDigestEmail(site, 'a@x.test', [
    { assignmentId: 'A1', title: 'Set 1', course: 'NT', n: 2 },
    { assignmentId: 'A2', title: '<script>alert(1)</script>', course: 'NT', n: 1 },
  ]),
];

describe('automated emails', () => {
  it('each has a plain-text and an HTML part, both with the footer', () => {
    for (const e of all()) {
      expect(e.text).toContain('Replies to this address are not read. For help, write to help@x.test.');
      expect(e.html).toMatch(/^<!doctype html>/);
      expect(e.html).toContain('mailto:help@x.test');
      expect(e.html).toContain('lang="en"');
      // The mailer leaves composed emails alone (no second footer).
      expect(withFooter(e, 'help@x.test')).toBe(e);
    }
  });

  it('escapes titles in HTML and keeps them literal in text', () => {
    const [, feedback, digest] = all();
    expect(feedback!.html).toContain('Set &lt;1&gt; &amp; &quot;more&quot;');
    expect(feedback!.html).not.toContain('Set <1>');
    expect(feedback!.text).toContain('Set <1> & "more"');
    expect(digest!.html).not.toContain('<script>');
  });

  it('links only to the site and the help address, and loads nothing remote', () => {
    for (const e of all()) {
      const hrefs = [...e.html!.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);
      expect(hrefs.length).toBeGreaterThan(0);
      for (const h of hrefs) expect(h.startsWith('https://grade.test') || h === 'mailto:help@x.test').toBe(true);
      expect(e.html).not.toMatch(/<img|src=|url\(|@import|<link/);
    }
  });

  it('the code is in the subject, the text and the HTML; the digest says how many and where', () => {
    const [code, , digest] = all();
    expect(code!.subject).toBe('Your sign-in code: 123456');
    expect(code!.text).toContain('    123456');
    expect(code!.html).toContain('>123456</span>');
    expect(digest!.subject).toBe('3 new messages on grade.test');
    expect(digest!.text).toContain('* NT · Set 1 (2 new messages)\n  https://grade.test/a/A1');
    expect(messageDigestEmail(site, 'a@x.test', [{ assignmentId: 'A1', title: 'Set 1', course: 'NT', n: 1 }]).subject).toBe(
      'A new message about Set 1',
    );
  });
});
