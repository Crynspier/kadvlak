import { Link } from 'react-router-dom';
import { AlertTriangle, Map as MapIcon, Search } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';

export function NotFoundPage() {
  const { lang } = useApp();
  const isHr = lang === 'hr';

  useDocumentTitle(isHr ? 'Stranica nije pronađena' : 'Page not found');

  return (
    <main className="container-shell py-12 max-w-xl flex flex-col gap-4">
      <div className="mono text-xs font-semibold text-[var(--fg-subtle)]">404</div>
      <h1 className="text-2xl font-bold text-[var(--fg)]">
        {isHr ? 'Ova stranica ne postoji.' : 'This page could not be found.'}
      </h1>
      <p className="text-sm text-[var(--fg-muted)] leading-relaxed m-0">
        {isHr
          ? 'Poveznica je možda zastarjela ili je broj vlaka / kolodvora pogrešno upisan. Odaberi jednu od glavnih stranica:'
          : 'The link may be outdated or the train/station path may be mistyped. Jump to one of the main views:'}
      </p>
      <div className="flex flex-wrap items-center gap-2 pt-2">
        <Link to="/" className="btn-primary !min-h-[40px] text-xs">
          <Search size={14} strokeWidth={2} aria-hidden="true" />
          <span>{isHr ? 'Pretraga voznog reda' : 'Timetable search'}</span>
        </Link>
        <Link to="/karta" className="btn-ghost !min-h-[40px] text-xs">
          <MapIcon size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{isHr ? 'Karta vlakova' : 'Live map'}</span>
        </Link>
        <Link to="/stanje" className="btn-ghost !min-h-[40px] text-xs">
          <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{isHr ? 'Stanje u prometu' : 'Service status'}</span>
        </Link>
      </div>
    </main>
  );
}

export default NotFoundPage;
