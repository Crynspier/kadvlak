import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Bike,
  Bus,
  GitBranch,
  Monitor,
  Navigation,
  Route as RouteIcon,
  Star,
  TrainFront,
  X,
} from 'lucide-react';
import { getTrainCancellationInfo } from '../../lib/alerts/alertMatcher';
import { formatHumanDate } from '../../lib/i18n';
import { addDaysToDateStr, formatMinutesHHMM } from '../../lib/transit/calendar';
import { getStationBoard } from '../../lib/transit/position';
import { classifyPunctuality, getPunctualityHex } from '../../lib/transit/punctuality';
import { useApp } from '../context/AppContext';
import { PageSkeleton } from '../components/PageSkeleton';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useSmartBack } from '../hooks/useSmartBack';
import { useWakeLock } from '../hooks/useWakeLock';
import { prefetchRoute } from '../utils/routePrefetch';

export function StationPage() {
  const { stopId = '' } = useParams();
  const {
    lang,
    t,
    theme,
    cvdMode,
    schedule,
    scheduleLoading,
    alerts,
    liveByTrain,
    clock,
    isFavorite,
    toggleFavorite,
  } = useApp();

  const [tab, setTab] = useState<'departures' | 'arrivals'>('departures');
  const [dateStr, setDateStr] = useState(clock.dateStr);
  const prevClockDateRef = useRef(clock.dateStr);
  useEffect(() => {
    if (prevClockDateRef.current !== clock.dateStr) {
      const prev = prevClockDateRef.current;
      prevClockDateRef.current = clock.dateStr;
      setDateStr((cur) => (cur === prev ? clock.dateStr : cur));
    }
  }, [clock.dateStr]);
  const [showPast, setShowPast] = useState(false);
  const [boardMode, setBoardMode] = useState(false);
  const { canGoBack, goBack } = useSmartBack('/');

  // Keep screen awake automatically while platform display board mode is active
  useWakeLock(boardMode);

  useEffect(() => {
    if (!boardMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBoardMode(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [boardMode]);

  const stopIdx = useMemo(() => {
    if (!schedule) return -1;
    return schedule.stops.findIndex((s) => s.id === stopId);
  }, [schedule, stopId]);

  const stop = stopIdx >= 0 && schedule ? schedule.stops[stopIdx] : null;

  useDocumentTitle(
    stop ? `${stop.name} · ${t.stationBoardLink}` : t.stationBoardLink,
  );

  const isToday = dateStr === clock.dateStr;
  const isPastDate = dateStr < clock.dateStr;
  const effectiveNowMin =
    dateStr > clock.dateStr ? -1 : isPastDate ? 9999 : clock.minutesOfDay;

  const board = useMemo(() => {
    if (!schedule || stopIdx < 0) return { departures: [], arrivals: [] };
    return getStationBoard(
      schedule,
      stopIdx,
      dateStr,
      effectiveNowMin,
      alerts,
      isToday ? liveByTrain : undefined,
    );
  }, [schedule, stopIdx, dateStr, effectiveNowMin, alerts, isToday, liveByTrain]);

  const rows = tab === 'departures' ? board.departures : board.arrivals;
  const upcomingRows = useMemo(
    () =>
      isToday
        ? rows.filter(
            (r) => Math.max(r.timeMin, r.estimatedTimeMin) >= clock.minutesOfDay - 10,
          )
        : rows,
    [rows, isToday, clock.minutesOfDay],
  );
  const hasUpcomingToday = isToday && upcomingRows.length > 0;
  const hasPastHidden = hasUpcomingToday && upcomingRows.length < rows.length;
  const visibleRows = !isToday || showPast || !hasUpcomingToday ? rows : upcomingRows;

  const liveCount = useMemo(
    () => rows.filter((r) => r.isLiveConfirmed).length,
    [rows],
  );

  if (scheduleLoading) {
    return <PageSkeleton label={t.loadingSchedule} />;
  }

  if (!stop) {
    return (
      <main className="container-shell py-8 flex flex-col gap-3">
        <button
          type="button"
          onClick={goBack}
          className="inline-flex items-center gap-1.5 text-sm text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer self-start"
        >
          <ArrowLeft size={15} aria-hidden="true" />
          <span>{canGoBack ? (lang === 'hr' ? 'Natrag' : 'Back') : t.navSearch}</span>
        </button>
        <h1 className="text-xl font-bold">
          {lang === 'hr' ? 'Kolodvor nije pronađen' : 'Station not found'}
        </h1>
      </main>
    );
  }

  const tomorrowStr = addDaysToDateStr(clock.dateStr, 1);
  const isDark = theme === 'dark';
  const directionsUrl =
    Number.isFinite(stop.lat) &&
    Number.isFinite(stop.lon) &&
    (stop.lat !== 0 || stop.lon !== 0)
      ? `https://www.google.com/maps/dir/?api=1&destination=${stop.lat.toFixed(6)},${stop.lon.toFixed(6)}`
      : null;

  const getCountdownMinutes = (timeMin: number, estimatedTimeMin: number, hasDelta: boolean): number | null => {
    if (!isToday) return null;
    const targetMin = hasDelta ? estimatedTimeMin : timeMin;
    const diff = targetMin - clock.minutesOfDay;
    if (diff < 0 || diff > 60) return null;
    return diff;
  };

  const formatCountdownLabel = (diff: number): string => {
    if (diff === 0) return lang === 'hr' ? 'sad' : 'now';
    return lang === 'hr' ? `za ${diff} min` : `in ${diff} min`;
  };

  if (boardMode) {
    const boardRows = rows
      .filter((r) => !isToday || Math.max(r.timeMin, r.estimatedTimeMin) >= clock.minutesOfDay - 5)
      .slice(0, 14);
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${stop.name} · ${lang === 'hr' ? 'Zaslon perona' : 'Platform display'}`}
        className="fixed inset-0 z-50 bg-[#0B0E14] text-[#F3F2EE] flex flex-col overflow-hidden"
      >
        <header className="px-4 sm:px-8 py-4 border-b border-white/15 flex flex-wrap items-center justify-between gap-3 bg-[#101520]">
          <div className="min-w-0">
            <div className="text-[11px] uppercase tracking-widest text-[#94A3B8] font-semibold">
              {tab === 'departures'
                ? lang === 'hr'
                  ? 'Odlasci vlakova'
                  : 'Train departures'
                : lang === 'hr'
                  ? 'Dolasci vlakova'
                  : 'Train arrivals'}
              {!isToday && ` · ${formatHumanDate(dateStr, lang)}`}
            </div>
            <h1 className="text-xl sm:text-3xl font-bold truncate">{stop.name}</h1>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            <div className="inline-flex rounded border border-white/15 overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setTab('departures')}
                className={`px-3 py-1.5 font-semibold cursor-pointer ${
                  tab === 'departures' ? 'bg-[#3B82F6] text-white' : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                {t.departures}
              </button>
              <button
                type="button"
                onClick={() => setTab('arrivals')}
                className={`px-3 py-1.5 font-semibold cursor-pointer ${
                  tab === 'arrivals' ? 'bg-[#3B82F6] text-white' : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                {t.arrivals}
              </button>
            </div>

            <span className="mono text-xl sm:text-2xl font-bold text-[#F8FAFC] px-2.5 py-1 rounded bg-white/5 border border-white/10">
              {formatMinutesHHMM(clock.minutesOfDay)}
            </span>

            <button
              type="button"
              onClick={() => setBoardMode(false)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-white/20 text-xs font-semibold text-[#E2E8F0] hover:bg-white/10 cursor-pointer"
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
              <span>{lang === 'hr' ? 'Izlaz' : 'Exit'}</span>
            </button>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-3">
          <div className="grid grid-cols-[72px_78px_1fr_auto] sm:grid-cols-[92px_96px_1fr_140px] gap-3 pb-2 border-b border-white/15 text-[11px] uppercase tracking-wider text-[#94A3B8]">
            <span>{lang === 'hr' ? 'Vrijeme' : 'Time'}</span>
            <span>{lang === 'hr' ? 'Vlak' : 'Train'}</span>
            <span>{tab === 'departures' ? (lang === 'hr' ? 'Odredište' : 'Destination') : (lang === 'hr' ? 'Polazak iz' : 'Origin')}</span>
            <span className="text-right">{lang === 'hr' ? 'Status' : 'Status'}</span>
          </div>

          {boardRows.length === 0 ? (
            <div className="py-12 text-center text-sm text-[#94A3B8]">
              {isToday
                ? lang === 'hr'
                  ? 'Nema nadolazećih vlakova na današnji datum.'
                  : 'No upcoming trains remaining today.'
                : lang === 'hr'
                  ? 'Nema polazaka ni dolazaka na odabrani datum.'
                  : 'No scheduled trains on the selected date.'}
            </div>
          ) : (
            <div className="divide-y divide-white/10">
              {boardRows.map((row) => {
                const hasDelta = row.delayMinutes !== null && row.delayMinutes !== 0;
                const tone = classifyPunctuality(
                  row.delayMinutes,
                  row.isLiveConfirmed,
                  row.hasReplacementBus,
                );
                const statusColor = getPunctualityHex(tone, true, cvdMode);
                const cancelColor = getPunctualityHex('severe_delay', true, cvdMode);
                const urgentColor = getPunctualityHex('minor_delay', true, cvdMode);
                const soonColor = getPunctualityHex('early', true, cvdMode);
                const countdownMin = getCountdownMinutes(
                  row.timeMin,
                  row.estimatedTimeMin,
                  hasDelta,
                );
                const cancelInfo = getTrainCancellationInfo(alerts, row.trainNumber, dateStr);
                return (
                  <Link
                    key={`board-${row.trainNumber}-${row.timeMin}`}
                    to={`/vlak/${encodeURIComponent(row.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
                    onClick={() => setBoardMode(false)}
                    className={`py-3 sm:py-3.5 grid grid-cols-[72px_78px_1fr_auto] sm:grid-cols-[92px_96px_1fr_140px] gap-3 items-center hover:bg-white/5 transition-colors ${
                      cancelInfo ? 'opacity-75' : ''
                    }`}
                  >
                    <div className="flex flex-col leading-tight">
                      <span
                        className={`mono text-lg sm:text-xl font-bold ${
                          cancelInfo ? 'line-through text-[#94A3B8]' : 'text-[#F8FAFC]'
                        }`}
                      >
                        {formatMinutesHHMM(hasDelta ? row.estimatedTimeMin : row.timeMin)}
                      </span>
                      {hasDelta && !cancelInfo && (
                        <span className="mono text-[11px] line-through text-[#64748B]">
                          {formatMinutesHHMM(row.timeMin)}
                        </span>
                      )}
                    </div>

                    <span
                      className={`mono text-xs sm:text-sm font-bold px-2 py-0.5 rounded text-center ${
                        cancelInfo ? 'line-through bg-white/10' : 'bg-white/10 text-[#F8FAFC]'
                      }`}
                      style={cancelInfo ? { color: cancelColor } : undefined}
                    >
                      {row.category} {row.trainNumber}
                    </span>

                    <div className="min-w-0">
                      <div className="text-base sm:text-lg font-semibold text-[#F8FAFC] truncate">
                        {row.counterpartStopName}
                      </div>
                      {(row.confirmedStopName || row.compositionUnit) && (
                        <div className="text-xs text-[#94A3B8] truncate">
                          {row.confirmedStopName
                            ? `${lang === 'hr' ? 'Potvrđeno:' : 'Confirmed:'} ${row.confirmedStopName}`
                            : ''}
                          {row.confirmedStopName && row.compositionUnit ? ' · ' : ''}
                          {row.compositionUnit ? `HŽ ${row.compositionUnit}` : ''}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-col items-end gap-0.5 text-right">
                      {cancelInfo ? (
                        <div className="mono text-xs sm:text-sm font-bold" style={{ color: cancelColor }}>
                          {cancelInfo.replacementTrain
                            ? `${lang === 'hr' ? 'Izostaje' : 'Cancelled'} → ${cancelInfo.replacementTrain}`
                            : lang === 'hr'
                              ? 'Izostaje'
                              : 'Cancelled'}
                        </div>
                      ) : (
                        <>
                          <div className="mono text-xs sm:text-sm font-bold" style={{ color: statusColor }}>
                            {row.hasReplacementBus
                              ? 'BUS'
                              : row.isLiveConfirmed && row.delayMinutes !== null
                                ? row.delayMinutes === 0
                                  ? lang === 'hr'
                                    ? 'Na vrijeme'
                                    : 'On time'
                                  : row.delayMinutes > 0
                                    ? `+${row.delayMinutes} min`
                                    : `${row.delayMinutes} min`
                                : row.delayMinutes
                                  ? `+${row.delayMinutes} min`
                                  : <span className="text-[#64748B] font-normal">{t.scheduled}</span>}
                          </div>
                          {countdownMin !== null && (
                            <span
                              className="mono text-[11px] font-semibold"
                              style={{
                                color:
                                  countdownMin <= 10
                                    ? urgentColor
                                    : countdownMin <= 30
                                      ? soonColor
                                      : '#94A3B8',
                              }}
                            >
                              {formatCountdownLabel(countdownMin)}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={goBack}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
        >
          <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{canGoBack ? (lang === 'hr' ? 'Natrag' : 'Back') : t.navSearch}</span>
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setBoardMode(true)}
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
            title={lang === 'hr' ? 'Otvori pregledni zaslon perona' : 'Open platform display board'}
          >
            <Monitor size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{lang === 'hr' ? 'Zaslon perona' : 'Board view'}</span>
          </button>
          <button
            type="button"
            onClick={() =>
              toggleFavorite({
                id: `station:${stop.id}`,
                type: 'station',
                label: stop.name,
                url: `/kolodvor/${encodeURIComponent(stop.id)}`,
              })
            }
            aria-pressed={isFavorite(`station:${stop.id}`)}
            aria-label={
              isFavorite(`station:${stop.id}`)
                ? lang === 'hr'
                  ? 'Ukloni kolodvor iz spremljenih'
                  : 'Remove station from saved'
                : lang === 'hr'
                  ? 'Spremi kolodvor'
                  : 'Save station'
            }
            title={
              isFavorite(`station:${stop.id}`)
                ? lang === 'hr'
                  ? 'Ukloni kolodvor iz spremljenih'
                  : 'Remove station from saved'
                : lang === 'hr'
                  ? 'Spremi kolodvor'
                  : 'Save station'
            }
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            <Star
              size={14}
              strokeWidth={1.75}
              className={
                isFavorite(`station:${stop.id}`) ? 'text-[var(--status-warn)] fill-current' : ''
              }
              aria-hidden="true"
            />
            <span className="hidden sm:inline">
              {isFavorite(`station:${stop.id}`)
                ? lang === 'hr'
                  ? 'Spremljeno'
                  : 'Saved'
                : lang === 'hr'
                  ? 'Spremi'
                  : 'Save'}
            </span>
          </button>
          <Link
            to={`/relacija?from=${encodeURIComponent(stop.id)}&date=${encodeURIComponent(dateStr)}`}
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            <RouteIcon size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{lang === 'hr' ? 'Planiraj put' : 'Plan trip'}</span>
          </Link>
          <Link
            to={`/planer?from=${encodeURIComponent(stop.id)}&date=${encodeURIComponent(dateStr)}`}
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            <GitBranch size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="hidden sm:inline">{lang === 'hr' ? 'Složi po karti' : 'Map builder'}</span>
          </Link>
        </div>
      </div>

      {/* Station Header */}
      <div className="flex flex-wrap items-end justify-between gap-3 pb-4 border-b border-[var(--border)]">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold text-[var(--fg)]">{stop.name}</h1>
            {directionsUrl && (
              <a
                href={directionsUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={
                  lang === 'hr'
                    ? `Otvori navigaciju do kolodvora ${stop.name} u Google Maps`
                    : `Open directions to ${stop.name} station in Google Maps`
                }
                aria-label={
                  lang === 'hr'
                    ? `Upute do kolodvora ${stop.name}`
                    : `Directions to ${stop.name} station`
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] text-xs font-semibold hover:bg-[var(--accent)]/15 transition-colors"
              >
                <Navigation size={12} strokeWidth={2} aria-hidden="true" />
                <span>{lang === 'hr' ? 'Upute' : 'Directions'}</span>
              </a>
            )}
          </div>
          <p className="text-xs text-[var(--fg-muted)] mt-0.5">
            {formatHumanDate(dateStr, lang)} ·{' '}
            <span className="mono">{board.departures.length}</span> {t.departures.toLowerCase()} ·{' '}
            <span className="mono">{board.arrivals.length}</span> {t.arrivals.toLowerCase()}
            {isToday && liveCount > 0 && (
              <>
                {' · '}
                <span className="text-[var(--status-ok)] font-medium">
                  <span className="mono">{liveCount}</span>{' '}
                  {lang === 'hr' ? 'uživo potvrđeno' : 'confirmed live'}
                </span>
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setDateStr(clock.dateStr)}
            className={`min-h-[34px] px-2.5 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
              dateStr === clock.dateStr
                ? 'border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)]'
                : 'border-transparent text-[var(--fg-muted)]'
            }`}
          >
            {t.today}
          </button>
          <button
            type="button"
            onClick={() => setDateStr(tomorrowStr)}
            className={`min-h-[34px] px-2.5 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
              dateStr === tomorrowStr
                ? 'border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)]'
                : 'border-transparent text-[var(--fg-muted)]'
            }`}
          >
            {t.tomorrow}
          </button>
          <input
            id="station-board-date"
            name="date"
            type="date"
            value={dateStr}
            onChange={(e) => {
              if (e.target.value) setDateStr(e.target.value);
            }}
            onClick={(e) => {
              try {
                e.currentTarget.showPicker?.();
              } catch {
                // Ignore browsers without showPicker
              }
            }}
            aria-label={lang === 'hr' ? 'Datum reda vožnje' : 'Timetable date'}
            className="field-input !w-auto !min-h-[34px] mono text-xs cursor-pointer"
          />
        </div>
      </div>

      {/* Departures / Arrivals Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--border)]">
        <div
          role="tablist"
          className="segmented-tabs"
          data-index={tab === 'departures' ? 0 : 1}
        >
          <span className="segmented-thumb" aria-hidden="true" />
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'departures'}
            onClick={() => setTab('departures')}
            className={`relative z-10 px-3.5 py-1.5 text-sm font-semibold cursor-pointer transition-colors ${
              tab === 'departures'
                ? 'text-[var(--accent-fg)]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            {t.departures}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'arrivals'}
            onClick={() => setTab('arrivals')}
            className={`relative z-10 px-3.5 py-1.5 text-sm font-semibold cursor-pointer transition-colors ${
              tab === 'arrivals'
                ? 'text-[var(--accent-fg)]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            {t.arrivals}
          </button>
        </div>

        {hasPastHidden && (
          <button
            type="button"
            onClick={() => setShowPast((p) => !p)}
            className="text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] py-1.5 cursor-pointer transition-colors"
          >
            {showPast
              ? lang === 'hr'
                ? 'Sakrij prošle'
                : 'Hide earlier'
              : lang === 'hr'
                ? 'Prikaži cijeli dan'
                : 'Show full day'}
          </button>
        )}
      </div>

      {/* Timetable Rows */}
      {visibleRows.length === 0 ? (
        <div key={`${tab}-empty`} className="card-reveal py-8 text-sm text-[var(--fg-muted)]">
          {lang === 'hr'
            ? 'Nema polazaka ili dolazaka na odabrani datum.'
            : 'No departures or arrivals on the selected date.'}
        </div>
      ) : (
        <div key={tab} className="card-reveal flex flex-col">
          {visibleRows.map((row) => {
            const effectiveMin = Math.max(row.timeMin, row.estimatedTimeMin);
            const passed = isPastDate || (isToday && effectiveMin < clock.minutesOfDay);
            const hasDelta = row.delayMinutes !== null && row.delayMinutes !== 0;
            const tone = classifyPunctuality(
              row.delayMinutes,
              row.isLiveConfirmed,
              row.hasReplacementBus,
            );
            const toneColor = getPunctualityHex(tone, isDark, cvdMode);
            const countdownMin = !passed
              ? getCountdownMinutes(row.timeMin, row.estimatedTimeMin, hasDelta)
              : null;
            const cancelInfo = getTrainCancellationInfo(alerts, row.trainNumber, dateStr);

            return (
              <Link
                key={`${row.trainNumber}-${row.timeMin}`}
                to={`/vlak/${encodeURIComponent(row.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
                onPointerEnter={() => prefetchRoute('/vlak')}
                onTouchStart={() => prefetchRoute('/vlak')}
                className={`hairline-row cv-auto py-3 px-1.5 grid grid-cols-[58px_72px_1fr_auto] gap-2.5 sm:gap-3 items-center hover:bg-[var(--surface-subtle)] transition-colors ${
                  cancelInfo ? 'opacity-80' : ''
                }`}
              >
                <div className="flex flex-col leading-tight">
                  <span
                    className={`mono text-base font-bold ${
                      cancelInfo
                        ? 'line-through text-[var(--fg-subtle)]'
                        : passed
                          ? 'text-[var(--fg-subtle)]'
                          : 'text-[var(--fg)]'
                    }`}
                  >
                    {formatMinutesHHMM(hasDelta ? row.estimatedTimeMin : row.timeMin)}
                  </span>
                  {hasDelta && !cancelInfo && (
                    <span className="mono text-[11px] line-through text-[var(--fg-subtle)]">
                      {formatMinutesHHMM(row.timeMin)}
                    </span>
                  )}
                </div>

                <span
                  className={`mono text-xs font-semibold px-1.5 py-0.5 rounded border text-center ${
                    cancelInfo
                      ? 'bg-[var(--status-danger-soft)] border-[var(--status-danger)]/40 text-[var(--status-danger)] line-through'
                      : 'bg-[var(--surface)] border-[var(--border)] text-[var(--fg)]'
                  }`}
                >
                  {row.category} {row.trainNumber}
                </span>

                <div className="min-w-0">
                  <div
                    className={`text-sm font-medium truncate ${
                      passed || cancelInfo ? 'text-[var(--fg-subtle)]' : 'text-[var(--fg)]'
                    }`}
                  >
                    {tab === 'departures' ? `→ ${row.counterpartStopName}` : `← ${row.counterpartStopName}`}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-[var(--fg-subtle)] mt-0.5 min-w-0">
                    {row.lowFloor && (
                      <span title={t.lowFloorYes} className="inline-flex text-[var(--status-ok)] shrink-0">
                        <TrainFront size={12} strokeWidth={1.75} aria-label={t.lowFloorYes} />
                      </span>
                    )}
                    {row.bikesAllowed && (
                      <span title={t.bikesYes} className="inline-flex shrink-0">
                        <Bike size={12} strokeWidth={1.75} aria-label={t.bikesYes} />
                      </span>
                    )}
                    <span className="truncate">
                      {row.confirmedStopName
                        ? `${lang === 'hr' ? 'Potvrđeno:' : 'Confirmed:'} ${row.confirmedStopName}${row.compositionUnit ? ` · HŽ ${row.compositionUnit}` : ''}`
                        : row.compositionUnit
                          ? `HŽ ${row.compositionUnit} · ${row.routeName}`
                          : row.routeName}
                    </span>
                  </div>
                </div>

                <div className="flex flex-col items-end gap-1 text-right shrink-0">
                  {cancelInfo ? (
                    <span className="mono text-xs font-semibold px-1.5 py-0.5 rounded bg-[var(--status-danger-soft)] text-[var(--status-danger)]">
                      {cancelInfo.replacementTrain
                        ? `${lang === 'hr' ? 'Izostaje' : 'Cancelled'} → ${cancelInfo.replacementTrain}`
                        : lang === 'hr'
                          ? 'Izostaje'
                          : 'Cancelled'}
                    </span>
                  ) : (
                    <>
                      <div>
                        {row.hasReplacementBus ? (
                          <span className="inline-flex items-center gap-1 mono text-xs font-semibold text-[var(--status-warn)]">
                            <Bus size={13} strokeWidth={2} aria-hidden="true" />
                            BUS
                          </span>
                        ) : row.isLiveConfirmed && row.delayMinutes !== null ? (
                          <span
                            className="mono text-xs font-semibold px-1.5 py-0.5 rounded"
                            style={{
                              color: toneColor,
                              backgroundColor: `${toneColor}1F`,
                            }}
                          >
                            {row.delayMinutes === 0
                              ? '✓ 0m'
                              : row.delayMinutes > 0
                                ? `+${row.delayMinutes}m`
                                : `${row.delayMinutes}m`}
                          </span>
                        ) : row.delayMinutes ? (
                          <span className="mono text-xs font-semibold text-[var(--status-danger)]">
                            +{row.delayMinutes}m
                          </span>
                        ) : (
                          <span className="text-xs text-[var(--fg-subtle)]">{t.scheduled}</span>
                        )}
                      </div>
                      {countdownMin !== null && (
                        <span
                          className={`mono text-[11px] font-semibold leading-tight ${
                            countdownMin <= 10
                              ? 'px-1.5 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)]'
                              : countdownMin <= 30
                                ? 'px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-text)]'
                                : 'text-[var(--fg-muted)] font-medium'
                          }`}
                        >
                          {formatCountdownLabel(countdownMin)}
                        </span>
                      )}
                    </>
                  )}
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </main>
  );
}
