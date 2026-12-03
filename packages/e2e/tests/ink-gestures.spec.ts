import { expect, test, type Page } from '@playwright/test';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import { createWorld, db, draw, inkPixels, signIn, type World } from './world.ts';

// iPad gestures on the grading view, sent as real multi-finger touch input
// (Chrome's DevTools protocol): pinch zoom around the fingers, two- and
// three-finger taps for undo and redo; also trackpad zoom, the eraser's ring
// and the hideable notes panel.

let world: World;
let sub: string;

test.beforeAll(async ({ browser }) => {
  world = await createWorld();
  const s = await (await browser.newContext()).newPage();
  await signIn(s, world.student.email);
  await s.goto(`/a/${world.assignmentId}`);
  await s.locator('input[type=file]').setInputFiles({ name: 'set1.pdf', mimeType: 'application/pdf', buffer: Buffer.from(makeSamplePdf(3)) });
  await expect(s.getByText(/3 pages/)).toBeVisible({ timeout: 20_000 });
  sub = (await db.query('select id from submission where student_id = $1', [world.student.id])).rows[0].id;
  await s.context().close();
});

async function grader(browser: import('@playwright/test').Browser, viewport = { width: 1180, height: 820 }) {
  const page = await (await browser.newContext({ viewport, hasTouch: true })).newPage();
  await signIn(page, world.grader.email);
  await page.goto(`/grade/${sub}`);
  await expect(page.locator('[data-page="0"] .pdf-canvas')).toBeVisible();
  await expect.poll(() => page.locator('[data-page="0"]').evaluate((el) => Number((el as HTMLElement).dataset.scale))).toBeGreaterThan(0);
  return page;
}

const scaleOf = (page: Page) => page.locator('[data-page="0"]').evaluate((el) => Number((el as HTMLElement).dataset.scale));

/** The point on page 0 (PDF points) under a screen point. */
const pagePointAt = (page: Page, x: number, y: number) =>
  page.locator('[data-page="0"]').evaluate((el, [x, y]) => {
    const r = el.getBoundingClientRect();
    const k = Number((el as HTMLElement).dataset.scale);
    return [(x! - r.left) / k, (y! - r.top) / k];
  }, [x, y]);

/** Multi-finger touch: each frame lists every finger's position. */
async function touch(page: Page, frames: [number, number][][], gapMs = 16) {
  const cdp = await page.context().newCDPSession(page);
  const points = (f: [number, number][]) => f.map(([x, y], id) => ({ x, y, id, radiusX: 4, radiusY: 4, force: 0.5 }));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(frames[0]!) });
  for (const f of frames.slice(1)) {
    await page.waitForTimeout(gapMs);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(f) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** A point over page 0, as fractions of its box. */
async function over(page: Page, fx: number, fy: number): Promise<[number, number]> {
  const b = (await page.locator('[data-page="0"]').boundingBox())!;
  return [b.x + fx * b.width, b.y + fy * b.height];
}

test('pinching zooms around the fingers, and the page stays sharp', async ({ browser }) => {
  const page = await grader(browser);
  const before = await scaleOf(page);
  const [cx, cy] = await over(page, 0.4, 0.3);
  const under = await pagePointAt(page, cx, cy);
  const frames: [number, number][][] = [];
  for (let i = 0; i <= 10; i++) {
    const d = 40 + i * 4; // fingers spread from 80px to 160px apart: 2×
    frames.push([[cx - d, cy], [cx + d, cy]]);
  }
  await touch(page, frames);
  await expect.poll(() => scaleOf(page)).toBeCloseTo(before * 2, 1);
  // The point under the fingers is still under them.
  const after = await pagePointAt(page, cx, cy);
  expect(Math.abs(after[0]! - under[0]!)).toBeLessThan(4);
  expect(Math.abs(after[1]! - under[1]!)).toBeLessThan(4);
  // No transform left over, and the page re-rendered at the new size.
  expect(await page.locator('.desk-pages').evaluate((el) => (el as HTMLElement).style.transform)).toBe('');
  await expect
    .poll(() => page.locator('[data-page="0"] .pdf-canvas').evaluate((c) => (c as HTMLCanvasElement).width / c.getBoundingClientRect().width))
    .toBeGreaterThan(0.9);
});

test('ctrl+scroll (trackpad pinch) zooms around the pointer', async ({ browser }) => {
  const page = await grader(browser, { width: 1440, height: 900 });
  const before = await scaleOf(page);
  const [cx, cy] = await over(page, 0.6, 0.25);
  const under = await pagePointAt(page, cx, cy);
  await page.mouse.move(cx, cy);
  await page.keyboard.down('Control');
  for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -20);
  await page.keyboard.up('Control');
  await expect.poll(() => scaleOf(page)).toBeGreaterThan(before * 1.5);
  const after = await pagePointAt(page, cx, cy);
  expect(Math.abs(after[0]! - under[0]!)).toBeLessThan(4);
  expect(Math.abs(after[1]! - under[1]!)).toBeLessThan(4);
});

