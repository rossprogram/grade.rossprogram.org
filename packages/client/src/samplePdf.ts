// A tiny hand-built PDF so the spike can be tried on an iPad without
// transferring a file. Letter-size pages of typeset-looking problem text.

const PROBLEMS = [
  'Show that the product of two odd integers is odd.',
  'Prove that there are infinitely many primes congruent to 3 mod 4.',
  'Let p be prime. Show that (p-1)! is congruent to -1 mod p.',
  'Find all integer solutions of x^2 - 2y^2 = 1 with 0 < x < 100.',
  'Show that gcd(a, b) = gcd(a - b, b) for all integers a > b > 0.',
  'Prove that 2^n > n^2 for every integer n >= 5.',
];

const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);

function pageContent(pageIndex: number): string {
  const lines: string[] = ['BT', '/F1 11 Tf', '14 TL', '72 720 Td'];
  lines.push(`/F2 14 Tf (Problem set 1 - page ${pageIndex + 1}) Tj T* T* /F1 11 Tf`);
  for (let k = 0; k < 2; k++) {
    const n = pageIndex * 2 + k;
    lines.push(`/F2 12 Tf (Problem ${n + 1}.) Tj T* /F1 11 Tf`);
    lines.push(`(${esc(PROBLEMS[n % PROBLEMS.length]!)}) Tj T* T*`);
    lines.push(`(Proof. Suppose for contradiction that the claim fails, and let m be the least) Tj T*`);
    lines.push(`(counterexample. Then m - 1 satisfies the claim, so by the inductive hypothesis) Tj T*`);
    lines.push(`(we may write m - 1 = 2k + 1 for some integer k. It follows that m = 2k + 2.) Tj T*`);
    for (let blank = 0; blank < 18; blank++) lines.push('T*');
  }
  lines.push('ET');
  return lines.join('\n');
}

export function makeSamplePdf(pageCount = 3): Uint8Array {
  const objects: string[] = [];
  const add = (body: string) => {
    objects.push(body);
    return objects.length; // object number
  };

  const catalog = add(''); // placeholder, filled below
  const pages = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>');
  const fontBold = add('<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>');
  const kids: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    const content = pageContent(i);
    const stream = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    kids.push(
      add(
        `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Contents ${stream} 0 R ` +
          `/Resources << /Font << /F1 ${font} 0 R /F2 ${fontBold} 0 R >> >> >>`,
      ),
    );
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pages} 0 R >>`;
  objects[pages - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${pageCount} >>`;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out); // ASCII only, so byte offsets equal string offsets
}
