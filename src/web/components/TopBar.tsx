import { useEffect, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import {
  AlertTriangle,
  Info,
  Map as MapIcon,
  Moon,
  RefreshCw,
  Search,
  Sun,
  WifiOff,
} from 'lucide-react';
import { formatRelativeAge, formatRelativeMinutes } from '../../lib/i18n';
import { useApp } from '../context/AppContext';

export function TopBar() {
  const {
    lang,
    setLang,
    t,
    theme,
    toggleTheme,
    alerts,
    alertsUpdatedAt,
    liveUpdatedAt,
    isOffline,
    refreshing,
    refreshCooldownSec,
    refreshError,
    manualRefresh,
  } = useApp();

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') tick();
    }, 5000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    setNowMs(Date.now());
  }, [liveUpdatedAt, alertsUpdatedAt]);

  const latestUpdatedAt = (() => {
    if (!liveUpdatedAt) return alertsUpdatedAt;
    if (!alertsUpdatedAt) return liveUpdatedAt;
    return new Date(liveUpdatedAt).getTime() >= new Date(alertsUpdatedAt).getTime()
      ? liveUpdatedAt
      : alertsUpdatedAt;
  })();

  const refreshTooltip = refreshError
    ? refreshError
    : lang === 'hr'
      ? `${t.refresh} · Vlakovi uživo: ${formatRelativeAge(liveUpdatedAt, lang, nowMs)} · Obavijesti: ${formatRelativeMinutes(alertsUpdatedAt, lang)}`
      : `${t.refresh} · Live trains: ${formatRelativeAge(liveUpdatedAt, lang, nowMs)} · Notices: ${formatRelativeMinutes(alertsUpdatedAt, lang)}`;

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    `inline-flex items-center justify-center gap-1.5 min-h-[40px] px-2.5 text-sm font-medium border-b-2 transition-colors ${
      isActive
        ? 'border-[var(--accent)] text-[var(--fg)]'
        : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
    }`;

  const navItems = (
    <>
      <NavLink to="/" end className={navLinkClass}>
        <Search size={15} strokeWidth={1.75} aria-hidden="true" />
        <span>{t.navSearch}</span>
      </NavLink>
      <NavLink to="/karta" className={navLinkClass}>
        <MapIcon size={15} strokeWidth={1.75} aria-hidden="true" />
        <span>{t.navMap}</span>
      </NavLink>
      <NavLink to="/stanje" className={navLinkClass}>
        <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
        <span>{t.navStatus}</span>
        {alerts.length > 0 && (
          <span className="mono text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
            {alerts.length}
          </span>
        )}
      </NavLink>
    </>
  );

  return (
    <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--bg)]">
      <div className="container-shell flex items-center justify-between gap-2 h-14">
        <div className="flex items-center gap-6 min-w-0">
          <Link
            to="/"
            className="inline-flex items-center gap-2 font-bold text-base tracking-tight text-[var(--fg)] shrink-0"
          >
            <svg width="20" height="20" viewBox="0 0 64 64" fill="none" aria-hidden="true">
              <path
                d="M10 52L54 12"
                stroke="var(--border-strong)"
                strokeWidth="6"
                strokeLinecap="round"
              />
              <path
                d="M10 52L39 25.5"
                stroke="var(--accent)"
                strokeWidth="6.5"
                strokeLinecap="round"
              />
              <circle cx="39" cy="25.5" r="7.5" fill="var(--accent-text)" />
            </svg>
            <span>Kadvlak</span>
          </Link>

          <nav aria-label="Glavna navigacija" className="hidden sm:flex items-center gap-2">
            {navItems}
          </nav>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={manualRefresh}
            disabled={refreshing || refreshCooldownSec > 0}
            title={refreshTooltip}
            aria-label={t.refresh}
            className="btn-ghost !min-h-[36px] !px-2.5 text-xs"
          >
            <RefreshCw
              size={14}
              strokeWidth={1.75}
              className={refreshing ? 'animate-spin' : ''}
              aria-hidden="true"
            />
            <span className="hidden md:inline mono">
              {refreshCooldownSec > 0
                ? `${refreshCooldownSec}s`
                : formatRelativeAge(latestUpdatedAt, lang, nowMs)}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setLang(lang === 'hr' ? 'en' : 'hr')}
            className="btn-ghost !min-h-[36px] !px-2.5 mono text-xs font-semibold"
            aria-label={lang === 'hr' ? 'Switch to English' : 'Prebaci na hrvatski'}
          >
            {lang === 'hr' ? 'EN' : 'HR'}
          </button>

          <Link
            to="/o-aplikaciji"
            className="btn-ghost !min-h-[36px] !px-2.5"
            aria-label={lang === 'hr' ? 'O aplikaciji i pravna napomena' : 'About & legal disclaimer'}
            title={lang === 'hr' ? 'O aplikaciji i pravna napomena' : 'About & legal disclaimer'}
          >
            <Info size={15} strokeWidth={1.75} aria-hidden="true" />
          </Link>

          <button
            type="button"
            onClick={toggleTheme}
            className="btn-ghost !min-h-[36px] !px-2.5"
            aria-label={theme === 'dark' ? t.lightMode : t.darkMode}
            title={theme === 'dark' ? t.lightMode : t.darkMode}
          >
            {theme === 'dark' ? (
              <Sun size={15} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Moon size={15} strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Mobile dedicated navigation strip — zero overlap at 320px..639px */}
      <nav
        aria-label="Mobilna navigacija"
        className="sm:hidden border-t border-[var(--border)] grid grid-cols-3"
      >
        {navItems}
      </nav>

      {isOffline && (
        <div className="border-t border-[var(--border)] bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
          <div className="container-shell py-1.5 flex items-center gap-2 text-xs font-medium">
            <WifiOff size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{t.offlineBanner}</span>
          </div>
        </div>
      )}

      {refreshError && (
        <div className="border-t border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)]">
          <div className="container-shell py-1 text-xs">{refreshError}</div>
        </div>
      )}
    </header>
  );
}
