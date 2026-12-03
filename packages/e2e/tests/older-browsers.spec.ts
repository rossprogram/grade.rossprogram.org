import { expect, test } from '@playwright/test';

// Older Safari (many iPads) has no Iterator global, and the modern pdf.js
// build used it at load time ("Can't find variable: Iterator"). Simulate that
// browser and check that a page rendering a PDF still works.
test('PDF pages render without the Iterator global (older Safari)', async ({ page }) => {
  await page.addInitScript(() => {
    delete (globalThis as { Iterator?: unknown }).Iterator;
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/spike'); // the pen spike renders a generated PDF without signing in
  await expect.poll(() => page.locator('[data-page="0"] .pdf-canvas').evaluate((c) => (c as HTMLCanvasElement).width)).toBeGreaterThan(0);
  const inked = await page.locator('[data-page="0"] .pdf-canvas').evaluate((c) => {
    const el = c as HTMLCanvasElement;
    const d = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4 * 101) if (d[i]! < 128 && d[i + 3]! > 0) dark++;
    return dark;
  });
  expect(inked).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});
