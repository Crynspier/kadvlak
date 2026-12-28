import { NavLink, useLocation } from 'react-router-dom';
import { AlertTriangle, GitBranch, Map as MapIcon, Search } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { prefetchRoute } from '../utils/routePrefetch';

export function MobileBottomNav() {
  const { t, currentAlerts, lang } = useApp();
  const { pathname } = useLocation();

  const activeIdx =
    pathname === '/'
      ? 0
      : pathname.startsWith('/planer')
        ? 1
        : pathname.startsWith('/karta')
          ? 2
          : pathname.startsWith('/stanje')
            ? 3
            : -1;

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `relative flex flex-col items-center justify-center gap-0.5 min-h-[52px] text-[12px] font-medium transition-all active:scale-95 ${
      isActive ? 'text-[var(--accent-text)] font-semibold' : 'text-[var(--fg-muted)]'
    }`;

  return (
    <nav
      data-nosnippet
      aria-label={lang === 'hr' ? 'Mobilna navigacija' : 'Mobile navigation'}
      className="sm:hidden fixed bottom-0 inset-x-0 z-30 border-t border-[var(--border)] glass-bottom-nav pb-[env(safe-area-inset-bottom)]"
    >
      <div className="relative grid grid-cols-4">
        {activeIdx >= 0 && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 w-1/4 flex justify-center transition-transform duration-200 ease-[var(--ease-out-expo)]"
            style={{ transform: `translateX(${activeIdx * 100}%)` }}
          >
            <span className="h-[2.5px] w-10 rounded-full bg-[var(--accent)]" />
          </span>
        )}

        <NavLink to="/" end className={linkClass}>
          {({ isActive }) => (
            <>
              <Search size={18} strokeWidth={isActive ? 2.1 : 1.75} aria-hidden="true" />
              <span>{t.navSearch}</span>
            </>
          )}
        </NavLink>

        <NavLink
          to="/planer"
          className={linkClass}
          onTouchStart={() => prefetchRoute('/planer')}
        >
          {({ isActive }) => (
            <>
              <GitBranch size={18} strokeWidth={isActive ? 2.1 : 1.75} aria-hidden="true" />
              <span>{lang === 'hr' ? 'Planer' : 'Builder'}</span>
            </>
          )}
        </NavLink>

        <NavLink
          to="/karta"
          className={linkClass}
          onTouchStart={() => prefetchRoute('/karta')}
        >
          {({ isActive }) => (
            <>
              <MapIcon size={18} strokeWidth={isActive ? 2.1 : 1.75} aria-hidden="true" />
              <span>{t.navMap}</span>
            </>
          )}
        </NavLink>

        <NavLink
          to="/stanje"
          className={linkClass}
          onTouchStart={() => prefetchRoute('/stanje')}
        >
          {({ isActive }) => (
            <>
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
