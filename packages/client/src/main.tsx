import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { Account } from './pages/Account.tsx';
import { Admin } from './pages/Admin.tsx';
import { Assignment } from './pages/Assignment.tsx';
import { Course } from './pages/Course.tsx';
import { CourseSettings } from './pages/CourseSettings.tsx';
import { Home } from './pages/Home.tsx';
import { Legal } from './pages/Legal.tsx';
import { Login } from './pages/Login.tsx';
import { NewAssignment } from './pages/NewAssignment.tsx';
import { Roster } from './pages/Roster.tsx';
import { Layout } from './ui/Layout.tsx';
import { RequireSession } from './ui/session.tsx';
import '@fontsource-variable/inter';
import '@fontsource/courier-prime/400.css';
import './styles.css';
import './site.css';

// pdf.js and the ink code load only on pages that need them.
const Spike = lazy(() => import('./Spike.tsx'));
const StudentPages = lazy(() => import('./pages/StudentPages.tsx').then((m) => ({ default: m.StudentPages })));
const Grading = lazy(() => import('./grading/Grading.tsx').then((m) => ({ default: m.Grading })));

const router = createBrowserRouter([
  { path: '/login', element: <Login /> },
  { path: '/privacy', element: <Legal doc="privacy" /> },
  { path: '/terms', element: <Legal doc="terms" /> },
  {
    path: '/spike',
    element: (
      <Suspense>
        <Spike />
      </Suspense>
    ),
  },
  {
    element: (
      <RequireSession>
        <Layout />
      </RequireSession>
    ),
    children: [
      { path: '/', element: <Home /> },
      { path: '/admin', element: <Admin /> },
      { path: '/account', element: <Account /> },
      { path: '/c/:courseId', element: <Course /> },
      { path: '/c/:courseId/roster', element: <Roster /> },
      { path: '/c/:courseId/settings', element: <CourseSettings /> },
      { path: '/c/:courseId/new', element: <NewAssignment /> },
      { path: '/a/:assignmentId', element: <Assignment /> },
      {
        path: '/a/:assignmentId/pages/:submissionId',
        element: (
          <Suspense>
            <StudentPages />
          </Suspense>
        ),
      },
      {
        path: '/grade/:submissionId',
        element: (
          <Suspense>
            <Grading />
          </Suspense>
        ),
      },
      { path: '*', element: <p className="page">Not found.</p> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
