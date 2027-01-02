import { BatchPage } from './pages/BatchPage';
import { useEffect, useRef, useState } from 'react';
import { HelpPage } from './pages/AboutPage';
import { StartPage } from './pages/StartPage';
import { LibraryPage } from './pages/LibraryPage';
import { FindingPage } from './pages/FindingPage';
import { NewScanPage } from './pages/NewScanPage';
import { PackagePage } from './pages/PackagePage';
import { ProfilesPage } from './pages/ProfilesPage';
import { ProjectPage } from './pages/ProjectPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { RunPage } from './pages/RunPage';
import { splitRoute } from './components/ui';

function useHashRoute(): string {
  const [route, setRoute] = useState(() => window.location.hash.slice(1) || '/');
  useEffect(() => {
    const onChange = () => setRoute(window.location.hash.slice(1) || '/');
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

function Page({ route }: { route: string }) {
  const { parts, query } = splitRoute(route);
  const [section, id, sub] = parts;
  if (section === 'projects' && id && sub === 'batch') return <BatchPage projectId={id} query={query} />;
  if (section === 'projects' && id && sub === 'new-scan') return <NewScanPage projectId={id} presetUrl={query.get('url') ?? undefined} />;
  if (section === 'projects' && id) return <ProjectPage id={id} tab={sub} />;
  if (section === 'runs' && id) return <RunPage id={id} tab={sub} query={query} />;
  if (section === 'packages' && id) return <PackagePage id={id} />;
  if (section === 'help' || section === 'about') return <HelpPage />;
  if (section === 'profiles') return <ProfilesPage />;
  if (section === 'library') return <LibraryPage />;
  if (section === 'findings' && id) return <FindingPage id={id} />;
  if (section === 'projects') return <ProjectsPage />;
  return <StartPage />;
}

const NAV = [
  { to: '/', label: 'Scan a course', match: (s?: string) => !s },
  { to: '/projects', label: 'Courses', match: (s?: string) => s === 'projects' || s === 'runs' || s === 'findings' || s === 'packages' },
  { to: '/library', label: 'Test library', match: (s?: string) => s === 'library' },
  { to: '/profiles', label: 'Client settings', match: (s?: string) => s === 'profiles' },
  { to: '/help', label: 'Help', match: (s?: string) => s === 'help' || s === 'about' },
];

export function App() {
  const route = useHashRoute();
  const mainRef = useRef<HTMLElement>(null);
  const section = splitRoute(route).parts[0];

  // Move focus to the main region on navigation so keyboard and screen-reader users land on the new page.
  // Moving between tabs of the same page keeps the reader where they are.
  const lastPage = useRef('');
  useEffect(() => {
    const { parts } = splitRoute(route);
    const key = parts.slice(0, 2).join('/');
    if (key !== lastPage.current) mainRef.current?.focus();
    lastPage.current = key;
  }, [route]);

  return (
    <>
      <a className="skip-link" href="#main" onClick={(e) => (e.preventDefault(), mainRef.current?.focus())}>
        Skip to content
      </a>
      <header className="topbar">
        <a href="#/" className="brand">
          <span className="brand-icon" aria-hidden="true">🎯</span>
          <span className="brand-text">Course<strong>QA</strong></span>
          <span className="brand-tag">Local</span>
        </a>
        <nav aria-label="Main" className="topbar-nav">
          <ul className="nav-list">
            {NAV.map((n) => (
              <li key={n.to}>
                <a
                  href={`#${n.to}`}
                  aria-current={n.match(section) ? 'page' : undefined}
                  className="nav-link"
                >
                  {n.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="topbar-right">
          <div className="system-status-pill" title="Local loopback execution with zero network leakage">
            <span className="pulsing-live-dot" aria-hidden="true" />
            <span className="topbar-note">127.0.0.1 · Sandboxed (No AI)</span>
          </div>
        </div>
      </header>
      <main id="main" ref={mainRef} tabIndex={-1} className="container">
        <Page route={route} />
      </main>
      <footer className="footer container">
        Automated checks show what was observed and tested. They do not establish full accessibility compliance, complete course coverage, or LMS compatibility.
      </footer>
    </>
  );
}
