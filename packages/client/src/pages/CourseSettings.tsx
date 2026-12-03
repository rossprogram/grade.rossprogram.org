import { useEffect, useState, type SubmitEvent } from 'react';
import { useParams } from 'react-router';
import { patch, useApi } from '../api.ts';
import { ErrorText, Page } from '../ui/Layout.tsx';
import { useSession } from '../ui/session.tsx';
import { TeX } from '../ui/TeX.tsx';
import { macrosFromPreamble } from '../tex.ts';

type Settings = {
  title: string;
  macroPreamble: string;
  notStartedDays: number;
  draftUntouchedDays: number;
  aiEnabled: boolean;
  endsOn: string | null;
  effectiveEndsOn: string;
  accessEndsOn: string;
  deletedOn: string;
};

const longDate = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

/** Instructor: title, macro preamble, needs-attention thresholds; the superuser also sees the AI switch. */
export function CourseSettings() {
  const { courseId } = useParams();
  const { me } = useSession();
  const q = useApi<Settings>(`/api/courses/${courseId}/settings`);
  const [s, setS] = useState<Settings | null>(null);
  const [saved, setSaved] = useState(false);
  const [trial, setTrial] = useState('Every $n \\in \\mathbb{Z}$ with $n > 1$ has a prime factor.');
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    if (q.data) setS(q.data);
  }, [q.data]);
  if (q.error) return <Page><ErrorText error={q.error} /></Page>;
  if (!s) return null;

  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    setError(null);
    setSaved(false);
    try {
      await patch(`/api/courses/${courseId}`, { title: s.title, macroPreamble: s.macroPreamble });
      await patch(`/api/courses/${courseId}/settings`, {
        notStartedDays: s.notStartedDays,
        draftUntouchedDays: s.draftUntouchedDays,
        endsOn: s.endsOn || null,
        ...(me.person.isSuperuser ? { aiEnabled: s.aiEnabled } : {}),
      });
      setSaved(true);
    } catch (err) {
      setError(err as Error);
    }
  };

  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => {
    setSaved(false);
    setS({ ...s, [k]: v });
  };

  return (
    <Page crumbs={[{ label: s.title, to: `/c/${courseId}` }, { label: 'Settings' }]}>
      <h1 className="display">Settings</h1>
      <form className="stack narrow" onSubmit={save}>
        <label className="field">
          <span className="label">Course title</span>
          <input required value={s.title} onChange={(e) => set('title', e.target.value)} />
        </label>
        <label className="field">
          <span className="label">Macro preamble</span>
          <textarea
            rows={5}
            className="mono"
            value={s.macroPreamble}
            onChange={(e) => set('macroPreamble', e.target.value)}
            placeholder={'\\newcommand{\\Z}{\\mathbb{Z}}\n\\newcommand{\\gcd}{\\operatorname{gcd}}'}
          />
          <span className="hint">Macros available in every note and message in this course.</span>
        </label>
        <label className="field">
          <span className="label">Try a formula</span>
          <input className="mono" value={trial} onChange={(e) => setTrial(e.target.value)} />
          <TeX src={trial} macros={macrosFromPreamble(s.macroPreamble)} />
        </label>
        <fieldset className="field plain">
          <legend className="label">Needs attention</legend>
          <label className="row compact">
            Flag work not started
            <input type="number" min={0} max={60} style={{ width: 72 }} value={s.notStartedDays} onChange={(e) => set('notStartedDays', Number(e.target.value))} />
            days after the due date
          </label>
          <label className="row compact">
            Flag drafts untouched for
            <input
              type="number"
              min={0}
              max={60}
              style={{ width: 72 }}
              value={s.draftUntouchedDays}
              onChange={(e) => set('draftUntouchedDays', Number(e.target.value))}
            />
            days
          </label>
        </fieldset>
        <label className="field">
          <span className="label">Program ends</span>
          <input type="date" style={{ width: 180 }} value={s.endsOn ?? ''} onChange={(e) => set('endsOn', e.target.value || null)} aria-describedby="ends-hint" />
          <span className="hint" id="ends-hint">
            {s.endsOn ? '' : `Not set, so the last due date counts (${longDate(s.effectiveEndsOn)}). `}
            Students and staff can use this course until {longDate(s.accessEndsOn)}; its work, feedback and messages are deleted on{' '}
            {longDate(s.deletedOn)}, as the privacy policy says. Dates update after saving.
          </span>
        </label>
        {me.person.isSuperuser && (
          <label className="row compact">
            <input type="checkbox" checked={s.aiEnabled} onChange={(e) => set('aiEnabled', e.target.checked)} />
            Send student work to the model API (problem extraction and splitting)
          </label>
        )}
        <ErrorText error={error} />
        <div className="row">
          <button className="button">Save</button>
          <span className="muted" role="status">{saved ? 'Saved.' : ''}</span>
        </div>
      </form>
    </Page>
  );
}
