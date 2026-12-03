# Grading platform plan

A formative grading platform for Ross courses. Students submit one PDF or TeX
file per weekly problem set; course staff give feedback with ink and TeX notes.
There are no points or scores anywhere.

Screen mocks: https://claude.ai/artifact/34wsMWLufDdEVcwtkvnTZ4

## Principles

- **Purely formative.** No points. A submission is submitted, drafted, or
  returned.
- **One feedback layer per submission, shared by all course staff.** Anyone on
  staff can view, edit and return it. Every note and stroke records its author.
- **Feedback is anchored to the whole document.** Grading "by problem" and "by
  student" are two views of the same layer, so nobody chooses a mode when
  setting up an assignment.
- **Problem splitting is a navigation aid, never a crop.** A wrong split never
  hides work, and a grader can fix it with one drag.
- **Deadlines are soft.** They set the weekly cadence and never block a
  submission.

## People and courses

- Multiple courses. Membership is per course with a role: instructor, grader,
  or student. One person can hold different roles in different courses.
- Instructor and graders together are "course staff". Grading is pooled: any
  staff member can grade any submission in the course.
- Superuser is a global flag (Blaze). Sees and manages every course, with a
  "view as" option.
- Login is by emailed one-time code (SES). Only rostered emails can log in.
  Six-digit code, stored hashed, 10-minute expiry, attempt and rate limits,
  long-lived session cookie.

## Assignments

- Created on one page: title, optional problem set (a PDF, or a .tex file
  compiled to the PDF students see, with the log shown to staff if it fails),
  due date.
- Due date is pre-filled as the previous set plus seven days.
- Late is a badge. Nothing ever locks.
- When a problem-set PDF is given, Haiku extracts the problem list and the
  instructor confirms it.

## Submissions

- A student uploads one file for the whole set: a PDF or TeX source.
- Students can submit at any time and resubmit after feedback. A resubmission
  is a whole new set, and it gets a fresh feedback layer. Earlier versions and
  their feedback stay viewable.
- Staff can download any single submission, or bulk export all submissions for
  an assignment as a zip.

### TeX compilation

- Runs on AWS Lambda from a container image with full TeX Live, so all
  packages are available. Not Tectonic: it needs network access for packages
  and is XeTeX only.
- `latexmk` with pdfLaTeX by default; switch engine when the source asks.
- No network, no shell-escape, empty IAM role, time limit.
- Sits behind one job interface (source in, PDF and log out).
- A failed compile still accepts the submission, shows the student the log,
  lets them upload a PDF instead, and appears in the needs-attention list.
- To confirm before building: Lambda image size limit against the TeX Live
  image size, and payload limits for source and PDF.

### Problem splitting

- A background job sends the PDF and the assignment's problem list to Haiku.
  Grading is never blocked on it.
- Output is a map from each problem to a page and vertical range.
- Typeset PDFs: the model identifies heading lines and coordinates come from
  the PDF text layer. Handwritten scans: page plus rough vertical position.
- The per-problem view jumps to and highlights the region; the full document
  stays scrollable.

## Feedback

- **Ink:** vector strokes in page coordinates. Pen draws, finger scrolls.
  Pressure, coalesced pointer events, stroke eraser, undo, highlighter.
- **Notes:** TeX text with `$`, `$$`, `\(` and `\[` math, rendered in the
  browser with a course-wide macro preamble. No TikZ or arbitrary packages.
- **Anchors:** each note is anchored to the whole submission, to a problem, or
  to a point on a page. A single letter about the whole set is one note
  anchored to the submission.
- **Notes sit in a side panel** with only a small pin on the page, so nothing
  covers the student's work.
- **Reviewed marks:** each problem on each submission has a "reviewed by"
  mark, set as the grader moves past it or for all problems on return. This
  distinguishes "read, no comments" from "not yet looked at".
- **Comment bank:** every note written on problem k is offered for reuse on
  problem k, with fuzzy search. Reuse copies the text.
- **Return:** explicit per submission, plus "return all" for an assignment.
  Students see nothing until return. Edits after return show live.
- **Collisions:** live presence shows who is in a submission. Whoever starts
  writing becomes its grader in the queue; anyone can take over.
- **Stuck flag:** a grader can flag a submission as stuck with a reason.

