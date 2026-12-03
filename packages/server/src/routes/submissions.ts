import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ZipArchive } from 'archiver';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accessOf, authOf, isStaff, requireStaff, requireStudent } from '../access.ts';
import type { Deps } from '../app.ts';
import { many, one, tx } from '../db.ts';
import { looksLikePdf, looksLikeText, safeName } from '../files.ts';
import { badRequest, notFound, parse } from '../http.ts';
import { SUBMISSION_COLUMNS } from './assignments.ts';
import { readFile } from 'node:fs/promises';
import { etagOf, feedbackTexOf } from '../layers/texSync.ts';

const PUSH_SCRIPT = new URL('../export/push-feedback.mjs', import.meta.url);

const Kind = z.enum(['pdf', 'tex']);
const SlotBody = z.object({ kind: Kind, size: z.number().int().positive(), name: z.string().max(255) });
const ConfirmBody = z.object({ key: z.string().max(500), kind: Kind, name: z.string().max(255) });

const CONTENT_TYPE = { pdf: 'application/pdf', tex: 'text/x-tex' } as const;

/** Uploads land under a per-student prefix; confirm checks a key is under the caller's own. */
const uploadPrefix = (courseId: string, assignmentId: string, studentId: string) =>
  `courses/${courseId}/assignments/${assignmentId}/students/${studentId}/`;

