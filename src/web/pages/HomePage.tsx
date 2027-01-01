import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Compass,
  History,
  MapPin,
  ScanLine,
  Search,
  Star,
  TrainFront,
  X,
} from 'lucide-react';
import { formatHumanDate } from '../../lib/i18n';
import {
  addDaysToDateStr,
  formatMinutesHHMM,
  getZagrebExactMinutes,
} from '../../lib/transit/calendar';
import {
  applyHoldPinsToActiveTrains,
  computeActiveHoldPinsByTrain,
} from '../../lib/transit/crossings';
import { detectLikelyOnboardTrains } from '../../lib/transit/crowdGps';
import { splitRailAndBusForSlice } from '../../lib/transit/geometry';
import { computeTrainSnapshot, getAllActiveTrains } from '../../lib/transit/position';
import { classifyPunctuality, getPunctualityHex } from '../../lib/transit/punctuality';
import { findJourneys, haversineKm, matchAlertsForTrip } from '../../lib/transit/raptor';
import {
  loadTripLog,
  removeTripLogEntry,
  type SavedRide,
} from '../../lib/transit/tripLog';
import type { BusBoardingPoint } from '../../lib/transit/types';
import { RailMap, type MapRouteStop } from '../components/LazyRailMap';
import { StationAutocomplete } from '../components/StationAutocomplete';
import { useApp } from '../context/AppContext';
import { lazyWithRetry } from '../utils/lazyWithRetry';
import { prefetchRoute } from '../utils/routePrefetch';

const TicketScannerModal = lazyWithRetry(() => import('../components/TicketScannerModal'));

