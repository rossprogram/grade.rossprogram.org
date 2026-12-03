import { useEffect, useState, type SubmitEvent } from 'react';
import { useNavigate, useParams } from 'react-router';
import { post, useApi, type AssignmentRow } from '../api.ts';
import { toLocalInput } from '../format.ts';
import { uploadProblemSet } from '../upload.ts';
import { ErrorText, Page } from '../ui/Layout.tsx';
import type { CourseInfo } from './Course.tsx';
import { ProblemLabels, labelsFrom } from './ProblemLabels.tsx';

/** Next Friday at 5pm, for a course's first set. */
function nextFriday(): Date {
  const d = new Date();
  d.setDate(d.getDate() + ((5 - d.getDay() + 7) % 7 || 7));
  d.setHours(17, 0, 0, 0);
  return d;
}

/** One page: title, optional problem-set PDF, due date (PLAN.md, Assignments). */
export function NewAssignment() {
  const { courseId } = useParams();
  const navigate = useNavigate();
  const course = useApi<CourseInfo>(`/api/courses/${courseId}`);
  const list = useApi<AssignmentRow[]>(`/api/courses/${courseId}/assignments`);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [labels, setLabels] = useState('1, 2, 3, 4, 5, 6');
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<Error | null>(null);

  // Prefill: "Set n+1", due the previous set's due date plus seven days.
  useEffect(() => {
    if (!list.data) return;
    const last = list.data.at(-1);
    setTitle(`Set ${list.data.length + 1}`);
    setDue(toLocalInput(last ? new Date(new Date(last.dueAt).getTime() + 7 * 86400_000) : nextFriday()));
  }, [list.data]);

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const problems = labelsFrom(labels);
      const { id } = await post<{ id: string }>(`/api/courses/${courseId}/assignments`, {
        title,
        dueAt: new Date(due).toISOString(),
        problems,
      });
      if (file) {
        setProgress(0);
        await uploadProblemSet(id, file, setProgress);
      }
      navigate(`/a/${id}`);
    } catch (err) {
      setError(err as Error);
      setProgress(null);
    }
  };

  if (!course.data) return null;
  return (
    <Page crumbs={[{ label: course.data.course.title, to: `/c/${courseId}` }, { label: 'New problem set' }]}>
      <h1 className="display">New problem set</h1>
      <form className="stack narrow" onSubmit={submit}>
        <label className="field">
          <span className="label">Title</span>
          <input required value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field">
          <span className="label">Due</span>
          <input type="datetime-local" required value={due} onChange={(e) => setDue(e.target.value)} />
          <span className="hint">Deadlines are soft: late work is accepted and gets a Late badge.</span>
        </label>
        <ProblemLabels value={labels} onChange={setLabels} />
        <label className="field">
          <span className="label">Problem set: PDF or .tex (optional)</span>
          <input type="file" accept="application/pdf,.pdf,.tex" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </label>
        {progress !== null && <progress value={progress} max={1} />}
        <ErrorText error={error} />
        <div>
          <button className="button" disabled={progress !== null}>
            Create problem set
          </button>
        </div>
      </form>
    </Page>
  );
}
