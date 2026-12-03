# Grading platform architecture

This document expands [PLAN.md](PLAN.md) into a buildable design: processes,
data model, protocols, and the decisions PLAN.md leaves implicit. PLAN.md
remains the source for product behaviour; where this document goes beyond it,
the choice is marked **(new)** so it can be challenged.

## 1. System overview

```
 Browser (React, pdf.js, KaTeX, CodeMirror, canvas ink)
    │  HTTPS JSON        │  WebSocket (Yjs sync + awareness)     │ presigned PUT/GET
    ▼                    ▼                                       ▼
 ┌──────────────────────────────────┐                       ┌────────┐
 │ web process (Fastify)            │──── presign ─────────▶│   S3   │
 │  REST API, auth, Yjs host,       │                       └────────┘
 │  feedback.tex endpoints, zip     │                            ▲
 └──────────────┬───────────────────┘                            │
                │ SQL + pg-boss                                  │
                ▼                                                │
 ┌──────────────────────────────────┐                            │
 │ Postgres                         │                            │
 │  relational data, Yjs updates,   │                            │
 │  job queue                       │                            │
 └──────────────┬───────────────────┘                            │
                │ pg-boss                                        │
                ▼                                                │
 ┌──────────────────────────────────┐   invoke   ┌─────────────┐ │
 │ worker process                   │───────────▶│ TeX Lambda  │ │
 │  compile, validate, split,       │            │ (no network)│ │
 │  extract problems, email,        │──────────────────────────────┘
 │  projection, attention sweeps    │───▶ Claude API (Haiku)
 └──────────────────────────────────┘───▶ SES
```

Two long-running Node processes share one codebase and one Postgres:

- **web** serves the API and the client bundle, and hosts the live Yjs
  documents. It never does slow work inline.
- **worker** consumes pg-boss queues. Everything that can fail slowly or
  depend on an outside service (Lambda, Claude API, SES) happens here.

**(new)** The design assumes a single web process. Live Yjs documents are held
in its memory, so running two web processes would need a shared pub/sub layer.
A summer program's load does not justify that; the constraint is recorded here
so nobody adds a second instance casually.

### Repository layout **(new)**

```
packages/
  shared/    types, zod schemas, feedback.tex parser/serializer, Yjs doc schema
  server/    Fastify app, routes, auth, Yjs host, db access, migrations
  worker/    job handlers
  client/    React app
  tex-lambda/  Dockerfile and handler for the TeX Live image
scripts/     push-feedback script shipped inside export zips
```

`shared` exists because three things must agree byte-for-byte on both sides:
the Yjs document schema, the `feedback.tex` format, and API payload shapes.

## 2. Data model

Postgres is the system of record. All ids are UUIDs; all timestamps are
`timestamptz`. Tables are listed with only the columns that carry design
weight.

### People and access

| Table | Key columns | Notes |
|---|---|---|
| `person` | `email` (unique, lowercased), `name`, `is_superuser` | Created by rostering, never by self-signup. |
| `course` | `title`, `macro_preamble`, `ai_enabled`, attention thresholds | Preamble is the course-wide KaTeX macro set. |
| `membership` | `course_id`, `person_id`, `role` (`instructor`/`grader`/`student`) | Unique on (course, person): one role per course. |
| `login_code` | `email`, `code_hash`, `expires_at`, `attempts`, `consumed_at` | Six digits, 10-minute expiry. |
| `session` | `token_hash`, `person_id`, `view_as_person_id`, `last_seen_at` | Long-lived. |
| `api_token` | `token_hash`, `person_id`, `label`, `last_used_at` | Personal tokens for external editors. |

### Coursework

