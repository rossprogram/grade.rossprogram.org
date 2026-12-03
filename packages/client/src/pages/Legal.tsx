import { marked } from 'marked';
import { Link } from 'react-router';
import privacy from '../legal/privacy.md?raw';
import terms from '../legal/terms.md?raw';

const DOCS = { privacy, terms } as const;

/** The privacy policy and terms, readable without signing in. Source: src/legal/*.md. */
export function Legal({ doc }: { doc: keyof typeof DOCS }) {
  const html = marked.parse(DOCS[doc], { async: false });
  return (
    <>
      <header className="site-header">
        <nav className="crumbs" aria-label="Breadcrumbs">
          <Link to="/" className="crumb-home">
            Ross grading
          </Link>
        </nav>
      </header>
      <main className="page legal" dangerouslySetInnerHTML={{ __html: html }} />
      <LegalFooter />
    </>
  );
}

export function LegalFooter() {
  return (
    <footer className="site-footer">
      <Link to="/privacy">Privacy</Link>
      <Link to="/terms">Terms</Link>
    </footer>
  );
}
