// Writes every automated email, as sent, to email-preview/ for a look in a
// browser (both the HTML and the plain-text part):
//   npm -w @grade/server run email:preview
import { mkdir, writeFile } from 'node:fs/promises';
import { feedbackReadyEmail, messageDigestEmail, signInCodeEmail } from '../src/emails.ts';

const site = { publicUrl: 'https://grade.rossprogram.org', help: 'ross@rossprogram.org' };
const id = '00000000-0000-0000-0000-000000000000';
const samples = {
  'sign-in-code': signInCodeEmail(site, 'student@example.com', '482913'),
  'feedback-ready': feedbackReadyEmail(site, 'student@example.com', { id, title: 'Set 3: Quadratic reciprocity', course: 'Number Theory' }),
  'digest-one': messageDigestEmail(site, 'grader@example.com', [{ assignmentId: id, title: 'Set 3', course: 'Number Theory', n: 1 }]),
  'digest-many': messageDigestEmail(site, 'grader@example.com', [
    { assignmentId: id, title: 'Set 3', course: 'Number Theory', n: 2 },
    { assignmentId: id, title: 'Set 4 <draft> & notes', course: 'Number Theory', n: 1 },
    { assignmentId: id, title: 'Week 2', course: 'Combinatorics', n: 4 },
  ]),
};
const dir = new URL('../email-preview/', import.meta.url);
await mkdir(dir, { recursive: true });
for (const [name, e] of Object.entries(samples)) {
  await writeFile(new URL(`${name}.html`, dir), e.html!);
  await writeFile(new URL(`${name}.txt`, dir), `Subject: ${e.subject}\n\n${e.text}`);
}
console.log(`wrote ${Object.keys(samples).length} emails to ${dir.pathname}`);