export function submissionRoutes({ db, storage, jobs, config, layers }: Deps) {
  return async (app: FastifyInstance) => {
    /**
     * Step 1 of submitting: a presigned PUT for one file. Size and type are
     * part of the signature, so the browser can't upload more than it declared.
     */
    app.post('/api/assignments/:assignmentId/submissions/upload', async (req) => {
      const a = requireStudent(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const body = parse(SlotBody, req.body);
      const cap = body.kind === 'tex' ? config.maxTexBytes : config.maxUploadBytes;
      if (body.size > cap) throw badRequest(`Files can be at most ${Math.round(cap / 1024 / 1024)} MB`);
      const key = `${uploadPrefix(a.courseId, assignmentId, authOf(req).person.id)}${randomUUID()}/source.${body.kind}`;
      const url = await storage.presignPut(key, { contentType: CONTENT_TYPE[body.kind], contentLength: body.size });
      return { key, url, headers: { 'content-type': CONTENT_TYPE[body.kind] } };
    });

    /**
     * Step 2: confirm the upload. The submission is accepted here whatever
     * processing later finds; due dates only produce a late badge (§5.1).
     */
    app.post('/api/assignments/:assignmentId/submissions', async (req) => {
      const a = requireStudent(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const studentId = authOf(req).person.id;
      const body = parse(ConfirmBody, req.body);
      if (!body.key.startsWith(uploadPrefix(a.courseId, assignmentId, studentId)) || !body.key.endsWith(`/source.${body.kind}`)) {
        throw badRequest('Bad key');
      }
      const existing = await one<{ id: string }>(db, 'select id from submission where source_key = $1', [body.key]);
      if (existing) return existing; // confirm is idempotent

      const head = await storage.head(body.key);
      if (!head) throw badRequest('Upload not found');
      const cap = body.kind === 'tex' ? config.maxTexBytes : config.maxUploadBytes;
      if (head.size > cap) throw badRequest('File is too large');
      const first = await storage.readRange(body.key, 0, 8191);
      if (body.kind === 'pdf' && !looksLikePdf(first)) throw badRequest('That file is not a PDF');
      if (body.kind === 'tex' && !looksLikeText(first)) throw badRequest('That file is not TeX source');

      const row = await tx(db, async (c) => {
        await c.query('select pg_advisory_xact_lock(hashtext($1))', [`${assignmentId}:${studentId}`]);
        return one<{ id: string }>(
          c,
          `insert into submission (assignment_id, student_id, version, source_kind, source_key, original_name, byte_size)
           select $1, $2, coalesce(max(version), 0) + 1, $3, $4, $5, $6
             from submission where assignment_id = $1 and student_id = $2
           returning id`,
          [assignmentId, studentId, body.kind, body.key, body.name.trim() || `submission.${body.kind}`, head.size],
        );
      });
      await jobs.send('process-submission', { submissionId: row!.id }, { key: row!.id });
      return row;
    });

    app.get('/api/submissions/:submissionId', async (req) => {
      const { submissionId } = req.params as { submissionId: string };
      const s = await one<{ studentId: string }>(
        db,
        `select ${SUBMISSION_COLUMNS}, s.student_id as "studentId", s.assignment_id as "assignmentId"
           from submission s join assignment a on a.id = s.assignment_id where s.id = $1`,
        [submissionId],
      );
      if (!s) throw notFound();
      if (!isStaff(accessOf(req)) && s.studentId !== authOf(req).person.id) throw notFound();
      return s;
    });

    /** The log of the latest TeX compile, so a student can see why it failed (§5.3). */
    app.get('/api/submissions/:submissionId/compile-log', async (req, reply) => {
      const { submissionId } = req.params as { submissionId: string };
      const row = await one<{ student_id: string; log_key: string | null }>(
        db,
        `select s.student_id, (select c.log_key from compile_run c where c.submission_id = s.id order by c.created_at desc limit 1) as log_key
           from submission s where s.id = $1`,
        [submissionId],
      );
      if (!row) throw notFound();
      if (!isStaff(accessOf(req)) && row.student_id !== authOf(req).person.id) throw notFound();
      if (!row.log_key) throw notFound();
      reply.type('text/plain; charset=utf-8');
      return Buffer.from(await storage.getBytes(row.log_key));
    });

    /** Download one file of a submission: staff, or the student who owns it. */
    app.get('/api/submissions/:submissionId/file', async (req, reply) => {
      const { submissionId } = req.params as { submissionId: string };
      const which = (req.query as { which?: string }).which === 'source' ? 'source' : 'pdf';
      const s = await one<{
        student_id: string;
        source_key: string;
        pdf_key: string | null;
        source_kind: 'pdf' | 'tex';
        version: number;
        student_name: string;
        title: string;
      }>(
        db,
        `select s.student_id, s.source_key, s.pdf_key, s.source_kind, s.version, p.name as student_name, a.title
           from submission s join assignment a on a.id = s.assignment_id join person p on p.id = s.student_id
          where s.id = $1`,
        [submissionId],
      );
      if (!s) throw notFound();
      if (!isStaff(accessOf(req)) && s.student_id !== authOf(req).person.id) throw notFound();
      const key = which === 'pdf' ? (s.pdf_key ?? (s.source_kind === 'pdf' ? s.source_key : null)) : s.source_key;
      if (!key) throw notFound();
      const ext = which === 'pdf' ? 'pdf' : s.source_kind;
      const filename = `${safeName(`${s.title} - ${s.student_name || 'student'} - v${s.version}`)}.${ext}`;
      const contentType = ext === 'pdf' ? 'application/pdf' : 'text/plain; charset=utf-8';
      return reply.redirect(await storage.presignGet(key, { filename, contentType }));
    });

    /**
     * Bulk export (§6), streamed: each student's latest submission, read from
     * storage one file at a time, never buffered whole, with its current
     * feedback.tex beside it and a script that pushes edited files back.
     */
    app.get('/api/assignments/:assignmentId/export.zip', async (req, reply) => {
      requireStaff(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const assignment = await one<{ title: string }>(db, 'select title from assignment where id = $1', [assignmentId]);
      const rows = await many<{
        id: string;
        name: string;
        email: string;
        version: number;
        source_kind: 'pdf' | 'tex';
        source_key: string;
        pdf_key: string | null;
        layer_id: string | null;
      }>(
        db,
        `select distinct on (s.student_id) s.id, p.name, p.email, s.version, s.source_kind, s.source_key, s.pdf_key, l.id as layer_id
           from submission s join person p on p.id = s.student_id left join feedback_layer l on l.submission_id = s.id
          where s.assignment_id = $1
          order by s.student_id, s.version desc`,
        [assignmentId],
      );
      rows.sort((x, y) => (x.name || x.email).localeCompare(y.name || y.email));

      const root = safeName(assignment!.title);
      const used = new Set<string>();
      const problems = await many<{ id: string; label: string }>(
        db,
        'select id, label from problem where assignment_id = $1 order by position',
        [assignmentId],
      );
      const manifest: Record<string, { submissionId: string; version: number; etag: string }> = {};
      const files: { path: string; key: string }[] = [];
      const texts: { path: string; text: string }[] = [];
      for (const r of rows) {
        let dir = safeName(r.name || r.email.split('@')[0]!);
        if (used.has(dir.toLowerCase())) dir = safeName(`${dir} (${r.email})`);
        used.add(dir.toLowerCase());
        const tex = r.layer_id ? await layers.read(r.layer_id, (doc) => feedbackTexOf(doc, problems)) : '';
        manifest[dir] = { submissionId: r.id, version: r.version, etag: etagOf(tex) };
        texts.push({ path: `${root}/${dir}/feedback.tex`, text: tex });
        const pdf = r.pdf_key ?? (r.source_kind === 'pdf' ? r.source_key : null);
        if (pdf) files.push({ path: `${root}/${dir}/submission.pdf`, key: pdf });
        if (r.source_kind === 'tex') files.push({ path: `${root}/${dir}/submission.tex`, key: r.source_key });
      }

      const zip = new ZipArchive({ zlib: { level: 1 } }); // PDFs are already compressed
      reply.header('content-type', 'application/zip');
      reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(root)}.zip`);
      void (async () => {
        try {
          zip.append(
            JSON.stringify({ assignmentId, baseUrl: config.publicUrl, exportedAt: new Date().toISOString(), submissions: manifest }, null, 2),
            { name: `${root}/manifest.json` },
          );
          await once(zip, 'entry');
          zip.append(await readFile(PUSH_SCRIPT), { name: `${root}/push-feedback.mjs` });
          await once(zip, 'entry');
          for (const t of texts) {
            zip.append(t.text, { name: t.path });
            await once(zip, 'entry');
          }
          for (const f of files) {
            zip.append(await storage.getStream(f.key), { name: f.path });
            await once(zip, 'entry'); // one storage stream open at a time
          }
          await zip.finalize();
        } catch (err) {
          req.log.error(err);
          zip.abort();
        }
      })();
      return reply.send(zip);
    });
  };
}