| Table | Key columns | Notes |
|---|---|---|
| `assignment` | `course_id`, `title`, `due_at`, `problem_set_key`, `problems_confirmed_at` | `problem_set_key` is the S3 key of the optional PDF. |
| `problem` | `assignment_id`, `position`, `label` | Stable id; `position` orders, `label` displays ("3", "3b"). |
| `submission` | `assignment_id`, `student_id`, `version`, `source_kind` (`pdf`/`tex`), `source_key`, `pdf_key`, `page_count`, `processing_state`, `submitted_at` | One row per upload. Unique on (assignment, student, version). |
| `compile_run` | `submission_id`, `state`, `log_key`, `engine`, `duration_ms` | Only for TeX sources. |
| `problem_region` | `submission_id`, `problem_id`, `page`, `y`, `source` (`model`/`staff`) | The split. A staff row is never overwritten by the model. **(new)** Only the start is stored; a region runs to the next problem's start. |

`processing_state` is `pending`, `ready`, or `failed`. It describes the file,
not the grading, and feeds the needs-attention list.

### Feedback

| Table | Key columns | Notes |
|---|---|---|
| `feedback_layer` | `submission_id` (unique), `returned_at`, `returned_by`, `claimed_by`, `claimed_at`, `stuck_reason`, `stuck_by`, `last_edit_at` | One per submission, created lazily on first staff open. |
| `ydoc_update` | `layer_id`, `seq`, `update` (bytea) | Append-only Yjs updates. |
| `ydoc_snapshot` | `layer_id`, `state` (bytea), `through_seq` | Periodic compaction of the updates. |
| `note` | `layer_id`, `note_id`, `author_id`, `anchor_kind`, `problem_id`, `page`, `x`, `y`, `body`, `updated_at` | **Projection** of the Yjs doc, see §4.3. |
| `problem_review` | `layer_id`, `problem_id`, `reviewed_by`, `reviewed_at` | Projection as well. |

### Chat and timeline

| Table | Key columns | Notes |
|---|---|---|
| `thread` | `assignment_id`, `student_id` (unique together) | One per student per assignment. |
| `message` | `thread_id`, `author_id`, `body`, `created_at` | TeX-with-math text. |
| `thread_read` | `thread_id`, `person_id`, `read_through` | Unread state. |

**(new)** A student can write before submitting, so a thread does not
depend on a submission; staff name the student, and a student always gets
their own thread whatever they ask for. Reading a thread records
`thread_read` for the reader. There are no message emails yet.

The thread timeline is a query, not a table: a union of `message`,
`submission.submitted_at`, and `feedback_layer.returned_at` ordered by time.
Because returns can happen more than once per layer only through new
submissions, these three sources are sufficient.

### Derived status

The three states in PLAN.md are computed, never stored:

- **returned**: `feedback_layer.returned_at` is set.
- **drafted**: a layer exists with `last_edit_at` set and no `returned_at`.
- **submitted**: neither.

Status always refers to the student's latest submission for that assignment.
Earlier versions remain reachable with their own layers.

## 3. Authentication and authorization

### Login

1. `POST /auth/request {email}`. If the email is on any roster or belongs to a
   superuser, generate a six-digit code, store its hash, and send an SES
   email. The response is identical whether or not the email is rostered.
   **(new)** The code email is sent inline by the web process rather than
   queued, so the plaintext code never sits in the job table. Code hashes are
   HMAC-SHA256 with a server secret, so a database leak alone doesn't expose
   live codes.
2. `POST /auth/verify {email, code}`. On success, mark the code consumed,
   create a session, and set the cookie.

Limits: five verify attempts per code; a new code invalidates the old one; at
most three codes per email per 15 minutes and a per-IP cap on requests.
Because a six-digit code is guessable, the attempt limit is the real
protection, and it is enforced in the same transaction as the comparison.

The session cookie holds a 256-bit random token; only its SHA-256 is stored.
Cookie flags are `HttpOnly`, `Secure`, `SameSite=Lax`. Mutating routes also
check the `Origin` header.

### Authorization

Every request resolves to (person, course, role) before the handler runs. A
single Fastify hook loads the membership for the course named in the route and
rejects if absent. Handlers then call one of a small set of checks:

