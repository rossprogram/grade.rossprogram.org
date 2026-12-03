import { Link, useParams } from 'react-router';
import { isStaffRole, useApi, type AssignmentRow, type Role } from '../api.ts';
import { dayTime, short } from '../format.ts';
import { ErrorText, Page } from '../ui/Layout.tsx';
import { useReadOnly } from '../ui/session.tsx';
import { AttentionList } from './Progress.tsx';

export type CourseInfo = { course: { id: string; title: string; macroPreamble: string }; role: Role | null; superuser: boolean };

export function Course() {
  const { courseId } = useParams();
  const readOnly = useReadOnly();
  const course = useApi<CourseInfo>(`/api/courses/${courseId}`);
  const list = useApi<AssignmentRow[]>(`/api/courses/${courseId}/assignments`);
  if (course.error) return <Page><ErrorText error={course.error} /></Page>;
  if (!course.data || !list.data) return null;
  const { role, superuser } = course.data;
  const staff = isStaffRole(role, superuser);
  const instructor = (superuser || role === 'instructor') && !readOnly;

  return (
    <Page crumbs={[{ label: course.data.course.title }]}>
      <div className="title-row">
        <h1 className="display">{course.data.course.title}</h1>
        {instructor && (
          <div className="row">
            <Link className="button" to={`/c/${courseId}/new`}>
              New problem set
            </Link>
            <Link className="button secondary" to={`/c/${courseId}/roster`}>
              Roster
            </Link>
            <Link className="button secondary" to={`/c/${courseId}/settings`}>
              Settings
            </Link>
          </div>
        )}
        {!instructor && staff && (
          <Link className="button secondary" to={`/c/${courseId}/roster`}>
            Roster
          </Link>
        )}
      </div>

      <section>
        <div className="section-label">Problem sets</div>
        {list.data.length === 0 && <p className="muted pad">No problem sets yet.</p>}
        <ul className="rows">
          {list.data.map((a) => (
            <li key={a.id}>
              <Link to={`/a/${a.id}`} className="row-link">
                <span className="row-title">{a.title}</span>
                <span className="muted">Due {dayTime(a.dueAt)}</span>
                <span className="row-status">
                  {staff ? (
                    <span className="tabular">
                      {a.submittedCount} of {a.studentCount} submitted
                    </span>
                  ) : a.mine ? (
                    <>
                      Submitted {short(a.mine.submittedAt)}
                      {a.mine.version > 1 && ` (version ${a.mine.version})`}
                      {a.mine.late && <span className="badge">Late</span>}
                    </>
                  ) : (
                    <span className="muted">Not submitted</span>
                  )}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      {staff && <AttentionList path={`/api/courses/${courseId}/attention`} />}
    </Page>
  );
}
