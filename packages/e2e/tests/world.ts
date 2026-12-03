import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import pg from 'pg';
import { codeHash } from '@grade/server/auth.ts';
import { loadConfig } from '@grade/server/config.ts';

// Test data for one run: a fresh course with its own people, so runs never
// collide with each other or with the dev seed.

const config = loadConfig();
// Shared by every spec file in the run, so none of them closes it; idle connections let the process exit.
export const db = new pg.Pool({ connectionString: config.databaseUrl, max: 2, allowExitOnIdle: true });

export type World = Awaited<ReturnType<typeof createWorld>>;

export async function createWorld() {
  const tag = randomBytes(3).toString('hex');
  const one = async <T>(sql: string, params: unknown[]) => (await db.query(sql, params)).rows[0] as T;
  const person = (who: string, name: string) =>
    one<{ id: string; email: string }>('insert into person (email, name) values ($1, $2) returning id, email', [
      `${who}-${tag}@e2e.test`,
      name,
    ]);
  const course = await one<{ id: string }>('insert into course (title) values ($1) returning id', [`E2E ${tag}`]);
  const grader = await person('grader', `Grader ${tag}`);
  const instructor = await person('instructor', `Instructor ${tag}`);
  const student = await person('student', `Student ${tag}`);
  await db.query(
    `insert into membership (course_id, person_id, role) values ($1, $2, 'grader'), ($1, $3, 'student'), ($1, $4, 'instructor')`,
    [course.id, grader.id, student.id, instructor.id],
  );
  const assignment = await one<{ id: string }>(
    `insert into assignment (course_id, title, due_at, problems_confirmed_at) values ($1, 'Set 1', now() + interval '2 days', now()) returning id`,
    [course.id],
  );
  for (const [i, label] of ['1', '2', '3'].entries()) {
    await db.query('insert into problem (assignment_id, position, label) values ($1, $2, $3)', [assignment.id, i + 1, label]);
  }
  return { tag, courseId: course.id, assignmentId: assignment.id, grader, student, instructor };
}

const CODE = '424242';

/**
 * Sign in through the real form. The emailed code goes to the web process's
 * console, so the test plants its own code after asking for one (the newest
 * code is the one that counts).
 */
export async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await page.getByLabel('Code').waitFor();
  await db.query(
    `insert into login_code (email, code_hash, expires_at, created_at) values ($1, $2, now() + interval '10 minutes', now() + interval '1 second')`,
    [email, codeHash(config.secret, email, CODE)],
  );
  await page.getByLabel('Code').fill(CODE);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
}

/** Pixels with any ink on a page's committed-ink canvas. */
export function inkPixels(page: Page, pageIndex = 0): Promise<number> {
  return page.evaluate((i) => {
    const c = document.querySelector<HTMLCanvasElement>(`[data-page="${i}"] .ink-canvas`);
    if (!c || c.width === 0) return 0;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let k = 3; k < d.length; k += 4) if (d[k]! > 0) n++;
    return n;
  }, pageIndex);
}

/** Draw a stroke with the mouse on a page, in fractions of its size. */
export async function draw(page: Page, from: [number, number], to: [number, number], pageIndex = 0) {
  const box = (await page.locator(`[data-page="${pageIndex}"]`).boundingBox())!;
  const at = ([fx, fy]: [number, number]) => [box.x + fx * box.width, box.y + fy * box.height] as const;
  const [x0, y0] = at(from);
  const [x1, y1] = at(to);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 20 });
  await page.mouse.up();
}
