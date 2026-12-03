import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import { createWorld, db, signIn, type World } from './world.ts';

// WCAG 2.2 A and AA, as far as automated checks go (axe-core), on every page
// in the states people see it: signed out, student, grader, instructor,
// administrator. Each page is checked in light and dark colour schemes.
//
// The PDF pages themselves are images of the student's handwriting; their
// text alternative is the page label, and notes carry the feedback as text.

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

let world: World;
let sub: string;
let admin: string;

async function audit(page: Page, name: string) {
  const out: string[] = [];
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const r = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    for (const v of r.violations) {
      out.push(`${name} [${scheme}] ${v.id} (${v.impact}): ${v.help}\n    ${v.nodes.slice(0, 4).map((n) => `${n.target.join(' ')} — ${n.failureSummary?.split('\n')[1]?.trim() ?? ''}`).join('\n    ')}`);
    }
  }
  return out;
}

test.beforeAll(async ({ browser }) => {
  world = await createWorld();
  admin = (await db.query(`insert into person (email, name, is_superuser) values ($1, 'Admin', true) returning email`, [`admin-${world.tag}@e2e.test`])).rows[0].email;
  // A submitted, graded and returned piece of work, so every view has content.
  const student = await (await browser.newContext()).newPage();
  await signIn(student, world.student.email);
  await student.goto(`/a/${world.assignmentId}`);
  await student.locator('input[type=file]').setInputFiles({ name: 'set1.pdf', mimeType: 'application/pdf', buffer: Buffer.from(makeSamplePdf(2)) });
  await expect(student.getByText(/2 pages/)).toBeVisible({ timeout: 20_000 });
  sub = (await db.query('select id from submission where student_id = $1', [world.student.id])).rows[0].id;
  const grader = await (await browser.newContext()).newPage();
  await signIn(grader, world.grader.email);
  await grader.goto(`/grade/${sub}`);
  await grader.getByRole('button', { name: '+ Note on problem 1' }).click();
  await grader.locator('.cm-content').first().pressSequentially('Check the case $n = 0$.');
  await grader.getByRole('button', { name: /Return to/ }).click();
  await expect(grader.getByText('Returned', { exact: true })).toBeVisible();
  await student.context().close();
  await grader.context().close();
});

test('every page meets WCAG 2.2 AA automated checks', async ({ browser }) => {
  test.setTimeout(180_000);
  const problems: string[] = [];
  const titles: [string, string][] = [];
  const as = async (email: string | null) => {
    const page = await (await browser.newContext()).newPage();
    if (email) await signIn(page, email);
    return page;
  };
  const visit = async (page: Page, path: string, ready: () => Promise<unknown>) => {
    await page.goto(path);
    await ready();
    titles.push([path, await page.title()]);
    problems.push(...(await audit(page, path.replace(/[0-9a-f-]{36}/g, ':id'))));
  };

  const anon = await as(null);
  await visit(anon, '/login', () => expect(anon.getByLabel('Email')).toBeVisible());
  await anon.getByLabel('Email').fill(world.student.email);
  await anon.getByRole('button', { name: 'Email me a code' }).click();
  await expect(anon.getByLabel('Code')).toBeVisible();
  problems.push(...(await audit(anon, '/login (code step)')));
  await visit(anon, '/privacy', () => expect(anon.getByRole('heading', { level: 1 })).toBeVisible());
  await visit(anon, '/terms', () => expect(anon.getByRole('heading', { level: 1 })).toBeVisible());

  const student = await as(world.student.email);
  await visit(student, '/', () => expect(student.getByRole('heading', { level: 1 })).toBeVisible());
  await visit(student, `/a/${world.assignmentId}`, () => expect(student.getByText('Check the case')).toBeVisible());
  await visit(student, `/a/${world.assignmentId}/pages/${sub}`, () => expect(student.locator('[data-page="1"] .pdf-canvas')).toBeVisible());
  await visit(student, '/account', () => expect(student.getByRole('heading', { level: 1 })).toBeVisible());

  const grader = await as(world.grader.email);
  await visit(grader, `/a/${world.assignmentId}`, () => expect(grader.locator('.progress-grid')).toBeVisible());
  await visit(grader, `/grade/${sub}`, () => expect(grader.locator('[data-page="0"] .pdf-canvas')).toBeVisible());
  // The pages scroll from the keyboard, and each is labelled.
  const desk = grader.getByRole('region', { name: 'Submitted work, 2 pages' });
  await desk.focus();
  await grader.keyboard.press('PageDown');
  await expect.poll(() => desk.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(grader.getByRole('img', { name: 'Page 2 of 2' })).toBeAttached();

  const inst = await as(world.instructor.email);
  await visit(inst, `/c/${world.courseId}`, () => expect(inst.getByRole('heading', { level: 1 })).toBeVisible());
  await visit(inst, `/c/${world.courseId}/roster`, () => expect(inst.getByText(world.student.email)).toBeVisible());
  await visit(inst, `/c/${world.courseId}/settings`, () => expect(inst.getByLabel('Course title')).toBeVisible());
  await visit(inst, `/c/${world.courseId}/new`, () => expect(inst.getByRole('heading', { level: 1 })).toBeVisible());

  const sup = await as(admin);
  await visit(sup, '/admin', () => expect(sup.getByRole('heading', { level: 1 })).toBeVisible());

  expect(problems, problems.join('\n')).toEqual([]);
  // Every page but home says where you are in its title (WCAG 2.4.2).
  const vague = titles.filter(([path, t]) => path !== '/' && !/ · grade\.rossprogram\.org$/.test(t));
  expect(vague).toEqual([]);
  expect(titles.find(([p]) => p.startsWith('/grade/'))![1]).toBe(`Student ${world.tag} · Set 1 · grade.rossprogram.org`);
});
