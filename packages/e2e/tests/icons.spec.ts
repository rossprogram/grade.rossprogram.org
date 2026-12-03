import { expect, test } from '@playwright/test';

test('the favicon and app icons load', async ({ page }) => {
  await page.goto('/login');
  const sizes = await page.evaluate(async () => {
    const load = (src: string) =>
      new Promise<number>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img.naturalWidth);
        img.onerror = () => resolve(0);
        img.src = src;
      });
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]')!.href;
    return { svg: await load(icon), ico: await load('/favicon.ico'), apple: await load('/apple-touch-icon.png') };
  });
  expect(sizes.svg).toBeGreaterThan(0);
  expect(sizes.ico).toBeGreaterThanOrEqual(16);
  expect(sizes.apple).toBe(180);
});
