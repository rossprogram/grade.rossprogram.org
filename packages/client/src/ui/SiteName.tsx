import { Link } from 'react-router';

/**
 * The site's name, set in a typewriter face so it stands apart from the
 * Helvetica-style interface: "grade.rossprogram.org", or "grade" when space
 * is short (and always in the crowded grading header).
 */
export function SiteName({ compact = false }: { compact?: boolean }) {
  return (
    <Link to="/" className={`site-name${compact ? ' compact' : ''}`} aria-label="grade.rossprogram.org home">
      <span className="site-name-full" aria-hidden="true">
        grade.rossprogram.org
      </span>
      <span className="site-name-short" aria-hidden="true">
        grade
      </span>
    </Link>
  );
}