export function HomePage() {
  const {
    lang,
    t,
    theme,
    cvdMode,
    schedule,
    railNetwork,
    railSegments,
    scheduleLoading,
    scheduleError,
    alerts,
    currentAlerts,
    alertsLoading,
    alertsUpdatedAt,
    liveByTrain,
    learnedProfiles,
    clock,
    userLocation,
    nearestStops,
    locating,
    locationError,
    requestLocation,
    recentSearches,
    addRecentSearch,
    removeRecentSearch,
    clearRecentSearches,
    favorites,
    removeFavorite,
    onboard,
  } = useApp();

  const navigate = useNavigate();

  const [mode, setMode] = useState<'route' | 'train'>('route');
  const [fromIdx, setFromIdx] = useState<number | null>(null);
  const [toIdx, setToIdx] = useState<number | null>(null);
  const [trainQuery, setTrainQuery] = useState('');
  const [dateStr, setDateStr] = useState(clock.dateStr);
  const prevClockDateRef = useRef(clock.dateStr);
  useEffect(() => {
    if (prevClockDateRef.current !== clock.dateStr) {
      const prev = prevClockDateRef.current;
      prevClockDateRef.current = clock.dateStr;
      // If user left the tab open overnight on "Today", automatically roll to the new date
      setDateStr((cur) => (cur === prev ? clock.dateStr : cur));
    }
  }, [clock.dateStr]);
  const [selectedMapTrainNum, setSelectedMapTrainNum] = useState<string | null>(null);
  const [validationMsg, setValidationMsg] = useState<string | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [swapTurns, setSwapTurns] = useState(0);
  const [trainDetectRequested, setTrainDetectRequested] = useState(false);
  const [tripLog, setTripLog] = useState<SavedRide[]>(() => loadTripLog());
  const [liveExactMin, setLiveExactMin] = useState<number>(() => getZagrebExactMinutes());

  const hasAnyPassengerGps = useMemo(
    () => Object.values(liveByTrain).some((v) => Boolean(v.passengerGps)),
    [liveByTrain],
  );
  const needsLiveTicker = Boolean(selectedMapTrainNum || hasAnyPassengerGps);

  useEffect(() => {
    if (!needsLiveTicker) return;
    setLiveExactMin(getZagrebExactMinutes());
    const tick = () => {
      if (!document.hidden) setLiveExactMin(getZagrebExactMinutes());
    };
    const id = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [needsLiveTicker, clock.minutesOfDay]);

  const stops = schedule?.stops ?? [];
  const effectiveNowMin = needsLiveTicker ? liveExactMin : clock.minutesOfDay;

  // Next 2 live departures for each saved favorite route (zero extra API calls; inspired by quick-commuter boards)
  const favoriteRouteNextMap = useMemo(() => {
    const map = new Map<string, Array<{ depLabel: string; delayMin: number | null; trainNumber: string }>>();
    if (!schedule || favorites.length === 0) return map;
    const stopIdxById = new Map<string, number>();
    schedule.stops.forEach((s, i) => stopIdxById.set(s.id, i));

    let computed = 0;
    for (const fav of favorites) {
      if (fav.type !== 'route' || computed >= 4) continue;
      const qIdx = fav.url.indexOf('?');
      if (qIdx < 0) continue;
      const params = new URLSearchParams(fav.url.slice(qIdx + 1));
      const fromId = params.get('from');
      const toId = params.get('to');
      if (!fromId || !toId) continue;
      const fIdx = stopIdxById.get(fromId);
      const tIdx = stopIdxById.get(toId);
      if (fIdx === undefined || tIdx === undefined || fIdx === tIdx) continue;

      computed++;
      const upcoming = findJourneys(schedule, {
        fromStopIdx: fIdx,
        toStopIdx: tIdx,
        dateStr: clock.dateStr,
        departureMin: Math.max(0, clock.minutesOfDay - 5),
        minTransferMin: 0,
        maxTransfers: 1,
        maxResults: 3,
        alerts,
      }).slice(0, 2);

      map.set(
        fav.id,
        upcoming.map((j) => {
          const firstLeg = j.legs[0];
          const live = firstLeg ? liveByTrain[firstLeg.trainNumber] : undefined;
          const liveDelay =
            live && typeof live.delayMinutes === 'number' ? live.delayMinutes : null;
          return {
            depLabel: formatMinutesHHMM(j.depMin),
            delayMin: liveDelay,
            trainNumber: firstLeg?.trainNumber ?? '',
          };
        }),
      );
    }
    return map;
  }, [schedule, favorites, clock.dateStr, clock.minutesOfDay, alerts, liveByTrain]);

  const tripLogTotalKm = useMemo(
    () => Math.round(tripLog.reduce((sum, r) => sum + (Number.isFinite(r.distanceKm) ? r.distanceKm : 0), 0)),
    [tripLog],
  );

  const rawActiveTrains = useMemo(() => {
    if (!schedule) return [];
    return getAllActiveTrains(
      schedule,
      clock.dateStr,
      effectiveNowMin,
      alerts,
      liveByTrain,
      railSegments,
      learnedProfiles,
    );
  }, [schedule, clock.dateStr, effectiveNowMin, alerts, liveByTrain, railSegments, learnedProfiles]);

  const holdMinuteBucket = Math.floor(effectiveNowMin);
  const activeHoldPins = useMemo(() => {
    if (!schedule) return new Map();
    const baseAtMin = getAllActiveTrains(
      schedule,
      clock.dateStr,
      holdMinuteBucket,
      alerts,
      liveByTrain,
      railSegments,
      learnedProfiles,
    );
    return computeActiveHoldPinsByTrain(
      schedule,
      baseAtMin,
      clock.dateStr,
      holdMinuteBucket,
      liveByTrain,
      alerts,
      railSegments,
      learnedProfiles,
    );
  }, [schedule, clock.dateStr, holdMinuteBucket, alerts, liveByTrain, railSegments, learnedProfiles]);

  const activeTrains = useMemo(
    () => applyHoldPinsToActiveTrains(rawActiveTrains, activeHoldPins, lang),
    [rawActiveTrains, activeHoldPins, lang],
  );

  const selectedMapTrain = useMemo(
    () => activeTrains.find((x) => x.trainNumber === selectedMapTrainNum) ?? null,
    [activeTrains, selectedMapTrainNum],
  );

  const nearbyTrains = useMemo(() => {
    const refLat = userLocation?.lat ?? 45.815;
    const refLon = userLocation?.lon ?? 15.982;
    return [...activeTrains]
      .map((tr) => ({
        train: tr,
        distKm: Math.round(haversineKm(refLat, refLon, tr.lat, tr.lon)),
      }))
      .sort((a, b) => a.distKm - b.distKm)
      .slice(0, 6);
  }, [activeTrains, userLocation]);

  const likelyOnboardTrains = useMemo(() => {
    if (!userLocation || !schedule || activeTrains.length === 0) return [];
    return detectLikelyOnboardTrains(
      schedule,
      railSegments,
      activeTrains,
      userLocation.lat,
      userLocation.lon,
      { maxResults: 2 },
    );
  }, [userLocation, schedule, railSegments, activeTrains]);

  const selectedMapTrainTripIndex = selectedMapTrain?.tripIndex ?? null;

  const selectedRouteOverlay = useMemo(() => {
    if (!schedule || selectedMapTrainTripIndex === null) {
      return {
        highlightLines: [] as [number, number][][],
        busLines: [] as [number, number][][],
        busBoardingPoints: [] as BusBoardingPoint[],
        contextLines: [] as [number, number][][],
        stops: [] as MapRouteStop[],
      };
    }
    const trip = schedule.trips[selectedMapTrainTripIndex];
    if (!trip) {
      return {
        highlightLines: [] as [number, number][][],
        busLines: [] as [number, number][][],
        busBoardingPoints: [] as BusBoardingPoint[],
        contextLines: [] as [number, number][][],
        stops: [] as MapRouteStop[],
      };
    }
    const matchedAlerts = matchAlertsForTrip(
      schedule,
      trip,
      trip.s,
      alerts,
      clock.dateStr,
      trip.d[0],
      trip.a[trip.a.length - 1],
    );
    const split = splitRailAndBusForSlice(schedule, railSegments, trip.s, matchedAlerts, false, trip.n);
    const snap = computeTrainSnapshot(
      schedule,
      selectedMapTrainTripIndex,
      clock.dateStr,
      clock.minutesOfDay,
      true,
      alerts,
      liveByTrain[trip.n] ?? null,
      railSegments,
      { includeTrackCoords: false, learned: learnedProfiles },
    );
    const routeStops: MapRouteStop[] = snap.timeline.map((s, i) => ({
      id: s.stopId,
      name: s.stopName,
      lat: s.lat,
      lon: s.lon,
      timeLabel: formatMinutesHHMM(
        i === snap.timeline.length - 1 ? s.estimatedArrMin : s.estimatedDepMin,
      ),
      status: s.status,
      confirmed: s.confirmed,
      delayMin: s.delayMin,
      isEndpoint: i === 0 || i === snap.timeline.length - 1,
    }));
    return {
      highlightLines: split.highlightLines,
      busLines: split.busLines,
      busBoardingPoints: split.busBoardingPoints,
      contextLines: split.contextLines,
      stops: routeStops,
    };
  }, [
    schedule,
    railSegments,
    selectedMapTrainTripIndex,
    alerts,
    alertsUpdatedAt,
    liveByTrain,
    learnedProfiles,
    clock.dateStr,
    clock.minutesOfDay,
  ]);

  const selectedLastStopCoord = useMemo(
    () =>
      selectedMapTrain?.lastStopLat && selectedMapTrain?.lastStopLon
        ? {
            lat: selectedMapTrain.lastStopLat,
            lon: selectedMapTrain.lastStopLon,
            name: selectedMapTrain.lastStopName ?? '',
          }
        : null,
    [
      selectedMapTrain?.lastStopLat,
      selectedMapTrain?.lastStopLon,
      selectedMapTrain?.lastStopName,
    ],
  );

  const selectedConfirmedStopCoord = useMemo(
    () =>
      selectedMapTrain?.confirmedLastStopLat && selectedMapTrain?.confirmedLastStopLon
        ? {
            lat: selectedMapTrain.confirmedLastStopLat,
            lon: selectedMapTrain.confirmedLastStopLon,
            name: selectedMapTrain.confirmedLastStopName ?? '',
            delayMin: selectedMapTrain.confirmedLastStopDelayMin ?? selectedMapTrain.delayMinutes,
            isPassing: selectedMapTrain.confirmedLastStopIsPassing,
          }
        : null,
    [
      selectedMapTrain?.confirmedLastStopLat,
      selectedMapTrain?.confirmedLastStopLon,
      selectedMapTrain?.confirmedLastStopName,
      selectedMapTrain?.confirmedLastStopDelayMin,
      selectedMapTrain?.confirmedLastStopIsPassing,
      selectedMapTrain?.delayMinutes,
    ],
  );

  const trainSuggestions = useMemo(() => {
    if (!schedule || mode !== 'train') return [];
    const q = trainQuery.trim();
    if (!q) return [];
    const seen = new Set<string>();
    const out: Array<{ n: string; origin: string; dest: string }> = [];
    for (const tr of schedule.trips) {
      if (seen.has(tr.n)) continue;
      if (tr.n.startsWith(q)) {
        seen.add(tr.n);
        out.push({
          n: tr.n,
          origin: schedule.stops[tr.s[0]]?.name ?? '',
          dest: schedule.stops[tr.s[tr.s.length - 1]]?.name ?? '',
        });
        if (out.length >= 6) break;
      }
    }
    return out;
  }, [schedule, mode, trainQuery]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setValidationMsg(null);
    if (mode === 'train') {
      const clean = trainQuery.trim();
      if (!clean) {
        setValidationMsg(
          lang === 'hr'
            ? 'Unesi broj vlaka (npr. 4061) za pretragu.'
            : 'Enter a train number (e.g. 4061) to search.',
        );
        document.getElementById('train-number-input')?.focus();
        return;
      }
      const url = `/vlak/${encodeURIComponent(clean)}?date=${encodeURIComponent(dateStr)}`;
      addRecentSearch({
        type: 'train',
        label: `${lang === 'hr' ? 'Vlak' : 'Train'} ${clean}`,
        url,
        dateStr,
      });
      navigate(url);
      return;
    }

    if (fromIdx === null || toIdx === null) {
      setValidationMsg(
        lang === 'hr'
          ? 'Odaberi polazni i odredišni kolodvor s popisa.'
          : 'Select both departure and arrival stations from the list.',
      );
      document.getElementById(fromIdx === null ? 'home-from-input' : 'home-to-input')?.focus();
      return;
    }
    if (fromIdx === toIdx) {
      setValidationMsg(
        lang === 'hr'
          ? 'Polazni i odredišni kolodvor moraju biti različiti.'
          : 'Departure and arrival stations must be different.',
      );
      return;
    }
    const fromStop = stops[fromIdx];
    const toStop = stops[toIdx];
    if (!fromStop || !toStop) return;
    const params = new URLSearchParams({
      from: fromStop.id,
      to: toStop.id,
      date: dateStr,
    });
    const url = `/relacija?${params.toString()}`;
    addRecentSearch({
      type: 'route',
      label: `${fromStop.name} → ${toStop.name}`,
      url,
      dateStr,
    });
    navigate(url);
  };

  const handleSwap = () => {
    const prevFrom = fromIdx;
    setFromIdx(toIdx);
    setToIdx(prevFrom);
    setSwapTurns((n) => n + 1);
  };

  const tomorrowStr = addDaysToDateStr(clock.dateStr, 1);

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-5">
      <h1 className="sr-only">
        {lang === 'hr'
          ? 'Kadvlak: HŽPP vozni red i vlakovi uživo'
          : 'Kadvlak: HŽPP timetable and live trains'}
      </h1>
      {/* Pinned Commuter Favorites Bar (1-tap access with live departures & instant return swap) */}
      {favorites.length > 0 && (
        <section
          aria-label={lang === 'hr' ? 'Spremljene relacije i kolodvori' : 'Saved routes and stations'}
          className="flex flex-wrap items-center gap-2"
        >
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--fg-muted)]">
            <Star size={12} strokeWidth={2} className="text-[var(--status-warn)] fill-current" aria-hidden="true" />
            {lang === 'hr' ? 'Spremljeno:' : 'Saved:'}
          </span>
          {favorites.map((fav) => {
            const nextDeps = fav.type === 'route' ? favoriteRouteNextMap.get(fav.id) : undefined;
            let reverseRouteUrl: string | null = null;
            if (fav.type === 'route') {
              const qPart = fav.url.includes('?') ? fav.url.split('?')[1] : '';
              const sp = new URLSearchParams(qPart);
              const fId = sp.get('from');
              const tId = sp.get('to');
              if (fId && tId) {
                reverseRouteUrl = `/relacija?from=${encodeURIComponent(tId)}&to=${encodeURIComponent(fId)}`;
              }
            }
            return (
              <span
                key={fav.id}
                className="inline-flex items-stretch rounded-[var(--radius-sm)] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-xs text-[var(--fg)] overflow-hidden"
              >
                <Link
                  to={fav.url}
                  className="px-2.5 py-1.5 hover:underline inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-medium"
                >
                  {fav.type === 'station' && (
                    <MapPin size={11} strokeWidth={2} className="text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                  )}
                  {fav.type === 'train' && (
                    <TrainFront size={11} strokeWidth={2} className="text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                  )}
                  <span>{fav.label}</span>
                  {nextDeps && nextDeps.length > 0 && (
                    <span className="mono text-[11px] font-normal text-[var(--fg-muted)] inline-flex items-center gap-1">
                      <span>·</span>
                      {nextDeps.map((dep, idx) => (
                        <span key={`${dep.trainNumber}-${idx}`} className="inline-flex items-center gap-0.5">
                          {idx > 0 && <span>,</span>}
                          <span className="text-[var(--fg)] font-semibold">{dep.depLabel}</span>
                          {dep.delayMin !== null && dep.delayMin > 0 && (
                            <span className="text-[var(--status-danger)] font-semibold">
                              (+{dep.delayMin}m)
                            </span>
                          )}
                        </span>
                      ))}
                    </span>
                  )}
                </Link>
                {reverseRouteUrl && (
                  <Link
                    to={reverseRouteUrl}
                    aria-label={
                      lang === 'hr'
                        ? `Povratni smjer za ${fav.label}`
                        : `Return direction for ${fav.label}`
                    }
                    title={lang === 'hr' ? 'Obrnuti smjer (povratak)' : 'Reverse direction (return)'}
                    className="px-2 py-1.5 text-[var(--accent-text)] hover:bg-[var(--accent)]/15 inline-flex items-center border-l border-[var(--accent-border)]"
                  >
                    <ArrowLeftRight size={12} strokeWidth={2} aria-hidden="true" />
                  </Link>
                )}
                <button
                  type="button"
                  onClick={() => removeFavorite(fav.id)}
                  aria-label={lang === 'hr' ? `Ukloni ${fav.label}` : `Remove ${fav.label}`}
                  title={lang === 'hr' ? 'Ukloni iz spremljenih' : 'Remove from saved'}
                  className="px-1.5 py-1.5 text-[var(--fg-subtle)] hover:text-[var(--fg)] cursor-pointer border-l border-[var(--accent-border)]"
                >
                  <X size={11} strokeWidth={2} aria-hidden="true" />
                </button>
              </span>
            );
          })}
        </section>
      )}

      {/* Primary Search Ledger — Date only (shows full day's departures) */}
      <section
        aria-label={t.navSearch}
        className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--border)]">
          <div
            role="tablist"
            aria-label="Način pretrage"
            data-index={mode === 'route' ? '0' : '1'}
            className="segmented-tabs"
          >
            <span className="segmented-thumb" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'route'}
              onClick={() => setMode('route')}
              className={`relative z-10 min-h-[34px] px-3.5 text-sm font-semibold cursor-pointer transition-colors ${
                mode === 'route'
                  ? 'text-[var(--accent-fg)]'
                  : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              {t.searchModeRoute}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'train'}
              onClick={() => setMode('train')}
              className={`relative z-10 min-h-[34px] px-3.5 text-sm font-semibold cursor-pointer transition-colors ${
                mode === 'train'
                  ? 'text-[var(--accent-fg)]'
                  : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              {t.searchModeTrain}
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setScannerOpen(true)}
              className="btn-ghost !min-h-[36px] !px-2.5 text-xs"
              title={lang === 'hr' ? 'Očitaj HŽPP kartu (PDF ili barkod)' : 'Read HŽPP ticket (PDF or barcode)'}
            >
              <ScanLine size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{lang === 'hr' ? 'Očitaj kartu' : 'Scan ticket'}</span>
            </button>
            <button
              type="button"
              onClick={requestLocation}
              disabled={locating}
              className="btn-ghost !min-h-[36px] !px-2.5 text-xs"
            >
              <Compass size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{locating ? t.locating : t.nearestStation}</span>
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="pt-4 flex flex-col gap-3">
          {mode === 'route' ? (
            <div className="relative grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-2 md:gap-2.5 items-end">
              <div className="pr-12 md:pr-0">
                <StationAutocomplete
                  id="home-from-input"
                  label={lang === 'hr' ? 'Polazak' : 'From'}
                  placeholder={t.fromPlaceholder}
                  stops={stops}
                  selectedIdx={fromIdx}
                  onSelect={(idx) => {
                    setFromIdx(idx);
                    setValidationMsg(null);
                  }}
                />
              </div>

              <button
                type="button"
                onClick={handleSwap}
                aria-label={t.swapStations}
                title={t.swapStations}
                className="btn-ghost absolute right-0 top-1/2 -translate-y-1/2 mt-2.5 z-10 !min-h-[40px] !w-[40px] !p-0 rounded-full !bg-[var(--bg)] border-[var(--border-strong)] md:static md:translate-y-0 md:mt-0 md:!min-h-[44px] md:!w-auto md:!px-3 md:rounded-[var(--radius-md)] md:!bg-transparent md:border-[var(--border)] self-end"
              >
                <span className="inline-flex rotate-90 md:rotate-0">
                  <ArrowLeftRight
                    size={16}
                    strokeWidth={1.75}
                    className="swap-icon"
                    style={{ transform: `rotate(${swapTurns * 180}deg)` }}
                    aria-hidden="true"
                  />
                </span>
              </button>

              <div className="pr-12 md:pr-0">
                <StationAutocomplete
                  id="home-to-input"
                  label={lang === 'hr' ? 'Odredište' : 'To'}
                  placeholder={t.toPlaceholder}
                  stops={stops}
                  selectedIdx={toIdx}
                  onSelect={(idx) => {
                    setToIdx(idx);
                    setValidationMsg(null);
                  }}
                />
              </div>
            </div>
          ) : (
            <div className="relative">
              <label
                htmlFor="train-number-input"
                className="block text-xs font-medium text-[var(--fg-muted)] mb-1"
              >
                {t.searchModeTrain}
              </label>
              <input
                id="train-number-input"
                name="trainNumber"
                type="text"
                inputMode="numeric"
                value={trainQuery}
                onChange={(e) => {
                  setTrainQuery(e.target.value);
                  setValidationMsg(null);
                }}
                placeholder={t.trainPlaceholder}
                className="field-input mono text-base"
              />
              {trainSuggestions.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {trainSuggestions.map((s) => (
                    <Link
                      key={s.n}
                      to={`/vlak/${encodeURIComponent(s.n)}?date=${encodeURIComponent(dateStr)}`}
                      onClick={() =>
                        addRecentSearch({
                          type: 'train',
                          label: `${lang === 'hr' ? 'Vlak' : 'Train'} ${s.n}`,
                          url: `/vlak/${encodeURIComponent(s.n)}?date=${encodeURIComponent(dateStr)}`,
                          dateStr,
                        })
                      }
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] text-xs hover:border-[var(--border-strong)]"
                    >
                      <span className="mono font-semibold text-[var(--accent-text)]">{s.n}</span>
                      <span className="text-[var(--fg-muted)] truncate max-w-[200px]">
                        {s.origin} → {s.dest}
                      </span>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Date & Submit Row (full day schedule, no hour/minute selector) */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                onClick={() => setDateStr(clock.dateStr)}
                className={`min-h-[38px] px-3 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
                  dateStr === clock.dateStr
                    ? 'border-[var(--border-strong)] bg-[var(--bg)] text-[var(--fg)]'
                    : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                {t.today}
              </button>
              <button
                type="button"
                onClick={() => setDateStr(tomorrowStr)}
                className={`min-h-[38px] px-3 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
                  dateStr === tomorrowStr
                    ? 'border-[var(--border-strong)] bg-[var(--bg)] text-[var(--fg)]'
                    : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                {t.tomorrow}
              </button>
            </div>

            <input
              id="home-travel-date"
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
              aria-label={lang === 'hr' ? 'Datum putovanja' : 'Travel date'}
              className="field-input !w-auto !min-h-[38px] mono text-xs cursor-pointer"
            />

            <button
              type="submit"
              disabled={scheduleLoading}
              onPointerEnter={() => prefetchRoute(mode === 'route' ? '/relacija' : '/vlak')}
              onTouchStart={() => prefetchRoute(mode === 'route' ? '/relacija' : '/vlak')}
              className="btn-primary ml-auto w-full sm:w-auto"
            >
              <Search size={16} strokeWidth={2} aria-hidden="true" />
              <span>{t.searchAction}</span>
            </button>
          </div>

          {validationMsg && (
            <p role="alert" className="text-xs font-medium text-[var(--status-warn)]">
              {validationMsg}
            </p>
          )}
        </form>

        {locationError && (
          <p className="mt-2.5 text-xs text-[var(--status-warn)]">{locationError}</p>
        )}

        {nearestStops.length > 0 && (
          <div className="mt-3 pt-3 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5 text-[var(--fg-muted)]">
              <MapPin size={14} strokeWidth={1.75} className="text-[var(--status-ok)]" aria-hidden="true" />
              <span>{t.nearestLabel}:</span>
              <Link
                to={`/kolodvor/${encodeURIComponent(nearestStops[0].stop.id)}`}
                className="font-semibold text-[var(--fg)] hover:underline"
              >
                {nearestStops[0].stop.name}
              </Link>
              <span className="mono text-[var(--fg-subtle)]">
                ({nearestStops[0].distanceKm} km)
              </span>
            </div>
            <div className="flex items-center gap-3">
              {mode === 'route' && (
                <button
                  type="button"
                  onClick={() => setFromIdx(nearestStops[0].stopIdx)}
                  className="text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] underline cursor-pointer"
                >
                  {lang === 'hr' ? 'Postavi kao polazak' : 'Use as origin'}
                </button>
              )}
              <Link
                to={`/kolodvor/${encodeURIComponent(nearestStops[0].stop.id)}`}
                className="inline-flex items-center gap-1 text-[var(--accent-text)] font-medium hover:underline"
              >
                <span>{t.stationBoardLink}</span>
                <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
              </Link>
            </div>
          </div>
        )}

        {tripLog.length > 0 && (
          <div className="mt-3 pt-3 border-t border-[var(--border)] flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--fg-muted)]">
                <History size={12} strokeWidth={2} className="text-[var(--accent-text)]" aria-hidden="true" />
                {lang === 'hr' ? 'Moje vožnje (lokalno):' : 'My rides (local):'}
              </span>
              <span className="mono text-[11px] text-[var(--fg-subtle)]">
                {tripLog.length}{' '}
                {lang === 'hr'
                  ? tripLog.length === 1
                    ? 'vožnja'
                    : 'vožnji'
                  : tripLog.length === 1
                    ? 'ride'
                    : 'rides'}{' '}
                · {tripLogTotalKm} km
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {tripLog.slice(0, 3).map((ride) => (
                <span
                  key={ride.id}
                  className="inline-flex items-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] text-xs text-[var(--fg)] overflow-hidden"
                >
                  <Link
                    to={`/vlak/${encodeURIComponent(ride.trainNumber)}`}
                    className="px-2.5 py-1 hover:underline inline-flex items-center gap-1.5"
                  >
                    <span className="mono font-semibold text-[var(--accent-text)]">
                      {ride.category} {ride.trainNumber}
                    </span>
                    <span className="text-[var(--fg-muted)]">
                      {ride.fromName} → {ride.toName}
                    </span>
                    <span className="mono text-[11px] text-[var(--fg-subtle)]">
                      ({ride.distanceKm} km)
                    </span>
                  </Link>
                  <button
                    type="button"
                    onClick={() => setTripLog(removeTripLogEntry(ride.id))}
                    aria-label={lang === 'hr' ? 'Ukloni vožnju' : 'Remove ride'}
                    className="px-1.5 py-1 text-[var(--fg-subtle)] hover:text-[var(--fg)] cursor-pointer border-l border-[var(--border)]"
                  >
                    <X size={11} strokeWidth={2} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}

        {recentSearches.length > 0 && (
          <div className="mt-3 pt-3 border-t border-[var(--border)] flex flex-wrap items-center gap-2">
            <span className="text-xs text-[var(--fg-subtle)]">{t.recentSearches}:</span>
            {recentSearches.map((item) => {
              const sameLabelCount = recentSearches.filter((x) => x.label === item.label).length;
              const showDate =
                Boolean(item.dateStr) &&
                (sameLabelCount > 1 || item.dateStr !== clock.dateStr);
              const shortDate = item.dateStr
                ? `${Number(item.dateStr.slice(8, 10))}.${Number(item.dateStr.slice(5, 7))}.`
                : null;
              let reverseRecentUrl: string | null = null;
              if (item.url.startsWith('/relacija')) {
                const qPart = item.url.includes('?') ? item.url.split('?')[1] : '';
                const sp = new URLSearchParams(qPart);
                const fId = sp.get('from');
                const tId = sp.get('to');
                const dParam = sp.get('date');
                if (fId && tId) {
                  reverseRecentUrl = `/relacija?from=${encodeURIComponent(tId)}&to=${encodeURIComponent(fId)}${dParam ? `&date=${encodeURIComponent(dParam)}` : ''}`;
                }
              }
              return (
                <span
                  key={`${item.url}-${item.dateStr ?? ''}`}
                  className="inline-flex items-stretch rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] text-xs text-[var(--fg-muted)] overflow-hidden hover:border-[var(--border-strong)]"
                >
                  <Link
                    to={item.url}
                    className="px-2.5 py-1 hover:text-[var(--fg)] inline-flex items-center"
                  >
                    <span>{item.label}</span>
                    {showDate && shortDate && (
                      <span className="mono text-[var(--fg-subtle)] ml-1">({shortDate})</span>
                    )}
                  </Link>
                  {reverseRecentUrl && (
                    <Link
                      to={reverseRecentUrl}
                      aria-label={
                        lang === 'hr'
                          ? `Povratni smjer za ${item.label}`
                          : `Return direction for ${item.label}`
                      }
                      title={
                        lang === 'hr' ? 'Obrnuti smjer (povratak)' : 'Reverse direction (return)'
                      }
                      className="px-1.5 py-1 text-[var(--fg-subtle)] hover:text-[var(--fg)] inline-flex items-center border-l border-[var(--border)]"
                    >
                      <ArrowLeftRight size={11} strokeWidth={2} aria-hidden="true" />
                    </Link>
                  )}
                  <button
                    type="button"
                    onClick={() => removeRecentSearch(item.url, item.dateStr)}
                    aria-label={
                      lang === 'hr'
                        ? `Ukloni nedavnu pretragu ${item.label}`
                        : `Remove recent search ${item.label}`
                    }
                    title={lang === 'hr' ? 'Ukloni iz nedavnih' : 'Remove from recent'}
                    className="px-1.5 py-1 text-[var(--fg-subtle)] hover:text-[var(--fg)] cursor-pointer border-l border-[var(--border)]"
                  >
                    <X size={11} strokeWidth={2} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
            {recentSearches.length > 1 && (
              <button
                type="button"
                onClick={clearRecentSearches}
                className="text-[11px] font-medium text-[var(--fg-subtle)] hover:text-[var(--fg)] hover:underline cursor-pointer ml-auto"
              >
                {lang === 'hr' ? 'Obriši sve' : 'Clear all'}
              </button>
            )}
          </div>
        )}
      </section>

      {currentAlerts.length > 0 ? (
        <Link
          to="/stanje"
          className="flex items-center justify-between gap-3 px-4 py-2.5 min-h-[44px] rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--status-warn-soft)] text-sm hover:border-[var(--border-strong)]"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <AlertTriangle
              size={16}
              strokeWidth={1.75}
              className="text-[var(--status-warn)] shrink-0"
              aria-hidden="true"
            />
            <span className="font-semibold text-[var(--status-warn)] shrink-0 mono">
              {currentAlerts.length}
            </span>
            <span className="text-[var(--fg)] truncate">
              {t.activeAlertsBanner}: {currentAlerts[0].title}
            </span>
          </div>
          <span className="text-xs font-semibold text-[var(--fg)] shrink-0 inline-flex items-center gap-1">
            {t.openStatus}
            <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
          </span>
        </Link>
      ) : alertsLoading ? (
        <div
          aria-hidden="true"
          className="min-h-[44px] rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-subtle)] animate-pulse"
        />
      ) : null}

      {scheduleError && (
        <div className="px-4 py-3 rounded-[var(--radius-md)] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-sm text-[var(--status-danger)]">
          {scheduleError}
        </div>
      )}

      {!onboard.trainNumber && likelyOnboardTrains.length > 0 && (
        <section
          aria-label={lang === 'hr' ? 'Prepoznati vlak u blizini' : 'Detected nearby train'}
          className="card-reveal px-3.5 py-2.5 rounded-[var(--radius-md)] border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Compass size={15} strokeWidth={2} className="text-[var(--status-ok)] shrink-0" aria-hidden="true" />
            <span className="font-semibold text-[var(--fg)]">
              {lang === 'hr' ? 'U vlaku si?' : 'On a train?'}
            </span>
            <span className="text-[var(--fg-muted)] hidden sm:inline">
              {lang === 'hr'
                ? 'Anonimno podijeli GPS na pruzi:'
                : 'Share anonymous rail-snapped GPS:'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {likelyOnboardTrains.map(({ train, distToTrainKm }) => (
              <Link
                key={train.trainNumber}
                to={`/vlak/${encodeURIComponent(train.trainNumber)}?onboard=1`}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--status-ok)]/45 bg-[var(--bg)] text-[var(--fg)] hover:border-[var(--status-ok)] transition-colors"
              >
                <span className="mono font-bold text-[var(--status-ok)]">
                  {train.category} {train.trainNumber}
                </span>
                <span className="text-[var(--fg-muted)] truncate max-w-[170px] sm:max-w-[240px]">
                  {train.originName} → {train.destinationName}
                </span>
                <span className="mono text-[11px] text-[var(--fg-subtle)]">
                  {distToTrainKm} km
                </span>
                <ArrowRight size={12} strokeWidth={2} className="text-[var(--status-ok)] shrink-0" aria-hidden="true" />
              </Link>
            ))}
          </div>
        </section>
      )}

      {!onboard.trainNumber &&
        trainDetectRequested &&
        !locating &&
        likelyOnboardTrains.length === 0 &&
        (locationError || userLocation) && (
          <div className="card-reveal px-3.5 py-2 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] flex items-center justify-between gap-2 text-xs">
            <span className={locationError ? 'text-[var(--status-warn)]' : 'text-[var(--fg-muted)]'}>
              {locationError
                ? locationError
                : lang === 'hr'
                  ? 'GPS aktivan, ali trenutno nema aktivnog vlaka neposredno na tvojoj pruzi.'
                  : 'GPS active, but no active train was found directly on your track right now.'}
            </span>
            <button
              type="button"
              onClick={() => setTrainDetectRequested(false)}
              aria-label={lang === 'hr' ? 'Zatvori poruku' : 'Dismiss message'}
              className="text-[var(--fg-subtle)] hover:text-[var(--fg)] cursor-pointer shrink-0 p-0.5"
            >
              <X size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}

      {/* Live Mini-Map & Active Trains Ledger */}
      <section aria-label={t.nearbyMapTitle} className="grid grid-cols-1 lg:grid-cols-[1.35fr_1fr] gap-5 items-start">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
              <h2 className="text-base font-bold text-[var(--fg)] shrink-0">{t.nearbyMapTitle}</h2>
              <span className="mono text-xs text-[var(--fg-muted)] truncate">
                {activeTrains.length} {lang === 'hr' ? 'aktivnih' : 'active'}
              </span>
              {(() => {
                const gpsRiders = activeTrains.reduce(
                  (sum, tr) => sum + (tr.passengerGps?.contributorCount ?? 0),
                  0,
                );
                if (gpsRiders === 0) return null;
                return (
                  <span className="mono text-xs font-semibold text-[var(--status-ok)] shrink-0">
                    · {gpsRiders}{' '}
                    {lang === 'hr'
                      ? gpsRiders === 1
                        ? 'putnik GPS'
                        : 'putnika GPS'
                      : gpsRiders === 1
                        ? 'GPS rider'
                        : 'GPS riders'}
                  </span>
                );
              })()}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {!onboard.trainNumber && (
                <button
                  type="button"
                  onClick={() => {
                    setTrainDetectRequested(true);
                    requestLocation();
                  }}
                  disabled={locating}
                  className="btn-ghost !min-h-[30px] !px-2.5 text-xs"
                  title={
                    lang === 'hr'
                      ? 'Pronađi vlak na svojoj pruzi pomoću GPS-a'
                      : 'Find the train on your track using GPS'
                  }
                >
                  <Compass
                    size={13}
                    strokeWidth={2}
                    className="text-[var(--status-ok)]"
                    aria-hidden="true"
                  />
                  <span>
                    {locating
                      ? t.locating
                      : lang === 'hr'
                        ? 'U vlaku sam'
                        : 'On a train'}
                  </span>
                </button>
              )}
              <Link
                to="/karta"
                className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--accent-text)] hover:underline shrink-0"
              >
                <span>{lang === 'hr' ? 'Puna karta' : 'Full map'}</span>
                <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
              </Link>
            </div>
          </div>

          <RailMap
            theme={theme}
            railNetwork={railNetwork}
            trains={activeTrains}
            stops={selectedRouteOverlay.stops}
            highlightLines={selectedRouteOverlay.highlightLines}
            busLines={selectedRouteOverlay.busLines}
            busBoardingPoints={selectedRouteOverlay.busBoardingPoints}
            contextLines={selectedRouteOverlay.contextLines}
            hasBusRouteLegend={selectedRouteOverlay.busLines.length > 0}
            hasContextLegend={selectedRouteOverlay.contextLines.length > 0}
            lastStopCoord={selectedLastStopCoord}
            confirmedStopCoord={selectedConfirmedStopCoord}
            userLocation={userLocation}
            heightClass="h-[310px] sm:h-[350px]"
            selectedTrainNumber={selectedMapTrain?.trainNumber ?? null}
            fitKey={selectedMapTrain ? `home-train-${selectedMapTrain.trainNumber}` : 'home-all'}
            onSelectTrain={(tr) => setSelectedMapTrainNum(tr.trainNumber)}
            onClearSelection={() => setSelectedMapTrainNum(null)}
            lang={lang}
            deferUntilInteraction
          />

          {selectedMapTrain && (
            <div
              key={selectedMapTrain.trainNumber}
              className="card-reveal px-3.5 py-2.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface)] text-xs flex flex-col gap-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="mono font-bold text-[var(--accent-text)]">
                    {selectedMapTrain.category} {selectedMapTrain.trainNumber}
                  </span>
                  <span className="text-[var(--fg)] font-semibold truncate">
                    {selectedMapTrain.originName} → {selectedMapTrain.destinationName}
                  </span>
                  {selectedMapTrain.passengerGps && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--status-ok-soft)] text-[var(--status-ok)] text-[10px] font-semibold shrink-0">
                      {lang === 'hr'
                        ? `GPS · ${selectedMapTrain.passengerGps.contributorCount} ${
                            selectedMapTrain.passengerGps.contributorCount === 1 ? 'putnik' : 'putnika'
                          }`
                        : `GPS · ${selectedMapTrain.passengerGps.contributorCount} ${
                            selectedMapTrain.passengerGps.contributorCount === 1 ? 'rider' : 'riders'
                          }`}
                    </span>
                  )}
                </div>
                <Link
                  to={`/vlak/${encodeURIComponent(selectedMapTrain.trainNumber)}`}
                  className="font-semibold text-[var(--accent-text)] hover:underline shrink-0"
                >
                  {lang === 'hr' ? 'Otvori vlak' : 'Open train'} →
                </Link>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 text-[var(--fg-muted)]">
                <div>
                  <span>
                    {selectedMapTrain.confirmedLastStopName &&
                    selectedMapTrain.confirmedLastStopName === selectedMapTrain.lastStopName
                      ? lang === 'hr'
                        ? 'Zadnja stanica (potvrđena): '
                        : 'Last stop (confirmed): '
                      : lang === 'hr'
                        ? 'Zadnja stanica (procjena): '
                        : 'Last stop (est.): '}
                  </span>
                  <strong className="text-[var(--fg)]">
                    {selectedMapTrain.lastStopName ?? '—'}
                  </strong>
                  {selectedMapTrain.lastStopTimeMin !== null && (
                    <span className="mono ml-1">({formatMinutesHHMM(selectedMapTrain.lastStopTimeMin)})</span>
                  )}
                </div>
                {selectedMapTrain.confirmedLastStopName &&
                  selectedMapTrain.confirmedLastStopName !== selectedMapTrain.lastStopName && (
                    <div>
                      <span>
                        {lang === 'hr'
                          ? 'Zadnja stanica (potvrđena): '
                          : 'Last stop (confirmed): '}
                      </span>
                      <strong className="text-[var(--status-ok)]">
                        {selectedMapTrain.confirmedLastStopName}
                      </strong>
                      {selectedMapTrain.confirmedLastStopTimeMin !== null && (
                        <span className="mono ml-1">
                          ({formatMinutesHHMM(selectedMapTrain.confirmedLastStopTimeMin)})
                        </span>
                      )}
                    </div>
                  )}
                <div>
                  <span>{lang === 'hr' ? 'Predviđena lokacija: ' : 'Predicted location: '}</span>
                  <strong className="text-[var(--fg)]">{selectedMapTrain.currentPositionLabel}</strong>
                </div>
              </div>
            </div>
          )}

          <p className="text-xs text-[var(--fg-subtle)]">
            {Object.keys(liveByTrain).length > 0 ? t.provenanceLiveHzpp : t.provenanceEstimate} ·{' '}
            {formatHumanDate(clock.dateStr, lang)} ·{' '}
            <span className="mono">{formatMinutesHHMM(Math.floor(effectiveNowMin))}</span>
          </p>
        </div>

        {/* Hairline Active Trains Ledger */}
        <div className="flex flex-col">
          <div className="flex items-baseline justify-between pb-2.5">
            <h2 className="text-base font-bold text-[var(--fg)]">
              {lang === 'hr' ? 'Aktivni vlakovi' : 'Active trains'}
            </h2>
            <span className="text-xs text-[var(--fg-subtle)]">
              {userLocation
                ? lang === 'hr'
                  ? 'Po udaljenosti od tebe'
                  : 'Closest to you'
                : lang === 'hr'
                  ? 'Hrvatska mreža'
                  : 'Croatia network'}
            </span>
          </div>

          {scheduleLoading ? (
            <div className="flex flex-col" aria-busy="true" aria-label={t.loadingSchedule}>
              {Array.from({ length: 6 }).map((_, idx) => (
                <div
                  key={idx}
                  className="hairline-row py-2.5 px-1 min-h-[58px] grid grid-cols-[64px_1fr_auto] gap-3 items-center"
                >
                  <span className="h-4 w-12 rounded bg-[var(--surface-subtle)] animate-pulse" />
                  <div className="flex flex-col gap-1.5">
                    <span className="h-3.5 w-40 max-w-full rounded bg-[var(--surface-subtle)] animate-pulse" />
                    <span className="h-3 w-24 rounded bg-[var(--surface-subtle)] animate-pulse" />
                  </div>
                  <span className="h-3.5 w-10 rounded bg-[var(--surface-subtle)] animate-pulse" />
                </div>
              ))}
            </div>
          ) : nearbyTrains.length === 0 ? (
            <div className="py-8 text-sm text-[var(--fg-muted)] border-t border-[var(--border)]">
              {t.noActiveTrains}
            </div>
          ) : (
            <div className="flex flex-col">
              {nearbyTrains.map(({ train, distKm }) => (
                <Link
                  key={train.trainNumber}
                  to={`/vlak/${encodeURIComponent(train.trainNumber)}`}
                  className="hairline-row py-2.5 px-1 grid grid-cols-[64px_1fr_auto] gap-3 items-center hover:bg-[var(--surface-subtle)] transition-colors"
                >
                  <div className="flex items-center gap-1.5">
                    <TrainFront
                      size={14}
                      strokeWidth={1.75}
                      style={{
                        color: getPunctualityHex(
                          classifyPunctuality(
                            train.delayMinutes,
                            train.isLiveConfirmed,
                            Boolean(train.isCurrentlyBus),
                          ),
                          theme === 'dark',
                          cvdMode,
                        ),
                      }}
                      aria-hidden="true"
                    />
                    <span className="mono text-sm font-bold text-[var(--fg)]">
                      {train.trainNumber}
                    </span>
                  </div>

                  <div className="min-w-0">
                    <div className="text-sm font-medium text-[var(--fg)] truncate">
                      {train.originName} → {train.destinationName}
                    </div>
                    <div className="text-xs text-[var(--fg-muted)] truncate">
                      {train.currentPositionLabel}
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    {train.isCurrentlyBus ? (
                      <span className="mono text-xs font-semibold text-[var(--status-warn)]">
                        BUS
                      </span>
                    ) : train.delayMinutes !== null && train.delayMinutes !== 0 ? (
                      <span
                        className="mono text-xs font-semibold"
                        style={{
                          color: getPunctualityHex(
                            classifyPunctuality(train.delayMinutes, train.isLiveConfirmed, false),
                            theme === 'dark',
                            cvdMode,
                          ),
                        }}
                      >
                        {train.delayMinutes > 0 ? `+${train.delayMinutes}m` : `${train.delayMinutes}m`}
                      </span>
                    ) : train.isLiveConfirmed ? (
                      <span
                        className="mono text-xs font-semibold"
                        style={{ color: getPunctualityHex('on_time', theme === 'dark', cvdMode) }}
                      >
                        0m
                      </span>
                    ) : (
                      <span className="mono text-xs text-[var(--fg-muted)]">
                        {train.avgSpeedKmh} km/h
                      </span>
                    )}
                    {userLocation && (
                      <div className="mono text-[11px] text-[var(--fg-subtle)]">{distKm} km</div>
                    )}
                  </div>
                </Link>
              ))}
            </div>
          )}

          {stops.length > 0 && (
            <div className="mt-4 pt-3 border-t border-[var(--border)]">
              <div className="text-xs text-[var(--fg-subtle)] mb-2">
                {lang === 'hr' ? 'Brze ploče kolodvora' : 'Quick station boards'}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {['Zagreb Glavni kolodvor', 'Varaždin', 'Koprivnica', 'Osijek', 'Rijeka', 'Split'].map(
                  (name) => {
                    const st = stops.find((s) => s.name === name);
                    if (!st) return null;
                    return (
                      <Link
                        key={st.id}
                        to={`/kolodvor/${encodeURIComponent(st.id)}`}
                        className="inline-flex items-center min-h-[34px] px-3 py-1 rounded-[var(--radius-sm)] border border-[var(--border)] text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] hover:border-[var(--border-strong)]"
                      >
                        {st.name.replace(' Glavni kolodvor', ' GK')}
                      </Link>
                    );
                  },
                )}
              </div>
            </div>
          )}
        </div>
      </section>

      {scannerOpen && (
        <Suspense fallback={null}>
          <TicketScannerModal
            lang={lang}
            schedule={schedule}
            onClose={() => setScannerOpen(false)}
          />
        </Suspense>
      )}
    </main>
  );
}
