import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { formatShortHumanDate } from '../../lib/i18n';
import { useApp } from '../context/AppContext';

export function Footer() {
  const { lang, t, schedule } = useApp();

  return (
    <footer className="mt-auto border-t border-[var(--border)] bg-[var(--bg)]">
      <div className="container-shell py-4 flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--fg-subtle)]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>
            {lang === 'hr'
              ? 'Kadvlak (Kad vlak) — nezavisna neslužbena aplikacija za HŽPP vozni red i stanje vlakova (MIT). Za promet i karte nadležan je isključivo HŽPP.'
              : 'Kadvlak — independent unofficial app for HŽPP timetables and live trains (MIT). HŽPP is solely responsible for operations and tickets.'}
          </span>
          {schedule?.version && (
            <span className="mono">
              GTFS · {formatShortHumanDate(schedule.version, lang)}
            </span>
          )}
        </div>

        <nav
          aria-label={lang === 'hr' ? 'Podnožje i pravne poveznice' : 'Footer and legal links'}
          className="flex flex-wrap items-center gap-x-3.5 gap-y-2 min-w-0 md:shrink-0"
        >
          <Link
            to="/o-aplikaciji"
            className="text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            {lang === 'hr' ? 'O aplikaciji' : 'About'}
          </Link>
          <Link
            to="/pravna-napomena"
            className="text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            {lang === 'hr' ? 'Pravna napomena' : 'Legal notice'}
          </Link>
          <Link
            to="/privatnost"
            className="text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            {lang === 'hr' ? 'Privatnost' : 'Privacy'}
          </Link>
          <a
            href="/api"
            target="_blank"
            rel="noreferrer"
            className="mono text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            API
          </a>
          <a
            href="https://github.com/Crynspier/kadvlak"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            <span>GitHub</span>
            <ExternalLink size={11} strokeWidth={1.75} aria-hidden="true" />
          </a>
          <a
            href="https://www.hzpp.hr"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            <span>{t.officialLink}</span>
            <ExternalLink size={11} strokeWidth={1.75} aria-hidden="true" />
          </a>
        </nav>
      </div>
    </footer>
  );
}
