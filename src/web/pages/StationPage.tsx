import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Bike, Bus, Route as RouteIcon, Star, TrainFront } from 'lucide-react';
import { formatHumanDate } from '../../lib/i18n';
import { addDaysToDateStr, formatMinutesHHMM } from '../../lib/transit/calendar';
import { getStationBoard } from '../../lib/transit/position';
import { useApp } from '../context/AppContext';

export function StationPage() {
  const { stopId = '' } = useParams();
  const { lang, t, schedule, scheduleLoading, alerts, clock, isFavorite, toggleFavorite } = useApp();

  const [tab, setTab] = useState<'departures' | 'arrivals'>('departures');
  const [dateStr, setDateStr] = useState(clock.dateStr);
  const [showPast, setShowPast] = useState(false);

  const stopIdx = useMemo(() => {
    if (!schedule) return -1;
    return schedule.stops.findIndex((s) => s.id === stopId);
  }, [schedule, stopId]);

  const stop = stopIdx >= 0 && schedule ? schedule.stops[stopIdx] : null;

  const isToday = dateStr === clock.dateStr;
  const isPastDate = dateStr < clock.dateStr;
  const effectiveNowMin =
    dateStr > clock.dateStr ? -1 : isPastDate ? 9999 : clock.minutesOfDay;

  const board = useMemo(() => {
    if (!schedule || stopIdx < 0) return { departures: [], arrivals: [] };
    return getStationBoard(schedule, stopIdx, dateStr, effectiveNowMin, alerts);
  }, [schedule, stopIdx, dateStr, effectiveNowMin, alerts]);

  const rows = tab === 'departures' ? board.departures : board.arrivals;
  const visibleRows = useMemo(() => {
    if (!isToday || showPast) return rows;
    const upcoming = rows.filter((r) => r.timeMin >= clock.minutesOfDay - 10);
    return upcoming.length > 0 ? upcoming : rows;
  }, [rows, isToday, showPast, clock.minutesOfDay]);

  if (scheduleLoading) {
    return (
      <main className="container-shell py-8 text-sm text-[var(--fg-muted)]">
        {t.loadingSchedule}
      </main>
    );
  }

  if (!stop) {
    return (
      <main className="container-shell py-8 flex flex-col gap-3">
        <Link to="/" className="inline-flex items-center gap-1.5 text-sm text-[var(--fg-muted)]">
          <ArrowLeft size={15} />
          {t.navSearch}
        </Link>
        <h1 className="text-xl font-bold">
          {lang === 'hr' ? 'Kolodvor nije pronađen' : 'Station not found'}
        </h1>
      </main>
    );
  }

  const tomorrowStr = addDaysToDateStr(clock.dateStr, 1);

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
        >
          <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{t.navSearch}</span>
        </Link>

        <div className="flex items-center gap-2">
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
            <span>
              {isFavorite(`station:${stop.id}`)
                ? lang === 'hr'
                  ? 'Spremljeno'
                  : 'Saved'
                : lang === 'hr'
                  ? 'Spremi kolodvor'
                  : 'Save station'}
            </span>
          </button>
          <Link
            to={`/relacija?from=${encodeURIComponent(stop.id)}&date=${encodeURIComponent(dateStr)}`}
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            <RouteIcon size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{lang === 'hr' ? 'Planiraj put odavde' : 'Plan trip from here'}</span>
          </Link>
        </div>
      </div>

      {/* Station Header */}
      <div className="flex flex-wrap items-end justify-between gap-3 pb-4 border-b border-[var(--border)]">
        <div>
          <h1 className="text-2xl font-bold text-[var(--fg)]">{stop.name}</h1>
          <p className="text-xs text-[var(--fg-muted)] mt-0.5">
            {formatHumanDate(dateStr, lang)} ·{' '}
            <span className="mono">{board.departures.length}</span> {t.departures.toLowerCase()} ·{' '}
            <span className="mono">{board.arrivals.length}</span> {t.arrivals.toLowerCase()}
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
            onChange={(e) => setDateStr(e.target.value)}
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
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]">
        <div role="tablist" className="flex items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'departures'}
            onClick={() => setTab('departures')}
            className={`px-3.5 py-2 text-sm font-semibold border-b-2 -mb-px cursor-pointer ${
              tab === 'departures'
                ? 'border-[var(--accent)] text-[var(--fg)]'
                : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            {t.departures}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'arrivals'}
            onClick={() => setTab('arrivals')}
            className={`px-3.5 py-2 text-sm font-semibold border-b-2 -mb-px cursor-pointer ${
              tab === 'arrivals'
                ? 'border-[var(--accent)] text-[var(--fg)]'
                : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            {t.arrivals}
          </button>
        </div>

        {isToday && (
          <button
            type="button"
            onClick={() => setShowPast((p) => !p)}
            className="text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] py-2 cursor-pointer"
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
        <div className="py-8 text-sm text-[var(--fg-muted)]">
          {lang === 'hr'
            ? 'Nema polazaka ili dolazaka na odabrani datum.'
            : 'No departures or arrivals on the selected date.'}
        </div>
      ) : (
        <div className="flex flex-col">
          {visibleRows.map((row) => {
            const passed = isPastDate || (isToday && row.timeMin < clock.minutesOfDay);
            return (
              <Link
                key={`${row.trainNumber}-${row.timeMin}`}
                to={`/vlak/${encodeURIComponent(row.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
                className="hairline-row py-3 px-1.5 grid grid-cols-[62px_74px_1fr_auto] gap-3 items-center hover:bg-[var(--surface-subtle)] transition-colors"
              >
                <span
                  className={`mono text-base font-bold ${
                    passed ? 'text-[var(--fg-subtle)]' : 'text-[var(--fg)]'
                  }`}
                >
                  {formatMinutesHHMM(row.timeMin)}
                </span>

                <span className="mono text-xs font-semibold px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] text-center text-[var(--fg)]">
                  {row.category} {row.trainNumber}
                </span>

                <div className="min-w-0">
                  <div
                    className={`text-sm font-medium truncate ${
                      passed ? 'text-[var(--fg-subtle)]' : 'text-[var(--fg)]'
                    }`}
                  >
                    {tab === 'departures' ? `→ ${row.counterpartStopName}` : `← ${row.counterpartStopName}`}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-[var(--fg-subtle)] mt-0.5">
                    {row.lowFloor && (
                      <span title={t.lowFloorYes} className="inline-flex text-[var(--status-ok)]">
                        <TrainFront size={12} strokeWidth={1.75} aria-label={t.lowFloorYes} />
                      </span>
                    )}
                    {row.bikesAllowed && (
                      <span title={t.bikesYes} className="inline-flex">
                        <Bike size={12} strokeWidth={1.75} aria-label={t.bikesYes} />
                      </span>
                    )}
                    <span className="truncate">{row.routeName}</span>
                  </div>
                </div>

                <div className="text-right shrink-0">
                  {row.hasReplacementBus ? (
                    <span className="inline-flex items-center gap-1 mono text-xs font-semibold text-[var(--status-warn)]">
                      <Bus size={13} strokeWidth={2} aria-hidden="true" />
                      BUS
                    </span>
                  ) : row.delayMinutes ? (
                    <span className="mono text-xs font-semibold text-[var(--status-danger)]">
                      +{row.delayMinutes} min
                    </span>
                  ) : (
                    <span className="text-xs text-[var(--fg-subtle)]">{t.scheduled}</span>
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