test('a two-finger tap undoes, a three-finger tap redoes', async ({ browser }) => {
  const page = await grader(browser);
  await draw(page, [0.6, 0.5], [0.8, 0.55]);
  await expect.poll(() => inkPixels(page)).toBeGreaterThan(50);
  const [x, y] = await over(page, 0.5, 0.5);
  await touch(page, [[[x, y], [x + 60, y]]]);
  await expect(page.getByRole('status').filter({ hasText: 'Undone' })).toBeVisible();
  await expect.poll(() => inkPixels(page)).toBe(0);
  await touch(page, [[[x, y], [x + 60, y], [x + 120, y]]]);
  await expect(page.getByRole('status').filter({ hasText: 'Redone' })).toBeVisible();
  await expect.poll(() => inkPixels(page)).toBeGreaterThan(50);
  // A two-finger drag scrolls or zooms; it never undoes.
  await touch(page, [[[x, y], [x + 60, y]], [[x, y - 40], [x + 60, y - 40]], [[x, y - 80], [x + 60, y - 80]]]);
  await page.waitForTimeout(300);
  expect(await inkPixels(page)).toBeGreaterThan(50);
});

test('the eraser shows its reach', async ({ browser }) => {
  const page = await grader(browser);
  const ring = page.locator('.eraser-ring');
  const [x, y] = await over(page, 0.5, 0.6);
  await page.keyboard.press('e');
  await page.mouse.move(x, y);
  await expect(ring).toBeVisible();
  const box = (await ring.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - x)).toBeLessThan(2);
  expect(Math.abs(box.y + box.height / 2 - y)).toBeLessThan(2);
  await page.keyboard.press('p');
  await expect(ring).toBeHidden();
});

test('in portrait the notes panel starts hidden, opens over the page, and is remembered', async ({ browser }) => {
  const page = await grader(browser, { width: 820, height: 1180 });
  const tab = page.getByRole('button', { name: /^Notes/ });
  await expect(tab).toBeVisible();
  await expect(page.locator('#note-panel')).toBeHidden();
  // The page has most of the width.
  const pageWidth = (await page.locator('[data-page="0"]').boundingBox())!.width;
  expect(pageWidth).toBeGreaterThan(560);
  await tab.click();
  await expect(page.locator('#note-panel')).toBeVisible();
  // It lies over the page rather than shrinking it.
  expect((await page.locator('[data-page="0"]').boundingBox())!.width).toBeCloseTo(pageWidth, 0);
  // Tapping a "+ Note" works from the open panel; then hide it with \.
  await page.locator('.desk').focus();
  await page.keyboard.press('\\');
  await expect(page.locator('#note-panel')).toBeHidden();
  await page.keyboard.press('\\');
  await expect(page.locator('#note-panel')).toBeVisible();
  await page.reload();
  await expect(page.locator('#note-panel')).toBeVisible();
});
