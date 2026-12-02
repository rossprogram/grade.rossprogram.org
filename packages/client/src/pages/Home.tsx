import { Link, Navigate } from 'react-router';
import { Page } from '../ui/Layout.tsx';
import { useSession } from '../ui/session.tsx';

const ROLE_LABEL = { instructor: 'Instructor', grader: 'Grader', student: 'Student' } as const;

export function Home() {
  const { me } = useSession();
  const courses = me.courses;
  // Most people are in exactly one course: go straight there.
  if (courses.length === 1 && !me.person.isSuperuser) return <Navigate to={`/c/${courses[0]!.id}`} replace />;
  return (
    <Page>
      <h1 className="display">Courses</h1>
      {courses.length === 0 ? (
        <p className="muted">You aren’t on any course roster yet.</p>
      ) : (
        <ul className="rows">
          {courses.map((c) => (
            <li key={c.id}>
              <Link to={`/c/${c.id}`} className="row-link">
                <span className="row-title">{c.title}</span>
                <span className="muted">{c.role ? ROLE_LABEL[c.role] : 'Superuser'}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
