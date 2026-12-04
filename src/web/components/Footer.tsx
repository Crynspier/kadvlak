import { Link } from 'react-router-dom';
import { ExternalLink, Info } from 'lucide-react';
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
              ? 'Nezavisna neslužbena aplikacija (MIT) — podaci su informativni; za promet, kašnjenja i zamjenske buseve nadležan je isključivo HŽPP.'
              : 'Independent unofficial app (MIT) — informational only; HŽPP is solely responsible for train & bus operations and delays.'}
          </span>
          {schedule?.version && (
            <span className="mono">
              GTFS · {formatShortHumanDate(schedule.version, lang)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-4 shrink-0">
          <Link
            to="/o-aplikaciji"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            <Info size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>{lang === 'hr' ? 'O aplikaciji i napomena' : 'About & disclaimer'}</span>
          </Link>
          <a
            href="https://github.com/Crynspier/kadvlak"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            <span>GitHub</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
          <a
            href="https://www.hzpp.hr"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            <span>{t.officialLink}</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
        </div>
      </div>
    </footer>
  );
}
