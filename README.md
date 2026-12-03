# grade.rossprogram.org

Formative grading platform for Ross courses. See [PLAN.md](PLAN.md) for the
product and [ARCHITECTURE.md](ARCHITECTURE.md) for the design.

## Status

| Build step | State |
|---|---|
| 1. Pen and PDF spike | Done; awaiting measurements on a real iPad (`/spike`) |
| 2. Login, courses and roster, assignments, submit, download, bulk export | Done |
| 3. Notes, realtime, reviewed marks, return, student view | Done |
| 4. TeX compilation on Lambda | Waiting on AWS decisions |
| 5. Problem splitting and the per-problem view | Done (model calls need credentials and a course's AI switch) |
| 6. Progress grid and needs attention | Done |
| 7. Comment bank, chat, external-editor endpoints | Done |

## Layout

```
packages/
  shared/   Yjs feedback-layer schema and validator
  server/   Fastify web process: API, auth, migrations (src/, migrations/, test/)
  worker/   pg-boss job handlers (process-submission, send-email)
  client/   React app: grading view at /grade/:submission; the pen spike at /spike
```

## Development

Needs Node 24 and Docker.

```sh
npm install
npm run services     # Postgres on :54329, RustFS (S3) on :9000
npm run seed         # sample course, staff and students (prints the emails)
npm run dev          # web :3000, worker, client :5173 (proxies /api)
```

Open http://localhost:5173 and sign in with a seeded email. In development
the login code is printed in the `web` output instead of being emailed.

To make yourself a superuser on any database:

```sh
npm -w @grade/server run cli -- superuser you@example.org "Your Name"
```

```sh
npm test             # shared + server (server tests need the Postgres service)
npm run typecheck
```

End-to-end (real browsers against the dev stack; needs `npm run services`,
starts `npm run dev` if it isn't running, and uses the system Chromium when
there is one):

```sh
npm run test:e2e
```

It signs a student and a grader in through the login form, submits a PDF,
inks, writes a TeX note, returns, checks what the student sees, and checks
that a later edit reaches the student's open page live.

Server tests create and drop a throwaway database per run, and use in-memory
storage, mail and jobs; they cover the authorization rules in ARCHITECTURE.md §3.

### Testing on an iPad

1. Copy `.env.example` to `.env` and set `S3_PUBLIC_ENDPOINT` to this
   machine's LAN address (for example `http://192.168.1.20:9000`), so upload
   and download URLs work from the iPad.
2. `npm run dev`, then open `http://<LAN address>:5173/` in Safari
   (iPadOS 17.4+).
3. The pen spike is at `/spike`. Pencil draws, fingers scroll. The **latency**
   box reports, per stroke, the sample rate and input→draw and
   input→next-frame times. Those cover our code only; glass-to-glass latency
   needs a slow-motion camera. A second tab on the same PDF acts as a second
   grader.

Things to judge on the device: Pencil latency and pressure feel; palm
resting while writing; no scroll, selection or magnifier from the Pencil;
finger scrolling stays smooth with many strokes; memory on long scans.

## Production

One host running `packages/server` (`npm -w @grade/server start`) and
`packages/worker` beside managed Postgres, S3 and SES; set the variables in
`.env.example` and `CLIENT_DIST=packages/client/dist` after `npm run build`.
Hosting is still an open question (ARCHITECTURE.md §9).