| Check | Passes for |
|---|---|
| `staff(course)` | instructor or grader in that course, or superuser |
| `instructor(course)` | instructor in that course, or superuser |
| `ownSubmission(sub)` | the student who owns it |
| `canReadFeedback(sub)` | staff, or the owning student once returned |

Students never receive a layer's contents, over REST or WebSocket, before
`returned_at` is set. This rule lives in one function used by both transports.

**(new)** "View as" sets `session.view_as_person_id`. While set, the session
has the target's read access and no write access at all. This keeps authorship
records honest: no stroke or note is ever attributed to someone who did not
write it.

Personal API tokens authenticate only the `feedback.tex` and export routes and
carry the same per-course checks as the person who owns them.

## 4. Feedback layer

This is the core of the system. One Yjs document holds everything a grader
draws or writes on a submission.

### 4.1 Document schema

```
Y.Doc (one per feedback_layer)
├─ strokes : Y.Map<strokeId, Stroke>        // immutable JSON values
├─ notes   : Y.Map<noteId, Y.Map>           // { author, anchor, body: Y.Text, createdAt }
└─ reviews : Y.Map<problemId, {by, at}>
```

```ts
type Stroke = {
  page: number;
  tool: 'pen' | 'highlighter';
  color: 'purple' | 'black' | 'orange';
  width: number;
  points: number[];        // flat [x, y, pressure, ...]
  author: string;          // person id
  at: number;
};

type Anchor =
  | { kind: 'submission' }
  | { kind: 'problem'; problemId: string }
  | { kind: 'point'; page: number; x: number; y: number; problemId?: string };
```

**(new)** A point anchor records the problem the grader was on when pinning,
so the student sees a pinned note under that problem and its square turns
purple. Before problem splitting exists (step 5) this is the only way to tie a
pin to a problem.

Design points:

- **A stroke is written once, on pen-up, as a plain value.** It is not a
  shared type, so it costs one small update and cannot be half-merged. Erasing
  deletes the key. Undo uses a `Y.UndoManager` scoped to the local client's
  origin, so a grader never undoes a colleague's stroke.
- **Note bodies are `Y.Text`** so two staff can edit the same note and
  CodeMirror binds to it directly.
- **Coordinates are PDF points with a top-left origin, after applying the
  page's rotation.** Ink and pins therefore survive any zoom or device, and
  the split regions in `problem_region` use the same space.
- **Pinned means `kind: 'point'`.** The other two anchors are "unpinned" and
  are exactly what `feedback.tex` exposes (§6).

Draft/returned state, the grader claim and the stuck flag are relational
columns, not Yjs fields. They need transactions, they drive queries across
many submissions, and students must not be able to influence them.

### 4.2 Sync and persistence

- The client opens `wss://…/api/submissions/:id/layer` (the layer is found
  or created from the submission). The server authenticates the cookie,
  runs `canReadFeedback`, and marks the connection read-write (staff) or
  read-only (student). Updates arriving on a read-only connection are dropped
  and the socket is closed.
