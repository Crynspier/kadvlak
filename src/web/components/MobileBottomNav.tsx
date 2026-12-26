import { NavLink } from 'react-router-dom';
import { AlertTriangle, GitBranch, Map as MapIcon, Search } from 'lucide-react';
import { useApp } from '../context/AppContext';

export function MobileBottomNav() {
  const { t, currentAlerts, lang } = useApp();

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `relative flex flex-col items-center justify-center gap-0.5 min-h-[52px] text-[12px] font-medium transition-colors ${
      isActive ? 'text-[var(--accent-text)] font-semibold' : 'text-[var(--fg-muted)]'
    }`;

  return (
    <nav
      data-nosnippet
      aria-label={lang === 'hr' ? 'Mobilna navigacija' : 'Mobile navigation'}
      className="sm:hidden fixed bottom-0 inset-x-0 z-30 border-t border-[var(--border)] bg-[var(--bg)]/95 backdrop-blur-sm pb-[env(safe-area-inset-bottom)]"
    >
      <div className="grid grid-cols-4">
        <NavLink to="/" end className={linkClass}>
          {({ isActive }) => (
            <>
              {isActive && (
                <span
                  className="absolute top-0 inset-x-4 h-[2px] bg-[var(--accent)] rounded-full"
                  aria-hidden="true"
                />
              )}
              <Search size={18} strokeWidth={isActive ? 2.1 : 1.75} aria-hidden="true" />
              <span>{t.navSearch}</span>
            </>
          )}
        </NavLink>

        <NavLink to="/planer" className={linkClass}>
          {({ isActive }) => (
            <>
              {isActive && (
                <span
                  className="absolute top-0 inset-x-4 h-[2px] bg-[var(--accent)] rounded-full"
                  aria-hidden="true"
                />
              )}
              <GitBranch size={18} strokeWidth={isActive ? 2.1 : 1.75} aria-hidden="true" />
              <span>{lang === 'hr' ? 'Planer' : 'Builder'}</span>
            </>
          )}
        </NavLink>

        <NavLink to="/karta" className={linkClass}>
          {({ isActive }) => (
            <>
              {isActive && (
                <span
                  className="absolute top-0 inset-x-6 h-[2px] bg-[var(--accent)] rounded-full"
                  aria-hidden="true"
                />
              )}
              <MapIcon size={18} strokeWidth={isActive ? 2.1 : 1.75} aria-hidden="true" />
              <span>{t.navMap}</span>
            </>
          )}
        </NavLink>

        <NavLink to="/stanje" className={linkClass}>
          {({ isActive }) => (
            <>
              {isActive && (
                <span
                  className="absolute top-0 inset-x-6 h-[2px] bg-[var(--accent)] rounded-full"
                  aria-hidden="true"
                />
              )}
              <span className="relative inline-flex items-center">
                <AlertTriangle size={18} strokeWidth={isActive ? 2.1 : 1.75} aria-hidden="true" />
                {currentAlerts.length > 0 && (
                  <span className="mono absolute -top-1.5 -right-4 text-[10px] leading-none font-bold px-1 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
                    {currentAlerts.length}
                  </span>
                )}
              </span>
              <span>{t.navStatus}</span>
            </>
          )}
        </NavLink>
      </div>
    </nav>
  );
}
