import { useState, type SubmitEvent } from 'react';
import { patch, type AssignmentDetail } from '../api.ts';
import { toLocalInput } from '../format.ts';
import { uploadProblemSet } from '../upload.ts';
import { ErrorText } from '../ui/Layout.tsx';
import { labelsFrom, ProblemLabels } from './ProblemLabels.tsx';

export function EditAssignment({ d, onDone }: { d: AssignmentDetail; onDone: () => void }) {
  const a = d.assignment;
  const [title, setTitle] = useState(a.title);
  const [due, setDue] = useState(toLocalInput(new Date(a.dueAt)));
  const [labels, setLabels] = useState(d.problems.map((p) => p.label).join(', '));
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<Error | null>(null);

  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await patch(`/api/assignments/${a.id}`, { title, dueAt: new Date(due).toISOString(), problems: labelsFrom(labels) });
      if (file) {
        setProgress(0);
        await uploadProblemSet(a.id, file, setProgress);
      }
      onDone();
    } catch (err) {
      setError(err as Error);
      setProgress(null);
    }
  };

  return (
    <form className="stack narrow edit-box" onSubmit={save}>
      <label className="field">
        <span className="label">Title</span>
        <input required value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="field">
        <span className="label">Due</span>
        <input type="datetime-local" required value={due} onChange={(e) => setDue(e.target.value)} />
      </label>
      <ProblemLabels value={labels} onChange={setLabels} />
      <label className="field">
        <span className="label">{a.hasProblemSet ? 'Replace problem set (PDF or .tex)' : 'Problem set: PDF or .tex (optional)'}</span>
        <input type="file" accept="application/pdf,.pdf,.tex" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </label>
      {progress !== null && <progress value={progress} max={1} />}
      <ErrorText error={error} />
      <div>
        <button className="button">Save</button>
      </div>
    </form>
  );
}
