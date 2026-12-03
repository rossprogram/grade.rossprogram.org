import { useEffect } from 'react';

const SITE = 'grade.rossprogram.org';

/** The browser tab's title: most specific first, then the site (WCAG 2.4.2). */
export function useTitle(parts: (string | null | undefined)[]) {
  const title = [...parts.filter(Boolean), SITE].join(' · ');
  useEffect(() => {
    document.title = title;
  }, [title]);
}
