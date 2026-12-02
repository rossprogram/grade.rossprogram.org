// Admin commands that need no UI:
//   node src/cli.ts superuser <email> [name]   grant the superuser flag (creating the person)
//   node src/cli.ts dev-seed                   a sample course with staff and students (development only)

import { loadConfig } from './config.ts';
import { createPool, one, type Pool } from './db.ts';
import { migrate } from './migrate.ts';

const [cmd, ...args] = process.argv.slice(2);
const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db);

async function person(db: Pool, email: string, name: string) {
  return (await one<{ id: string }>(
    db,
    `insert into person (email, name) values ($1, $2)
     on conflict (email) do update set name = case when person.name = '' then excluded.name else person.name end
     returning id`,
    [email.toLowerCase(), name],
  ))!.id;
}

try {
  if (cmd === 'superuser') {
    const [email, name = ''] = args;
    if (!email) throw new Error('usage: cli.ts superuser <email> [name]');
    const id = await person(db, email, name);
    await db.query('update person set is_superuser = true where id = $1', [id]);
    console.log(`${email} is a superuser`);
  } else if (cmd === 'dev-seed') {
    if (config.production) throw new Error('dev-seed is for development only');
    const course = (await one<{ id: string }>(db, `insert into course (title) values ('Number Theory (dev)') returning id`))!.id;
    const people: [string, string, string][] = [
      ['blaze@example.test', 'Blaze (superuser)', 'instructor'],
      ['reyes@example.test', 'M. Reyes', 'instructor'],
      ['lindqvist@example.test', 'T. Lindqvist', 'grader'],
      ['ada@example.test', 'Ada Okafor', 'student'],
      ['ben@example.test', 'Ben Hart', 'student'],
      ['chen@example.test', 'Chen Wei', 'student'],
    ];
    for (const [email, name, role] of people) {
      const id = await person(db, email, name);
      await db.query('insert into membership (course_id, person_id, role) values ($1, $2, $3) on conflict do nothing', [
        course,
        id,
        role,
      ]);
    }
    await db.query(`update person set is_superuser = true where email = 'blaze@example.test'`);
    const due = new Date(Date.now() + 3 * 86400_000);
    due.setHours(17, 0, 0, 0);
    const a = (await one<{ id: string }>(
      db,
      `insert into assignment (course_id, title, due_at, problems_confirmed_at) values ($1, 'Set 1', $2, now()) returning id`,
      [course, due],
    ))!.id;
    for (let i = 1; i <= 6; i++) {
      await db.query('insert into problem (assignment_id, position, label) values ($1, $2, $3)', [a, i, String(i)]);
    }
    console.log('Seeded "Number Theory (dev)". Sign in as any of:');
    for (const [email, , role] of people) console.log(`  ${email.padEnd(26)} ${role}`);
    console.log('Login codes are printed by the web process.');
  } else {
    console.log('commands: superuser <email> [name] | dev-seed');
  }
} finally {
  await db.end();
}
