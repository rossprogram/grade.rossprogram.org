import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { many, one } from '@grade/server/db.ts';
import { login, seed, setup, type Ctx } from '../../server/test/helpers.ts';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import type { ProblemModel } from '../src/ai/model.ts';
import { extractLines, looksScanned } from '../src/ai/pdfLines.ts';
import { extractProblems } from '../src/extractProblems.ts';
import { orderedStarts, splitProblems } from '../src/splitProblems.ts';

// Model answers are recorded (ARCHITECTURE.md §10): the fake returns what a
// model returned, so the tests cover everything around the call.

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let n = 0;
let problems: { id: string; label: string }[];

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  for (const [i, label] of ['1', '2', '3', '4'].entries()) {
    await ctx.db.query('insert into problem (assignment_id, position, label) values ($1, $2, $3)', [ids.assignmentId, i + 1, label]);
  }
  problems = await many(ctx.db, 'select id, label from problem where assignment_id = $1 order by position', [ids.assignmentId]);
});
afterAll(() => ctx.close());

/** A blank PDF: pages with no text layer, like a scan. */
function blankPdf(pages: number): Uint8Array {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', ''];
  const kids: number[] = [];
  for (let i = 0; i < pages; i++) {
    objs.push('<< /Length 0 >>\nstream\n\nendstream');
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${objs.length} 0 R >>`);
    kids.push(objs.length);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${pages} >>`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((b, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${b}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

async function submission(bytes: Uint8Array, pageCount: number) {
  const key = `split/${++n}/source.pdf`;
  await ctx.storage.put(key, bytes);
  return (await one<{ id: string }>(
    ctx.db,
    `insert into submission (assignment_id, student_id, version, source_kind, source_key, pdf_key, byte_size, page_count, processing_state)
     values ($1, $2, $3, 'pdf', $4, $4, $5, $6, 'ready') returning id`,
    [ids.assignmentId, ids.ada, 100 + n, key, bytes.length, pageCount],
  ))!.id;
}

const regions = (sub: string) =>
  many<{ label: string; page: number; y: number; source: string }>(
    ctx.db,
    `select p.label, r.page, r.y, r.source from problem_region r join problem p on p.id = r.problem_id
      where r.submission_id = $1 order by p.position`,
    [sub],
  );

const setAi = (on: boolean) => ctx.db.query('update course set ai_enabled = $2 where id = $1', [ids.courseId, on]);

/** What a model answered for the sample PDF: the "Problem k." heading lines (1-based). */
function recordedLineModel(answer: (lines: string[]) => Record<string, number | null>): ProblemModel & { calls: number } {
  return {
    calls: 0,
    async extractProblems() {
      return [];
    },
    async startsInLines(lines) {
      this.calls++;
      return answer(lines);
    },
    async startsInScan() {
      throw new Error('not a scan');
    },
  };
}
const headingLine = (lines: string[], k: number) => lines.findIndex((l) => l.startsWith(`Problem ${k}.`)) + 1;

describe('extractLines', () => {
  it('reads lines with their page and top from the text layer', async () => {
    const t = await extractLines(makeSamplePdf(2));
    expect(t.pageCount).toBe(2);
    expect(looksScanned(t)).toBe(false);
    const heads = t.lines.filter((l) => /^Problem \d\.$/.test(l.text));
    expect(heads.map((h) => [h.text, h.page])).toEqual([
      ['Problem 1.', 0],
      ['Problem 2.', 0],
      ['Problem 3.', 1],
      ['Problem 4.', 1],
    ]);
    // Top-left coordinates: the sample's first heading sits about 100pt below the top of a 792pt page.
    expect(heads[0]!.top).toBeGreaterThan(80);
    expect(heads[0]!.top).toBeLessThan(120);
    expect(heads[1]!.top).toBeGreaterThan(heads[0]!.top);
  });

  it('recognises a page without text as a scan', async () => {
    expect(looksScanned(await extractLines(blankPdf(2)))).toBe(true);
  });
});

describe('orderedStarts', () => {
  it('drops unknown pages and out-of-order starts, one problem at a time', () => {
    const ps = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    const proposed = new Map([
      ['a', { page: 0, y: 100 }],
      ['b', { page: 0, y: 50 }], // above a: dropped
      ['c', { page: 1, y: 10 }],
      ['d', { page: 9, y: 10 }], // no such page: dropped
    ]);
    expect(orderedStarts(ps, proposed, 2).map((s) => s.problemId)).toEqual(['a', 'c']);
  });
});

describe('split-problems', () => {
  it('does nothing while the course has AI off', async () => {
    await setAi(false);
    const model = recordedLineModel(() => ({}));
    const sub = await submission(makeSamplePdf(2), 2);
    expect(await splitProblems({ db: ctx.db, storage: ctx.storage, model }, sub)).toBe('ai off for this course');
    expect(model.calls).toBe(0);
  });

  it('places starts from the text layer at the lines the model picked', async () => {
    await setAi(true);
    const sub = await submission(makeSamplePdf(2), 2);
    const model = recordedLineModel((lines) => ({ '1': headingLine(lines, 1), '2': headingLine(lines, 2), '3': headingLine(lines, 3), '4': headingLine(lines, 4) }));
    expect(await splitProblems({ db: ctx.db, storage: ctx.storage, model }, sub)).toBe('4 of 4 found');
    const r = await regions(sub);
    expect(r.map((x) => [x.label, x.page, x.source])).toEqual([
      ['1', 0, 'model'],
      ['2', 0, 'model'],
      ['3', 1, 'model'],
      ['4', 1, 'model'],
    ]);
    expect(r[0]!.y).toBeGreaterThan(70);
  });

  it('ignores bad answers per problem: unknown labels, impossible lines, nulls, out of order', async () => {
    const sub = await submission(makeSamplePdf(2), 2);
    const model = recordedLineModel((lines) => ({
      '1': headingLine(lines, 3), // wrong, but in order on its own
      '2': headingLine(lines, 1), // before problem 1's start: dropped
      '3': 99_999, // no such line
      '4': null,
      '7': 3, // not a problem
    }));
    expect(await splitProblems({ db: ctx.db, storage: ctx.storage, model }, sub)).toBe('1 of 4 found');
    expect((await regions(sub)).map((x) => x.label)).toEqual(['1']);
  });

  it('never replaces a start a grader set', async () => {
    const sub = await submission(makeSamplePdf(2), 2);
    await ctx.db.query(`insert into problem_region (submission_id, problem_id, page, y, source) values ($1, $2, 1, 500, 'staff')`, [sub, problems[0]!.id]);
    const model = recordedLineModel((lines) => ({ '1': headingLine(lines, 1), '2': headingLine(lines, 2) }));
    await splitProblems({ db: ctx.db, storage: ctx.storage, model }, sub);
    const r = await regions(sub);
    expect(r.find((x) => x.label === '1')).toMatchObject({ page: 1, y: 500, source: 'staff' });
    expect(r.find((x) => x.label === '2')).toMatchObject({ source: 'model' });
  });

  it('asks about the pages themselves for a scan, and turns fractions into points', async () => {
    const sub = await submission(blankPdf(3), 3);
    const model: ProblemModel = {
      async extractProblems() {
        return [];
      },
      async startsInLines() {
        throw new Error('not typeset');
      },
      async startsInScan(_pdf, labels) {
        expect(labels).toEqual(['1', '2', '3', '4']);
        return { '1': { page: 1, fraction: 0.1 }, '2': { page: 2, fraction: 0.5 }, '3': { page: 2, fraction: 1.7 }, '4': null };
      },
    };
    expect(await splitProblems({ db: ctx.db, storage: ctx.storage, model }, sub)).toBe('2 of 4 found');
    const r = await regions(sub);
    expect(r.map((x) => [x.label, x.page])).toEqual([
      ['1', 0],
      ['2', 1],
    ]);
    expect(r[1]!.y).toBeCloseTo(0.5 * 792 - 4, 0);
  });
});

describe('extract-problems', () => {
  it('proposes a list for the instructor to confirm, shown to staff only', async () => {
    await setAi(true);
    const key = 'problem-sets/one.pdf';
    await ctx.storage.put(key, makeSamplePdf(1));
    await ctx.db.query('update assignment set problem_set_key = $2 where id = $1', [ids.assignmentId, key]);
    const model: ProblemModel = {
      async extractProblems() {
        return ['1', '2', '3a', '3b', '3a'];
      },
      async startsInLines() {
        return {};
      },
      async startsInScan() {
        return {};
      },
    };
    expect(await extractProblems({ db: ctx.db, storage: ctx.storage, model }, ids.assignmentId)).toBe('proposed 4');
    const inst = await login(ctx, 'inst@x.test');
    const ada = await login(ctx, 'ada@x.test');
    expect((await inst.get(`/api/assignments/${ids.assignmentId}`)).json().proposedProblems).toEqual(['1', '2', '3a', '3b']);
    expect((await ada.get(`/api/assignments/${ids.assignmentId}`)).json().proposedProblems).toBeUndefined();
    // The problems themselves are unchanged until the instructor uses the proposal.
    expect((await inst.get(`/api/assignments/${ids.assignmentId}`)).json().problems.map((p: { label: string }) => p.label)).toEqual(['1', '2', '3', '4']);
    await inst.req('PATCH', `/api/assignments/${ids.assignmentId}`, { dismissProposal: true });
    expect((await inst.get(`/api/assignments/${ids.assignmentId}`)).json().proposedProblems).toBeNull();
  });

  it('does nothing while the course has AI off', async () => {
    await setAi(false);
    const model: ProblemModel = {
      async extractProblems() {
        throw new Error('must not be called');
      },
      async startsInLines() {
        return {};
      },
      async startsInScan() {
        return {};
      },
    };
    expect(await extractProblems({ db: ctx.db, storage: ctx.storage, model }, ids.assignmentId)).toBe('ai off for this course');
  });
});