### External editors

- Per submission: `GET` and `PUT` `feedback.tex`, authenticated with a
  personal token.
- The file is the unpinned notes as text. A file with no markers is one
  general note; `%% problem 3` lines route text to problems.
- `PUT` is rejected if the feedback changed since the `GET`. Ink and pinned
  notes are never touched.
- An upload stays a draft unless it explicitly asks to return.
- The bulk export zip includes a `feedback.tex` stub beside each PDF, with a
  small script to push a directory back.

## Student view

- A row of problem squares with three states: has feedback, reviewed with no
  comments, not reviewed or not submitted.
- Feedback listed with general comments first, then problems in order.
- Their pages with ink and pins.
- Email when feedback is returned.

## Chat

- One thread per student per assignment, visible to all course staff.
- The thread is a timeline: submissions, returns and messages interleaved.
- Messages use the same TeX math as notes.
- No private one-to-one channel.

## Progress and blocked grading

- **Instructor view per assignment:** a grid of students by problems (one
  square each), counts of submitted, returned, drafted and not started, age of
  the oldest waiting submission, and per-grader returned and drafted counts.
- **Needs attention**, per course for instructors and across all courses for
  the superuser:
  - processing failed (TeX did not compile, unreadable PDF)
  - not started some days after the due date
  - draft untouched for some days
  - student message with no staff reply
  - resubmission after return
  - grader's stuck flag

## Visual design

- Swiss and typographic: white background, black text, hairline rules, square
  corners, no shadows.
- The square is the unit: one square is one problem of one student.
- One accent colour, purple, meaning "staff wrote here": default ink, pins,
  feedback squares, unread states. Graders do not get personal colours; the
  pen also offers black and orange for legibility.
- Inter for interface text; rendered math is the only serif.
- PDF pages sit on a light grey desk so they have edges.
- Large problem numerals as navigation, tabular figures in dashboards, 44px
  touch targets, pen toolbar usable from either side.

## Stack

| Piece | Choice |
|---|---|
| Server | Node 24, TypeScript, Fastify, plus a worker process |
| Database and jobs | Postgres, pg-boss for the job queue |
| Files | S3 with presigned upload and download; streamed zip for bulk export |
| Email and login | SES, emailed one-time codes |
| Realtime | Yjs, one document per feedback layer, over WebSocket, persisted to Postgres |
| Client | React, Vite, pdf.js, KaTeX, CodeMirror |
| Pen | Pointer Events, own stroke geometry (disc-and-tangent outline), canvas overlay per page |
| TeX | AWS Lambda container image with full TeX Live |
| Splitting | Claude Haiku |

## Build order

1. Pen and PDF spike, tested on a real iPad. Latency here decides whether
   people use the platform.
2. Login, courses and roster, assignments, submit, download and bulk export.
3. Notes with TeX, realtime editing, reviewed marks, return, student view.
4. TeX compilation on Lambda.
5. Problem splitting and the per-problem view.
6. Progress grid and needs-attention list.
7. Comment bank, chat, external-editor endpoints.

## Decided

- Only instructors create problem sets and edit the roster; graders grade.
- Uploads are capped at 50 MB.
- Late is measured against the current due date; moving a due date relabels
  earlier submissions. Late work hardly matters in a formative program.
- Needs-attention thresholds: 3 days for "not started" and "draft untouched".
- Chat messages send email, as an option each person can turn off, at most
  one email a day (later messages are gathered into the next day's email).
- All email comes from no-reply@rossprogram.org and says to write to
  ross@rossprogram.org for help.
- A model may split submissions (find where each problem starts) and list
  the problems in a problem-set handout. It never grades or writes feedback.
  The privacy policy says so. On by default for new courses; the superuser
  can switch it off per course.
- The privacy policy and terms of use live in `packages/client/src/legal/`
  and are served at `/privacy` and `/terms`. Operator: Ross Mathematics
  Foundation, 1644 Andover Rd., Columbus, OH 43212; contact
  ross@rossprogram.org; Ohio law; liability capped at $10; access ends at
  roster removal or 12 months after the program, whichever comes first.
- Course data is kept for two years after the program year, then deleted
  (privacy policy). A deletion job must exist before the first course
  reaches that age.

## Open questions