- The server validates each incoming update against the schema above before
  applying it: `author` must equal the connection's person, stroke point
  arrays have a length cap, and note bodies have a size cap. Yjs itself trusts
  clients, so this check is what makes authorship meaningful. **(new)** The
  check applies the update to a throwaway copy of the document and inspects
  every type the transaction changed: strokes may only be added (in the
  writer's name) or deleted; a note is created in the writer's name, after
  which only its anchor and text may change; review marks name a known problem
  and the writer; any other change, or an update depending on state the server
  lacks, closes the socket with code 4400. Copying costs O(document) per
  update, which is fine at this scale; a structural decoder can replace it if
  documents grow large.
- **(new)** Access is checked when a socket connects, so the server closes
  open sockets (code 4403) when access changes underneath them: on sign-out
  and on starting or stopping "view as" (that session's sockets), and when
  someone's role in a course changes or they leave its roster (their sockets
  in that course). Clients reconnect, if they still may, with the new access.
- **(new)** Messages that arrive while the server is still checking access and
  loading the document are buffered, since clients send sync step 1 the
  moment the socket opens. The upgrade itself is subject to the same Origin
  check as mutations.
- Each accepted update is appended to `ydoc_update`. A document is loaded from
  the latest snapshot plus later updates, and compacted into a new snapshot
  when the last connection closes or after a few hundred updates. There is one
  snapshot row per layer.
- "Edits after return show live" falls out of this: a student viewing a
  returned layer is simply a read-only peer.

### 4.3 Projection

Queries such as the progress grid, the student's problem squares and the
comment bank must not load Yjs documents. After a layer has been quiet for a
few seconds, and always when it is returned or unloaded, the `note` and
`problem_review` rows for that layer are rewritten from the document.
**(new)** The web process does this itself rather than queueing a job: it
already holds the document in memory, and the rewrite is a few statements.
`last_edit_at` is stamped on accepted writes (at most every few seconds).

The Yjs document is authoritative; the projection is disposable and can be
rebuilt for every layer by one script.

### 4.4 Presence, claims and return

- **Presence** is Yjs awareness on the same socket: name and current page. It
  is ephemeral and never stored.
- **Claim:** the first accepted write to a layer with no `claimed_by` sets it
  to the writer. "Take over" is an explicit REST call that reassigns it. The
  claim is only a label in the queue; it never restricts editing.
- **Reviewed marks:** the client sets `reviews[problemId]` when the grader
  navigates past a problem. Returning sets it, server-side, for every problem
  not yet marked. **(new)** In the grading view the mark is set by "Mark
  reviewed →", which also moves to the next problem; jumping to a problem by
  its square does not mark the one left, so browsing never marks work as read.
  A mark can be removed.
- **Return** is `POST /submissions/:id/return`: one transaction that sets
  `returned_at`, fills reviews, forces a projection, and queues the email.
  "Return all" runs the same operation for every drafted layer of an
  assignment and sends each student one email.
- Later edits to a returned layer do not send email.

### 4.5 Ink performance

The pen path is the product's main risk (build step 1), so it is kept
independent of everything above:

- One canvas per visible page, layered over the pdf.js canvas. Pages are
  virtualised; only those near the viewport hold canvases.
- `pointerdown` with `pointerType === 'pen'` draws; touch scrolls
  (`touch-action` set so the browser handles finger panning natively).
- The in-progress stroke is drawn straight from `getCoalescedEvents()` to a
  scratch canvas on each event, with predicted events used for the leading
  segment only. Nothing touches React state or Yjs until pen-up.
- The live stroke and the committed stroke share one geometry
  (`client/src/ink/geometry.ts`), so nothing changes shape at pen-up: a disc
  per sample with the tangent hull between neighbours, after a causal
  smoothing filter applied at render time to the stored raw samples. The live
  path draws one disc and hull per sample; the short tail from the smoothed
  curve to the raw pen position, and the predicted samples, are redrawn every
  event. On pen-up the stroke is written to `strokes` and painted on the page
  canvas as one nonzero-filled path. **(new)** This replaces perfect-freehand,
  whose final outline differed visibly from any incremental live drawing.
- Remote strokes arrive through a Yjs observer and are painted incrementally;
  a full redraw happens only on erase, undo or zoom.

## 5. Submission pipeline

### 5.1 Upload

1. Client requests an upload slot with the file's kind and size; the server
   returns a presigned S3 PUT whose signature covers `Content-Type` and
   `Content-Length`, under
   `courses/{course}/assignments/{a}/students/{s}/{upload-id}/source.{pdf|tex}`.
   **(new)** PUT rather than POST: the signed length is the size cap (a
   different-sized body is refused by S3), and PUT works the same on AWS and
   on the S3-compatible server used in development.
2. Client uploads directly to S3, then calls `POST …/submissions` to confirm.
3. The server checks the key is under the caller's own prefix, the object
   exists and is under the cap, and its first bytes are PDF magic (or, for
   TeX, contain no NUL bytes). It then inserts the `submission` row with
   `processing_state = 'pending'` and queues `process-submission`. The version
   number is assigned here, under a per-student advisory lock, so abandoned
   uploads never leave gaps; confirming the same key twice returns the same
   submission.

The submission is accepted at step 3 regardless of what processing later
finds. Due dates are compared only to compute a late badge.

### 5.2 Processing jobs

| Job | Trigger | Does | On failure |
|---|---|---|---|
| `process-submission` | upload confirmed | TeX: invoke compile. PDF: open with pdf.js, count pages, record sizes. | `processing_state = 'failed'`; shows in needs-attention; student sees the log and can upload a PDF. |
| `split-problems` | submission ready | Writes `problem_region` rows. | Logged only. Grading works unsplit. |
| `extract-problems` | problem-set PDF uploaded | Proposes a `problem` list for the instructor to confirm. | Instructor types the list by hand. |
| `project-layer` | layer quiet or returned | §4.3 | Retried. |
| `send-email` | login, return | SES send. | Retried with backoff. |
| `attention-sweep` | every 15 minutes | Nothing stored; see §8. | — |

Jobs are idempotent and keyed by the row they act on, so pg-boss retries are
safe.

### 5.3 TeX compilation

Interface, the only thing the rest of the system knows:

```ts
compile(source: Uint8Array, opts: { engine?: Engine }):
  Promise<{ ok: boolean; pdf?: Uint8Array; log: string; engine: Engine }>
```

Lambda implementation:

- Container image built from a full TeX Live install, with format files
  pre-generated at build time. The filesystem is read-only apart from `/tmp`,
  so `TEXMFVAR`, `TEXMFCACHE` and the working directory all point there.
- `latexmk` runs with `-no-shell-escape`, `openin_any`/`openout_any` set to
  paranoid, and a wall-clock limit below the function timeout.
- Engine is pdfLaTeX unless the source has a `% !TEX program =` line or loads
  `fontspec`/`unicode-math`, in which case XeLaTeX or LuaLaTeX is used.
- **Isolation.** The execution role has no permissions at all, not even to
  write logs. Source arrives in the invocation payload and the PDF and log
  return in the response, so the function needs no network path. **(new)**
  It is *not* in a VPC: on the deployed function, TeX could read Lambda's
  runtime environment through `/proc`, which holds the role's temporary
  credentials, and a VPC function's role must be allowed to manage network
  interfaces. With no permissions, those credentials are worthless. Network
  is closed inside TeX instead: without shell escape no engine can open a
  socket or run a command (pdfTeX and XeTeX have no network primitives;
  LuaTeX has no socket library and reports "All command execution
  disabled"), all tested on the image. The host's role may invoke this one
  function and nothing else about it.
- The worker, not the Lambda, reads the source from S3 and writes the PDF and
  log back.
- **(new) TeX can read any file its process can.** Tested in the image:
  `openin_any=p` does not stop `\input{/etc/passwd}` in TeX Live 2026, and
  LuaTeX's Lua can read files too. So the design does not rely on it.
  TeX runs with only the variables it needs: none of Lambda's credentials
  or runtime endpoints are in its environment (an image test checks this
  with a canary). What remains: Lambda's own runtime process holds the
  function role's temporary credentials in its environment, which a
  determined author could read through `/proc` and see in their PDF.
  Verified on the deployed function, and closed by giving the role no
  permissions (see Isolation above).
- Image tests (`packages/tex-lambda/image.test.mjs`, run against the image
  under Docker) cover compiling, XeLaTeX, the failure log, refused shell
  escape, the time limit, and the clean environment.

The two items PLAN.md asks to confirm, and how the design depends on them:

- **Image size.** Lambda's container image limit is 10 GB and a full TeX Live
  install is several GB, so it should fit, but large images cold-start slowly.
  Measure cold-start on the real image; if it is poor, the fallback is a
  trimmed scheme, and nothing outside `tex-lambda/` changes.
- **Payload size.** Synchronous invocation limits request and response to
  about 6 MB each, before base64 overhead. A single `.tex` file is far below
  this. A compiled PDF over roughly 4 MB would not fit; in that case the
  worker passes a presigned PUT URL and the VPC gains an S3 gateway endpoint.
  Build the inline path first and reject oversize output with a clear log
  message.

Both figures should be re-checked against current AWS documentation before
step 4 begins.

### 5.4 Problem splitting

Input: the submission PDF and the confirmed `problem` list. Output:
`problem_region` rows.

- **Typeset PDFs** (text layer present): the worker extracts lines with their
  bounding boxes using pdf.js, sends the model a numbered list of lines plus
  the problem labels, and asks for the line number where each problem starts.
  Coordinates come from the bounding boxes, never from the model. Each
  region runs from its start to the next problem's start.
- **Handwritten scans** (no usable text layer): the worker sends the PDF
  itself and asks for a page and a vertical fraction per problem.
- The model is called with a forced tool call whose schema is the output
  shape, and the result is validated: pages in range, problems known,
  starts in non-decreasing order. Anything invalid is discarded for that
  problem only. **(new)** Implemented with structured outputs
  (`output_config.format` from a Zod schema via `messages.parse`) rather than
  a forced tool, at effort `low`. A refusal means "no proposal". PDFs over
  about 22 MB (requests are capped at 32 MB before base64) and scans over 100
  pages skip the model. Rate limits and API outages are retried by pg-boss;
  any other failure is logged. The worker runs without credentials and logs
  that AI features are off.
- **(new)** `extract-problems` stores its answer as
  `assignment.proposed_problems`; the instructor sees "Use these" or
  "Dismiss" on the problem set page, and nothing changes until they choose.
  `split-problems` is queued when a PDF becomes ready. Both jobs re-check
  `course.ai_enabled` when they run, so switching it off stops them.
- A grader's drag writes a row with `source = 'staff'`. Re-running the job
  never replaces staff rows.

Regions are used only to scroll and highlight. The viewer always loads the
whole document, so a wrong region costs one scroll.

**(new)** In the grading view each start is a tab in the page margin that a
grader drags to move (pen, mouse or finger), or places with one tap ("Mark
where problem 3 starts"); the current problem's extent is a purple bar down
the margin. "By problem" keeps the problem fixed while previous/next move
between students, and "Mark reviewed →" then advances to the next student.
The mode and problem live in the URL (`?by=problem&problem=…`).

The model id is configuration (`SPLIT_MODEL`, currently `claude-haiku-5-5`).

**Policy gate (new).** PLAN.md leaves open whether student work may be sent to
the model API. `course.ai_enabled` defaults to false. With it off,
`split-problems` and `extract-problems` are not queued, instructors enter
problem lists by hand, and the per-problem view falls back to "whole
document, navigate yourself" until a grader drags regions. The product is
fully usable in that mode, so the policy question does not block the build.

## 6. External editors

```
GET  /api/submissions/:id/feedback.tex       → 200, ETag
PUT  /api/submissions/:id/feedback.tex       If-Match required; ?return=true optional
```

### File format

```tex
Overall this is careful work.          % text before any marker: general note

%% problem 3
The induction step assumes $n \ge 2$.

%% problem 5
See the hint for 4.
```

- Text before the first marker is a note anchored to the submission.
- `%% problem <label>` starts a note anchored to that problem. A repeated
  marker starts a second note on the same problem **(new)**.
- `%% general` starts a further submission-anchored note **(new)**.
- An unknown label rejects the whole `PUT` with 422 and names the line.

The parser and serializer live in `shared` and round-trip exactly.
**(new)** A note line that would read as a marker is written with one more
`%` and read back with one less, so any text round-trips (property-tested).
Empty notes are left out of the file and never touched by a `PUT`.

### Semantics

- `GET` serializes the unpinned notes. The ETag is a hash of that text, so
  ink or a new pin by someone else does not cause a conflict; only a change
  that would alter the file does **(new)**.
- `PUT` without a matching `If-Match` returns 412.
- A successful `PUT` is applied to the live Yjs document on the server as one
  transaction, so connected browsers see it immediately. Notes are matched to
  existing ones by anchor and order; unchanged text keeps its original author,
  and changed or new text is attributed to the token's owner.
- Strokes and point-anchored notes are never read or written by this path.
- The layer stays a draft unless `?return=true` is given, which then runs the
  normal return operation.
- **(new)** A replaced note is deleted and written anew in the token owner's
  name (note authorship is immutable, §4.2). The ETag check and the edit run
  in one synchronous transaction on the live document, so no browser edit can
  fall between them. Personal tokens are created and revoked on the Account
  page and shown once; requests with a bearer token skip the Origin check,
  since browsers never attach one by themselves.

### Bulk export

`GET /api/assignments/:id/export.zip` streams a zip built on the fly from S3
objects, without buffering whole files:

```
<assignment>/
  push-feedback.mjs        # Node script; reads GRADE_TOKEN from the environment
  manifest.json            # directory → submission id, ETag at export time
  <Family, Given>/
    submission.pdf
    submission.tex         # when the source was TeX
    feedback.tex           # current unpinned notes, or empty
```

`push-feedback` walks the directories, `PUT`s each changed `feedback.tex` with
the ETag from the manifest, and reports conflicts per student rather than
stopping.

## 7. Client

A single-page React app with four surfaces:

| Surface | Audience | Backed by |
|---|---|---|
| Grading view | staff | Yjs layer, pdf.js, ink canvas, note panel |
| Queue and progress grid | staff | REST over projections |
| Student view | students | REST for squares and list; read-only Yjs for pages |
| Course admin | instructors | REST |

- **By problem and by student are one component.** The grading view takes a
  list of (submission, optional problem) pairs and a cursor. "By student" is
  one submission and all its problems; "by problem" is one problem across all
  submissions. Moving the cursor scrolls to the region and sets the reviewed
  mark for the problem just left.
- **Notes panel.** Notes are listed beside the document in anchor order;
  point-anchored notes show only a small numbered pin on the page.
- **Math.** KaTeX renders `$`, `$$`, `\(`, `\[` segments with the course
  preamble as its macro table. The same renderer serves notes, chat and the
  comment bank. Rendering is client-side only; text is stored as written.
  KaTeX runs with `trust: false`, and non-math text is escaped, since staff
  text is shown to students.
- **Comment bank.** Opening a note on problem *k* fetches the distinct
  `note.body` values for that problem across the assignment from the
  projection, and fuzzy-matches them in the browser as the grader types.
  Choosing one inserts a copy. **(new)** Bodies are grouped after trimming, ranked by
  use count, and shown with that count ("Used 6 times"); a text already on
  this problem for this student is not offered again. Choosing one creates a
  new note with the copied text, ready to edit.
- **Design system.** The rules in PLAN.md's visual design section become a
  small set of CSS custom properties and a `Square` component used by the
  student row, the progress grid and the queue.

## 8. Progress and needs attention

Both are read-only queries over relational tables and projections.

**Progress grid:** for an assignment, one row per student and one cell per
problem. A cell's state comes from `note` and `problem_review` for the latest
submission's layer: has feedback, reviewed with no comments, or neither.
Header counts and per-grader counts come from `feedback_layer`.

**Needs attention** is a union of six queries, each returning (course,
assignment, student, reason, since):

| Reason | Condition |
|---|---|
| Processing failed | `submission.processing_state = 'failed'` on a latest version |
| Not started | no layer edit, and `now − due_at` exceeds the course threshold |
| Draft untouched | unreturned layer with `last_edit_at` older than the threshold |
| Unanswered message | latest message in a thread is from the student |
| Resubmitted after return | latest version has no return and an earlier version does |
| Stuck | `feedback_layer.stuck_reason` is set |

Nothing is materialised, so an item disappears the moment its cause does.
**(new)** The six reasons are judged in one place (`reasonsFor` in
`routes/progress.ts`) from each student's latest submission, and the same
function feeds the per-assignment grid, the course list and the superuser's
list. "Unanswered message" arrives with chat (step 7). Instructors set the
thresholds on the course settings page; only the superuser can switch on
`ai_enabled`, since it decides the open policy question.
Instructors see their courses; the superuser sees the union. Thresholds are
per-course columns with defaults, which settles the mechanism while leaving
the values open.

## 9. Storage and operations

- **S3.** One private bucket. Keys are never sent to clients; downloads use
  presigned GETs with a lifetime of a few minutes, issued after an
  authorization check. Objects are immutable: a resubmission writes new keys.
- **Email.** SES from no-reply@rossprogram.org (the domain is verified with
  DKIM, so any address at it can send); every email ends by pointing to
  ross@rossprogram.org. Templates: login code, feedback returned, and
  **(new)** the message digest: on by default per person
  (`person.notify_messages`), at most one a day (`person.message_email_at`),
  naming course, set and count but never message text. A student's message
  notifies the course's staff; a staff message notifies the student. Later
  messages in the day wait for a `message-digest` job scheduled for when the
  day is up, which sends only what is still unread.
- **Configuration** is environment variables: database URL, bucket, SES
  identity, Lambda function name, Claude API key, model id. Every variable has
  a development default (`packages/server/src/config.ts`, `.env.example`).
- **Development** runs Postgres and RustFS (an S3-compatible server) from
  `docker-compose.yml` **(new)**; MinIO's images are no longer published. The
  web process creates the dev bucket on start. Mail is printed to the console.
- **Backups.** Postgres holds all feedback (including ink, inside
  `ydoc_update`/`ydoc_snapshot`), so database backups plus S3 versioning
  cover everything.
- **Hosting (new, to be confirmed).** One small host or container running
  web and worker beside managed Postgres, behind TLS at
  `grade.rossprogram.org`. PLAN.md does not specify this.

## 10. Testing

- **Shared package:** round-trip property tests for `feedback.tex`; schema
  validation tests for Yjs updates, including forged authorship.
- **Server:** route tests against a real Postgres for every authorization
  check in §3, with particular attention to the pre-return student rule on
  both REST and WebSocket.
- **Worker:** split validation with recorded model outputs; compile handler
  against a local run of the Lambda image.
- **Client:** the ink path is tested by hand on a real iPad, as PLAN.md
  requires; latency is measured, not judged by eye.

## 11. Build order mapped to components

| Step | Delivers |
|---|---|
| 1. Pen and PDF spike | §4.5 only, with strokes in local memory. No server. |
| 2. Core | §2 people and coursework tables, §3, §5.1, PDF branch of `process-submission`, export zip without `feedback.tex`. |
| 3. Feedback | §4 in full, student view, return email. |
| 4. TeX | `tex-lambda/`, TeX branch of `process-submission`. |
| 5. Splitting | `extract-problems`, `split-problems`, region drag, per-problem cursor. |
| 6. Progress | §8. |
| 7. Extras | Comment bank, chat tables and timeline, §6. |

The Yjs document schema in §4.1 should be fixed during step 1, since the spike
produces strokes in that shape and everything later depends on it.

## 12. Open questions

Settled: a model may split submissions and list problems (`ai_enabled`
defaults to on; the superuser can switch it off per course). Only instructors create problem sets and edit the roster (routes use
`instructor(course)`); uploads are capped at 50 MB (`MAX_UPLOAD_MB`).

Carried from PLAN.md:


Raised by this document:

- Lambda image cold-start time and the inline payload ceiling (§5.3).
- Whether "view as" should be read-only (§3).
- Whether the `feedback.tex` ETag should cover only the file's text, as
  designed, or any change to the layer (§6).
- Hosting (§9).
