import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import { createWorld, db, inkPixels, signIn, type World } from './world.ts';

// Hold to straighten, and the lasso: judged by the pixels on the page's ink canvas.

/** A fresh student submission and a grader's page open on it, so tests don't share ink. */
async function open(browser: import('@playwright/test').Browser) {
  const world: World = await createWorld();
  const s = await (await browser.newContext()).newPage();
  await signIn(s, world.student.email);
  await s.goto(`/a/${world.assignmentId}`);
  await s.locator('input[type=file]').setInputFiles({ name: 'set1.pdf', mimeType: 'application/pdf', buffer: Buffer.from(makeSamplePdf(2)) });
  await expect(s.getByText(/2 pages/)).toBeVisible({ timeout: 20_000 });
  const sub = (await db.query('select id from submission where student_id = $1', [world.student.id])).rows[0].id;
  await s.context().close();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await signIn(page, world.grader.email);
  await page.goto(`/grade/${sub}`);
  await expect(page.locator('[data-page="0"] .pdf-canvas')).toBeVisible();
  await expect.poll(() => page.locator('[data-page="0"]').evaluate((el) => Number((el as HTMLElement).dataset.scale))).toBeGreaterThan(0);
  return page;
}

/** Ink pixels on page 0, in CSS px relative to the page: their box, and the farthest any is from a line. */
function inkStats(page: Page, line?: [number, number, number, number]) {
  return page.evaluate((line) => {
    const c = document.querySelector<HTMLCanvasElement>('[data-page="0"] .ink-canvas')!;
    const r = c.width / c.getBoundingClientRect().width;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, far = 0, orange = 0, n = 0;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i]! < 128) continue;
      n++;
      const px = ((i - 3) / 4) % c.width, py = Math.floor((i - 3) / 4 / c.width);
      const x = px / r, y = py / r;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      if (d[i - 3]! > 200 && d[i - 2]! < 140 && d[i - 1]! < 60) orange++;
      if (line) {
        const [ax, ay, bx, by] = line;
        const len = Math.hypot(bx - ax, by - ay);
        far = Math.max(far, Math.abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / len);
      }
    }
    return { n, x0, y0, x1, y1, far, orange };
  }, line);
}

async function pageOrigin(page: Page) {
  const b = (await page.locator('[data-page="0"]').boundingBox())!;
  return { x: b.x, y: b.y };
}

/** Draw through points (page-relative CSS px) with the mouse; optionally rest before lifting. */
async function stroke(page: Page, pts: [number, number][], restMs = 0) {
  const o = await pageOrigin(page);
  await page.mouse.move(o.x + pts[0]![0], o.y + pts[0]![1]);
  await page.mouse.down();
  for (const [x, y] of pts.slice(1)) await page.mouse.move(o.x + x, o.y + y, { steps: 4 });
  if (restMs) await page.waitForTimeout(restMs);
  return {
    lift: () => page.mouse.up(),
    moveTo: (x: number, y: number) => page.mouse.move(o.x + x, o.y + y, { steps: 8 }),
  };
}

const wobble: [number, number][] = Array.from({ length: 13 }, (_, i) => [100 + i * 25, 300 + (i % 2 ? 8 : -8)]);

test('holding the pen at the end of a rough line makes it straight; the end can still move', async ({ browser }) => {
  const page = await open(browser);
  // Not held: it keeps its wobble.
  await (await stroke(page, wobble)).lift();
  await expect.poll(() => inkPixels(page)).toBeGreaterThan(50);
  expect((await inkStats(page, [100, 292, 400, 292])).far).toBeGreaterThan(8);
  await page.keyboard.press('Control+z');
  await expect.poll(() => inkPixels(page)).toBe(0);

  // Held: straight, from the first point to the last.
  await (await stroke(page, wobble, 700)).lift();
  await expect.poll(() => inkPixels(page)).toBeGreaterThan(50);
  let s = await inkStats(page, [100, 292, 400, 292]);
  expect(s.far).toBeLessThan(4);
  await page.keyboard.press('Control+z');

  // Held, then moved: still straight, now to where the pen went.
  const h = await stroke(page, wobble, 700);
  await h.moveTo(450, 420);
  await h.lift();
  await expect.poll(() => inkPixels(page)).toBeGreaterThan(50);
  s = await inkStats(page, [100, 292, 450, 420]);
  expect(s.far).toBeLessThan(4);
  expect(s.x1).toBeGreaterThan(445);
  expect(s.y1).toBeGreaterThan(415);

  // A curve isn't straightened, however long the pen rests.
  await page.keyboard.press('Control+z');
  const arch: [number, number][] = Array.from({ length: 13 }, (_, i) => [100 + i * 25, 400 - 80 * Math.sin((Math.PI * i) / 12)]);
  await (await stroke(page, arch, 700)).lift();
  await expect.poll(() => inkPixels(page)).toBeGreaterThan(50);
  expect((await inkStats(page, [100, 400, 400, 400])).far).toBeGreaterThan(60);
});

test('the lasso selects ink to move, recolour, nudge and delete, each one undo step', async ({ browser }) => {
  const page = await open(browser);
  await (await stroke(page, [[120, 200], [220, 210]])).lift(); // inside the loop below
  await (await stroke(page, [[120, 500], [220, 510]])).lift(); // outside it
  await expect.poll(() => inkPixels(page)).toBeGreaterThan(100);
  const before = await inkStats(page);

  await page.keyboard.press('l');
  await (await stroke(page, [[90, 170], [260, 170], [260, 250], [90, 250], [90, 175]])).lift();
  const box = page.locator('.lasso-box');
  await expect(box).toBeVisible();
  await expect(page.locator('.lasso-count')).toHaveText('1');
  // The selection and its bar meet the same accessibility checks as every page.
  const axe = await new AxeBuilder({ page }).include('.desk').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);
  if (process.env.SHOTS) await page.screenshot({ path: '/tmp/claude-1000/-home-jim-grade-rossprogram-org/a19df90c-839c-447a-a285-4d2f08ed7b14/scratchpad/lasso.png', clip: { x: 0, y: 0, width: 900, height: 500 } });

  // Drag the selection 150px right.
  const b = (await box.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 150, b.y + b.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => (await inkStats(page)).x1).toBeGreaterThan(before.x1 + 140);
  // The stroke outside the loop stayed: ink still starts at the same left edge.
  expect((await inkStats(page)).x0).toBeCloseTo(before.x0, 0);

  // Recolour, then nudge with the keyboard.
  await page.getByRole('button', { name: 'Recolour orange' }).click();
  await expect.poll(async () => (await inkStats(page)).orange).toBeGreaterThan(50);
  const x1 = (await inkStats(page)).x1;
  await box.focus();
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await inkStats(page)).x1).toBeGreaterThan(x1 + 5);

  // Undo steps back through nudge, recolour and move, one at a time.
  await page.locator('.desk').focus();
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await inkStats(page)).x1).toBeCloseTo(x1, 0);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await inkStats(page)).orange).toBe(0);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await inkStats(page)).x1).toBeCloseTo(before.x1, 0);

  // Select again and delete.
  await (await stroke(page, [[90, 170], [260, 170], [260, 250], [90, 250], [90, 175]])).lift();
  await page.locator('.lasso-bar').getByRole('button', { name: 'Delete' }).click();
  await expect.poll(async () => (await inkStats(page)).y0).toBeGreaterThan(450);
  await expect(box).toHaveCount(0);
});
