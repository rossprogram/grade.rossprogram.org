import { useState, type SubmitEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { post, useApi } from '../api.ts';
import { ErrorText, Page } from '../ui/Layout.tsx';
import { useSession } from '../ui/session.tsx';
import { AttentionList } from './Progress.tsx';

type PersonRow = {
  id: string;
  email: string;
  name: string;
  isSuperuser: boolean;
  memberships: { courseId: string; course: string; role: string }[];
};

/** Superuser: create courses, see everyone, view as anyone (read-only). */
export function Admin() {
  const { me } = useSession();
  const navigate = useNavigate();
  const people = useApi<PersonRow[]>(me.canViewAs ? '/api/people' : null);
  const [title, setTitle] = useState('');
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<Error | null>(null);
  if (!me.canViewAs) return <Navigate to="/" replace />;

  const create = async (e: SubmitEvent) => {
    e.preventDefault();
    try {
      const c = await post<{ id: string }>('/api/courses', { title });
      navigate(`/c/${c.id}/roster`);
    } catch (err) {
      setError(err as Error);
    }
  };

  const viewAs = async (id: string) => {
    await post('/api/auth/view-as', { personId: id });
    location.assign('/');
  };

  const f = filter.trim().toLowerCase();
  const shown = (people.data ?? []).filter(
    (p) => !f || p.name.toLowerCase().includes(f) || p.email.includes(f) || p.memberships.some((m) => m.course.toLowerCase().includes(f)),
  );

  return (
    <Page crumbs={[{ label: 'Admin' }]}>
      <h1 className="display">Admin</h1>

      <section className="stack">
        <div className="section-label">Courses</div>
        <ul className="rows">
          {me.courses.map((c) => (
            <li key={c.id}>
              <Link className="row-link" to={`/c/${c.id}`}>
                <span className="row-title">{c.title}</span>
              </Link>
            </li>
          ))}
        </ul>
        <form className="row" onSubmit={create}>
          <label className="visually-hidden" htmlFor="new-course">
            New course title
          </label>
          <input id="new-course" required placeholder="New course title" value={title} onChange={(e) => setTitle(e.target.value)} />
          <button className="button">Create course</button>
        </form>
        <ErrorText error={error} />
      </section>

      <AttentionList path="/api/attention" showCourse />

      <section className="stack">
        <div className="section-label">People</div>
        <input
          type="search"
          aria-label="Filter people"
          placeholder="Filter by name, email or course"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Courses</th>
              <th scope="col">
                <span className="visually-hidden">View as</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id}>
                <th scope="row">
                  {p.name || p.email}
                  <div className="muted small">{p.email}</div>
                </th>
                <td>
                  {p.isSuperuser && <span className="badge">Superuser</span>}
                  {p.memberships.map((m) => `${m.course} (${m.role})`).join(', ')}
                </td>
                <td>
                  {p.id !== me.person.id && (
                    <button className="link" onClick={() => void viewAs(p.id)}>
                      View as
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </Page>
  );
}
