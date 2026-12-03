import { useMemo, useState } from 'react';
import { useApi, type Problem } from '../api.ts';
import type { Macros } from '../tex.ts';
import { fuzzyRank } from '../ui/fuzzy.ts';
import { TeX } from '../ui/TeX.tsx';

type BankEntry = { body: string; uses: number };

/**
 * The comment bank (PLAN.md, Feedback): every note written on problem k in
 * this set, offered for reuse on problem k. Reuse copies the text into a new
 * note, which can then be edited for this student.
 */
export function ReuseList(props: { assignmentId: string; problem: Problem; macros: Macros; exclude: string[]; onUse(body: string): void }) {
  const bank = useApi<BankEntry[]>(`/api/assignments/${props.assignmentId}/bank?problem=${props.problem.id}`);
  const [query, setQuery] = useState('');
  const available = useMemo(() => (bank.data ?? []).filter((b) => !props.exclude.includes(b.body)), [bank.data, props.exclude]);
  const shown = fuzzyRank(available, query, 5);
  if (!bank.data || bank.data.length === 0) return null;
  return (
    <section className="note-section">
      <div className="section-label">Reuse on problem {props.problem.label}</div>
      <input type="search" placeholder="Search earlier notes" aria-label={`Search notes on problem ${props.problem.label}`} value={query} onChange={(e) => setQuery(e.target.value)} />
      {shown.map((b) => (
        <button key={b.body} className="reuse" onClick={() => props.onUse(b.body)}>
          <span className="reuse-uses">Used {b.uses === 1 ? 'once' : `${b.uses} times`}</span>
          <TeX src={b.body} macros={props.macros} className="reuse-text" />
        </button>
      ))}
      {shown.length === 0 && <p className="hint">No earlier note matches.</p>}
    </section>
  );
}
