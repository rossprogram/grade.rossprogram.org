import { execSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';

// End-to-end tests against the dev stack (Postgres, RustFS, web, worker,
// client). Start services first: `npm run services`. The dev servers are
// started here if they aren't already running.

function systemChromium(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM) return process.env.PLAYWRIGHT_CHROMIUM;
  try {
    return execSync('command -v chromium || command -v google-chrome', { shell: '/bin/sh' }).toString().trim() || undefined;
  } catch {
    return undefined; // fall back to Playwright's own download
  }
}

export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:5173',
    launchOptions: { executablePath: systemChromium() },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run dev',
    cwd: '../..',
    url: 'http://localhost:5173/api/health',
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
