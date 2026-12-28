import { useEffect, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import {
  AlertTriangle,
  GitBranch,
  Info,
  Map as MapIcon,
  RefreshCw,
  Search,
  SlidersHorizontal,
  WifiOff,
} from 'lucide-react';
import { formatRelativeAge, formatRelativeMinutes } from '../../lib/i18n';
import { useApp } from '../context/AppContext';
import { prefetchRoute } from '../utils/routePrefetch';
import { SettingsModal } from './SettingsModal';

export function TopBar() {
  const {
    lang,
    setLang,
    t,
    currentAlerts,
    alertsUpdatedAt,
    liveUpdatedAt,
    isOffline,
    refreshing,
    refreshCooldownSec,
    refreshError,
    manualRefresh,
  } = useApp();

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [settingsOpen, setSettingsOpen] = useState(false);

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

  const liveAgeMs = liveUpdatedAt ? Math.max(0, nowMs - new Date(liveUpdatedAt).getTime()) : null;
  const isLiveStale = !isOffline && liveAgeMs !== null && liveAgeMs >= 3 * 60_000;
  const isLiveVeryStale = !isOffline && liveAgeMs !== null && liveAgeMs >= 6 * 60_000;
  const freshnessDotColor = isOffline
    ? 'var(--status-warn)'
    : isLiveStale
      ? 'var(--status-warn)'
      : liveUpdatedAt
        ? 'var(--status-ok)'
        : 'var(--fg-subtle)';

  const compactAgeLabel = (() => {
    if (refreshCooldownSec > 0) return `${refreshCooldownSec}s`;
    if (!latestUpdatedAt) return '—';
    const sec = Math.max(0, Math.floor((nowMs - new Date(latestUpdatedAt).getTime()) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    return `${Math.floor(min / 60)}h`;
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
      <NavLink
        to="/planer"
        className={navLinkClass}
        onPointerEnter={() => prefetchRoute('/planer')}
        onTouchStart={() => prefetchRoute('/planer')}
      >
        <GitBranch size={15} strokeWidth={1.75} aria-hidden="true" />
        <span>{lang === 'hr' ? 'Planer' : 'Builder'}</span>
      </NavLink>
      <NavLink
        to="/karta"
        className={navLinkClass}
        onPointerEnter={() => prefetchRoute('/karta')}
        onTouchStart={() => prefetchRoute('/karta')}
      >
        <MapIcon size={15} strokeWidth={1.75} aria-hidden="true" />
        <span>{t.navMap}</span>
      </NavLink>
      <NavLink
        to="/stanje"
        className={navLinkClass}
        onPointerEnter={() => prefetchRoute('/stanje')}
        onTouchStart={() => prefetchRoute('/stanje')}
      >
        <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
        <span>{t.navStatus}</span>
        {currentAlerts.length > 0 && (
          <span className="mono text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
            {currentAlerts.length}
          </span>
        )}
      </NavLink>
    </>
  );

  return (
    <header data-nosnippet className="sticky top-0 z-30 border-b border-[var(--border)] glass-bar">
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
            className="btn-ghost !min-h-[36px] !px-2 sm:!px-2.5 text-xs"
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                !isOffline && !isLiveStale && liveUpdatedAt ? 'live-dot-pulse' : ''
              }`}
              style={{ backgroundColor: freshnessDotColor, color: freshnessDotColor }}
              aria-hidden="true"
            />
            <RefreshCw
              size={13}
              strokeWidth={1.75}
              className={refreshing ? 'animate-spin' : ''}
              aria-hidden="true"
            />
            <span className="mono text-[11px] sm:text-xs font-medium text-[var(--fg-muted)] text-right">
              <span className="md:hidden inline-block min-w-[3ch]">{compactAgeLabel}</span>
              <span className="hidden md:inline-block min-w-[7ch]">
                {refreshCooldownSec > 0
                  ? `${refreshCooldownSec}s`
                  : formatRelativeAge(latestUpdatedAt, lang, nowMs)}
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={() => setLang(lang === 'hr' ? 'en' : 'hr')}
            className="hidden sm:inline-flex btn-ghost !min-h-[36px] !px-2.5 mono text-xs font-semibold"
            aria-label={lang === 'hr' ? 'Switch to English' : 'Prebaci na hrvatski'}
          >
            {lang === 'hr' ? 'EN' : 'HR'}
          </button>

          <Link
            to="/o-aplikaciji"
            onPointerEnter={() => prefetchRoute('/o-aplikaciji')}
            className="btn-ghost !min-h-[36px] !px-2.5"
            aria-label={lang === 'hr' ? 'O aplikaciji i pravna napomena' : 'About & legal disclaimer'}
            title={lang === 'hr' ? 'O aplikaciji i pravna napomena' : 'About & legal disclaimer'}
          >
            <Info size={15} strokeWidth={1.75} aria-hidden="true" />
          </Link>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="btn-ghost !min-h-[36px] !px-2.5"
            aria-label={lang === 'hr' ? 'Postavke i izgled' : 'Settings & appearance'}
            title={lang === 'hr' ? 'Postavke i izgled' : 'Settings & appearance'}
          >
            <SlidersHorizontal size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      {isOffline && (
        <div className="border-t border-[var(--border)] bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
          <div className="container-shell py-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-medium">
            <WifiOff size={14} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
            <span>{t.offlineBanner}</span>
            {liveUpdatedAt && (
              <span className="mono opacity-90">
                ·{' '}
                {lang === 'hr'
                  ? `zadnje stanje uživo: ${formatRelativeAge(liveUpdatedAt, lang, nowMs)}`
                  : `last live update: ${formatRelativeAge(liveUpdatedAt, lang, nowMs)}`}
              </span>
            )}
          </div>
        </div>
      )}

      {isLiveVeryStale && !refreshError && (
        <div className="border-t border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--fg-muted)]">
          <div className="container-shell py-1 flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5">
              <span
                className="w-1.5 h-1.5 rounded-full bg-[var(--status-warn)] shrink-0"
                aria-hidden="true"
              />
              <span>
                {lang === 'hr'
                  ? `Podaci uživo stariji su od 6 min (${formatRelativeAge(liveUpdatedAt, lang, nowMs)}).`
                  : `Live train data is over 6 min old (${formatRelativeAge(liveUpdatedAt, lang, nowMs)}).`}
              </span>
            </span>
            <button
              type="button"
              onClick={manualRefresh}
              disabled={refreshing || refreshCooldownSec > 0}
              className="mono font-semibold text-[var(--accent-text)] hover:underline cursor-pointer disabled:opacity-50"
            >
              {lang === 'hr' ? 'Osvježi' : 'Refresh'}
            </button>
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
