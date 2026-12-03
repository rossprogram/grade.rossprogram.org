import { expect, test } from '@playwright/test';
import { createWorld, db, inkPixels, signIn, type World } from './world.ts';

// Real TeX, end to end: the compiler image under Docker
// (docker compose --profile tex up -d). Skipped when it isn't running.

const TEX_URL = process.env.TEX_LOCAL_URL ?? 'http://127.0.0.1:9001/2015-03-31/functions/function/invocations';
const compilerUp = await fetch(TEX_URL, { method: 'POST', body: '{}' }).then(() => true, () => false);

const GOOD = String.raw`\documentclass{article}
\usepackage{amsmath}
\begin{document}
\section*{Problem 1}
For every $n \ge 1$, $\sum_{k=1}^{n} k = \frac{n(n+1)}{2}$.
\newpage
\section*{Problem 2}
There are infinitely many primes.
\end{document}`;
const BAD = String.raw`\documentclass{article}\begin{document}\nosuchmacro\end{document}`;
const PROBLEM_SET = String.raw`\documentclass{article}\begin{document}\textbf{Problem 1.} Prove it.\end{document}`;

let world: World;
test.beforeAll(async () => {
  world = await createWorld();
});
test.afterAll(async () => {
  await db.end();
});

test.describe('TeX', () => {
  test.skip(!compilerUp, 'TeX compiler not running (docker compose --profile tex up -d)');

  test('a student’s TeX compiles, a broken one shows its log, and graders see the pages', async ({ browser }) => {
    const student = await (await browser.newContext()).newPage();
    await signIn(student, world.student.email);
    await student.goto(`/a/${world.assignmentId}`);
    const input = student.locator('input[type=file]');

    await input.setInputFiles({ name: 'set1.tex', mimeType: 'text/x-tex', buffer: Buffer.from(GOOD) });
    await expect(student.getByText(/2 pages/)).toBeVisible({ timeout: 60_000 });
    await expect(student.getByRole('link', { name: '.tex' }).first()).toBeVisible();

    await input.setInputFiles({ name: 'broken.tex', mimeType: 'text/x-tex', buffer: Buffer.from(BAD) });
    await expect(student.getByText(/did not compile/)).toBeVisible({ timeout: 60_000 });
    const logHref = await student.getByRole('link', { name: 'Show the log' }).getAttribute('href');
    const log = await student.evaluate((u) => fetch(u!).then((r) => r.text()), logHref);
    expect(log).toContain('Undefined control sequence');

    // The grader opens version 1 and its compiled pages render.
    const v1 = (await db.query(`select id from submission where student_id = $1 and version = 1`, [world.student.id])).rows[0].id;
    const grader = await (await browser.newContext()).newPage();
    await signIn(grader, world.grader.email);
    await grader.goto(`/grade/${v1}`);
    await expect(grader.locator('[data-page="1"]')).toBeAttached({ timeout: 20_000 });
    await expect.poll(() => grader.locator('[data-page="0"] .pdf-canvas').evaluate((c) => (c as HTMLCanvasElement).width)).toBeGreaterThan(0);
    expect(await inkPixels(grader)).toBe(0);
  });

  test('a TeX problem set compiles to the PDF students download', async ({ browser }) => {
    const inst = await (await browser.newContext()).newPage();
    await signIn(inst, world.instructor.email);
    await inst.goto(`/a/${world.assignmentId}`);
    await inst.getByRole('button', { name: 'Edit set' }).click();
    await inst.locator('form.edit-box input[type=file]').setInputFiles({ name: 'set1.tex', mimeType: 'text/x-tex', buffer: Buffer.from(PROBLEM_SET) });
    await inst.getByRole('button', { name: 'Save' }).click();
    await expect(inst.getByRole('link', { name: 'Problem set PDF' })).toBeVisible({ timeout: 60_000 });
    await expect(inst.getByRole('link', { name: '.tex source' })).toBeVisible();

    const student = await (await browser.newContext()).newPage();
    await signIn(student, world.student.email);
    await student.goto(`/a/${world.assignmentId}`);
    const href = await student.getByRole('link', { name: 'Problem set PDF' }).getAttribute('href');
    const head = await student.evaluate((u) => fetch(u!).then((r) => r.arrayBuffer()).then((b) => new TextDecoder().decode(b.slice(0, 5))), href);
    expect(head).toBe('%PDF-');
    expect(await student.getByRole('link', { name: '.tex source' }).count()).toBe(0);
  });
});
