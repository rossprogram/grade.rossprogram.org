import { expect, test } from '@playwright/test';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import { createWorld, db, draw, inkPixels, signIn, type World } from './world.ts';

// The whole loop in real browsers against the dev stack: a student submits,
// a grader inks, writes a TeX note and returns, the student reads it, and a
// later edit reaches the student's open page live.

let world: World;
test.beforeAll(async () => {
  world = await createWorld();
});
test.afterAll(async () => {
  await db.end();
});

test('submit, grade, return, read, live edit', async ({ browser }) => {
  const studentCtx = await browser.newContext();
  const graderCtx = await browser.newContext();
  const student = await studentCtx.newPage();
  const grader = await graderCtx.newPage();

  // ── The student submits a PDF (straight to storage, then processed by the worker).
  await signIn(student, world.student.email);
  await student.goto(`/a/${world.assignmentId}`);
  await student.getByLabel('Message course staff').fill('Does problem 2 need $n > 1$?');
  await student.getByRole('button', { name: 'Send' }).click();
  await expect(student.locator('.message-text .katex')).toBeVisible();
  await student.locator('input[type=file]').setInputFiles({
    name: 'set1.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(makeSamplePdf(3)),
  });
  await expect(student.getByText('Version 1', { exact: true })).toBeVisible();
  await expect(student.getByText(/3 pages/)).toBeVisible({ timeout: 20_000 });

  // ── The grader opens it, inks, writes a note, marks reviewed, returns.
  await signIn(grader, world.grader.email);
  await grader.goto(`/a/${world.assignmentId}`);
  // In the progress grid, a student's name opens their submission for grading.
  await grader.locator('.progress-grid').getByRole('link', { name: `Student ${world.tag}`, exact: true }).click();
  await expect(grader.locator('[data-page="0"] .pdf-canvas')).toBeVisible();
  await expect.poll(() => grader.locator('[data-page="0"]').evaluate((el) => (el as HTMLElement).dataset.scale)).toBeTruthy();
  await draw(grader, [0.7, 0.2], [0.85, 0.12]);
  await expect.poll(() => inkPixels(grader)).toBeGreaterThan(50);

  // Moving between problems: ] and [ , or the buttons.
  const current = () => grader.locator('.problem-rail [aria-current="true"]').textContent();
  expect(await current()).toBe('1');
  await expect(grader.getByRole('button', { name: '← Previous problem' })).toBeDisabled();
  await grader.keyboard.press(']');
  await expect.poll(current).toBe('2');
  await grader.getByRole('button', { name: 'Next problem →' }).click();
  await expect.poll(current).toBe('3');
  await expect(grader.getByRole('button', { name: 'Next problem →' })).toBeDisabled();
  await grader.keyboard.press('[');
  await grader.getByRole('button', { name: '← Previous problem' }).click();
  await expect.poll(current).toBe('1');

  await grader.getByRole('button', { name: '+ Note on problem 1' }).click();
  // Typing [ or ] in a note is text, not navigation.
  await grader.locator('.cm-content').first().pressSequentially('Your base case is $n = 1$; the claim starts at $n = 0$. See [3].');
  expect(await current()).toBe('1');
  await expect(grader.locator('.note-card .rendered .katex').first()).toBeVisible();
  // Mark where problem 1 starts: a tab in the margin and a bar along its extent.
  const inkBefore = await inkPixels(grader);
  await grader.getByRole('button', { name: 'Mark where problem 1 starts' }).click();
  const page0 = (await grader.locator('[data-page="0"]').boundingBox())!;
  await grader.mouse.click(page0.x + page0.width * 0.5, page0.y + page0.height * 0.15);
  await expect(grader.getByLabel('Problem 1 starts here')).toBeVisible();
  await expect(grader.locator('.region-band').first()).toBeVisible();
  await expect(grader.getByText(/Starts on page 1/)).toBeVisible();
  expect(await inkPixels(grader)).toBe(inkBefore); // placing a start leaves no ink
  await grader.screenshot({ path: 'test-results/grading-view.png' });
  await grader.getByRole('button', { name: 'By problem' }).click();
  await expect(grader).toHaveURL(/by=problem/);
  await grader.getByRole('button', { name: 'By student' }).click();

  await grader.getByRole('button', { name: 'Mark reviewed →' }).click();
  await expect(grader.getByRole('button', { name: /Problem 1, has feedback/ })).toBeVisible();
  // The question is waiting in the thread; answer it from the grading view.
  await grader.getByRole('button', { name: /Thread with/ }).click();
  await expect(grader.getByText(/Does problem 2 need/)).toBeVisible();
  await grader.getByLabel(/Message .* \(all course staff see this\)/).fill('Yes: the claim is for $n \\ge 2$.');
  await grader.getByRole('button', { name: 'Send' }).click();
  await expect(grader.locator('.timeline .message-text')).toHaveCount(2);
  await grader.getByRole('button', { name: '← Notes' }).click();

  await grader.getByRole('button', { name: /Return to/ }).click();
  await expect(grader.getByText('Returned', { exact: true })).toBeVisible();

  // ── The student sees the feedback: purple square 1, black 2 and 3, the note rendered.
  await student.reload();
  await expect(student.getByRole('link', { name: 'Problem 1, has feedback' })).toBeVisible();
  await expect(student.getByLabel('Problem 2, read, no comments')).toBeVisible();
  await expect(student.locator('.feedback-text').getByText(/base case is/)).toBeVisible();
  await expect(student.locator('.feedback-text .katex').first()).toBeVisible();
  // The reply and the return are in the student's thread.
  await expect(student.locator('.timeline').getByText(/the claim is for/)).toBeVisible();
  await expect(student.locator('.timeline').getByText('Feedback returned')).toBeVisible();

  // ── Their pages show the ink, read-only (no pen tools).
  await student.getByRole('link', { name: 'Open your pages with ink →' }).click();
  await expect.poll(() => inkPixels(student), { timeout: 15_000 }).toBeGreaterThan(50);
  await expect(student.getByRole('button', { name: 'Pen (P)' })).toHaveCount(0);
  const before = await inkPixels(student);

  // ── Edits after return show live on the student's open page.
  await draw(grader, [0.2, 0.5], [0.6, 0.55]);
  await expect.poll(() => inkPixels(student), { timeout: 10_000 }).toBeGreaterThan(before + 50);

  // ── The return email was queued once.
  const emails = await db.query(`select count(*)::int as n from pgboss.job where name = 'send-email' and data->>'to' = $1`, [world.student.email]);
  expect(emails.rows[0].n).toBe(1);

  await studentCtx.close();
  await graderCtx.close();
});
