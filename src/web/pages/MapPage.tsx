import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, Bus, Compass, Gauge, MapPin, Search, TrainFront } from 'lucide-react';
import { formatHumanDate } from '../../lib/i18n';
import { formatMinutesHHMM, getZagrebExactMinutes, normalizeCroatianText } from '../../lib/transit/calendar';
import {
  applyHoldPinsToActiveTrains,
  computeActiveHoldPinsByTrain,
} from '../../lib/transit/crossings';
import { detectLikelyOnboardTrains } from '../../lib/transit/crowdGps';
import { splitRailAndBusForSlice } from '../../lib/transit/geometry';
import { computeTrainSnapshot, getAllActiveTrains } from '../../lib/transit/position';
import { classifyPunctuality, getPunctualityHex } from '../../lib/transit/punctuality';
import { matchAlertsForTrip } from '../../lib/transit/raptor';
import type { BusBoardingPoint } from '../../lib/transit/types';
import { RailMap, type MapRouteStop } from '../components/LazyRailMap';
import { useApp } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';

export function MapPage() {
  const {
    lang,
    t,
    theme,
    cvdMode,
    schedule,
    railNetwork,
    railSegments,
    alerts,
    liveByTrain,
    learnedProfiles,
    clock,
    userLocation,
    locating,
    requestLocation,
    onboard,
  } = useApp();

  const navigate = useNavigate();
  const [activeFilters, setActiveFilters] = useState<Set<'fast' | 'delayed' | 'bus' | 'works'>>(
    () => new Set(),
  );
  const [listQuery, setListQuery] = useState('');
  const [selectedTrainNum, setSelectedTrainNum] = useState<string | null>(null);
  const [liveExactMin, setLiveExactMin] = useState<number>(() => getZagrebExactMinutes());

  const toggleFilter = (key: 'fast' | 'delayed' | 'bus' | 'works') => {
    setActiveFilters((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  useDocumentTitle(lang === 'hr' ? 'Karta vlakova uživo' : 'Live train map');

  const hasAnyPassengerGps = useMemo(
    () => Object.values(liveByTrain).some((v) => Boolean(v.passengerGps)),
    [liveByTrain],
  );
  const needsLiveTicker = Boolean(selectedTrainNum || hasAnyPassengerGps);

  // Smooth 1-second real-time motion along curved tracks while inspecting a train or while any train has live passenger GPS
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

  const effectiveMin = needsLiveTicker ? liveExactMin : clock.minutesOfDay;

  const rawAllActive = useMemo(() => {
    if (!schedule) return [];
    return getAllActiveTrains(
      schedule,
      clock.dateStr,
      effectiveMin,
      alerts,
      liveByTrain,
      railSegments,
      learnedProfiles,
    );
  }, [schedule, clock.dateStr, effectiveMin, alerts, liveByTrain, railSegments, learnedProfiles]);

  const holdMinuteBucket = Math.floor(effectiveMin);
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

  const allActive = useMemo(
    () => applyHoldPinsToActiveTrains(rawAllActive, activeHoldPins, lang),
    [rawAllActive, activeHoldPins, lang],
  );

  const filterCounts = useMemo(() => {
    let fast = 0;
    let delayed = 0;
    let onTime = 0;
    let confirmed = 0;
    let bus = 0;
    let works = 0;
    for (const tr of allActive) {
      if (
        tr.category === 'ICN' ||
        tr.category === 'IC' ||
        tr.category === 'B' ||
        tr.category === 'IR'
      ) {
        fast++;
      }
      if (tr.isLiveConfirmed) {
        confirmed++;
        if (typeof tr.delayMinutes === 'number' && tr.delayMinutes <= 0) onTime++;
      }
      if (typeof tr.delayMinutes === 'number' && tr.delayMinutes > 0) delayed++;
      if (tr.isCurrentlyBus) bus++;
      if (tr.hasAlert || tr.hasReplacementBus) works++;
    }
    return { fast, delayed, onTime, confirmed, bus, works };
  }, [allActive]);

  const filtered = useMemo(() => {
    let list = allActive;
    if (activeFilters.has('fast')) {
      list = list.filter(
        (tr) =>
          tr.category === 'ICN' ||
          tr.category === 'IC' ||
          tr.category === 'B' ||
          tr.category === 'IR',
      );
    }
    if (activeFilters.has('delayed')) {
      list = list
        .filter((tr) => typeof tr.delayMinutes === 'number' && tr.delayMinutes > 0)
        .sort((a, b) => (b.delayMinutes ?? 0) - (a.delayMinutes ?? 0));
    }
    if (activeFilters.has('bus')) {
      list = list.filter((tr) => Boolean(tr.isCurrentlyBus));
    }
    if (activeFilters.has('works')) {
      list = list.filter((tr) => tr.hasAlert || tr.hasReplacementBus);
    }
    const q = listQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (tr) =>
        tr.trainNumber.toLowerCase().includes(q) ||
        tr.originName.toLowerCase().includes(q) ||
        tr.destinationName.toLowerCase().includes(q) ||
        tr.currentPositionLabel.toLowerCase().includes(q),
    );
  }, [allActive, activeFilters, listQuery]);

  const matchingStops = useMemo(() => {
    if (!schedule) return [];
    const q = normalizeCroatianText(listQuery.trim());
    if (q.length < 2) return [];
    const starts: typeof schedule.stops = [];
    const contains: typeof schedule.stops = [];
    for (const s of schedule.stops) {
      const n = normalizeCroatianText(s.name);
      if (n.startsWith(q)) starts.push(s);
      else if (n.includes(q)) contains.push(s);
      if (starts.length >= 5) break;
    }
    return [...starts, ...contains].slice(0, 5);
  }, [schedule, listQuery]);

  // Resolve selection strictly against filtered trains so hidden trains never leave orphan routes/inspectors
  const selected = useMemo(
    () => filtered.find((x) => x.trainNumber === selectedTrainNum) ?? null,
    [filtered, selectedTrainNum],
  );

  const likelyOnboardTrains = useMemo(() => {
    if (!userLocation || !schedule || allActive.length === 0) return [];
    return detectLikelyOnboardTrains(
      schedule,
      railSegments,
      allActive,
      userLocation.lat,
      userLocation.lon,
      { maxResults: 2 },
    );
  }, [userLocation, schedule, railSegments, allActive]);

  const selectedTripIndex = selected?.tripIndex ?? null;

  const selectedRouteOverlay = useMemo(() => {
    if (!schedule || selectedTripIndex === null) {
      return {
        highlightLines: [] as [number, number][][],
        busLines: [] as [number, number][][],
        busBoardingPoints: [] as BusBoardingPoint[],
        contextLines: [] as [number, number][][],
        stops: [] as MapRouteStop[],
      };
    }
    const trip = schedule.trips[selectedTripIndex];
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
      selectedTripIndex,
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
    selectedTripIndex,
    alerts,
    liveByTrain,
    learnedProfiles,
    clock.dateStr,
    clock.minutesOfDay,
  ]);

  const selectedLastStopCoord = useMemo(
    () =>
      selected?.lastStopLat && selected?.lastStopLon
        ? {
            lat: selected.lastStopLat,
            lon: selected.lastStopLon,
            name: selected.lastStopName ?? '',
          }
        : null,
    [selected?.lastStopLat, selected?.lastStopLon, selected?.lastStopName],
  );

  const selectedConfirmedStopCoord = useMemo(
    () =>
      selected?.confirmedLastStopLat && selected?.confirmedLastStopLon
        ? {
            lat: selected.confirmedLastStopLat,
            lon: selected.confirmedLastStopLon,
            name: selected.confirmedLastStopName ?? '',
            delayMin: selected.confirmedLastStopDelayMin ?? selected.delayMinutes,
            isPassing: selected.confirmedLastStopIsPassing,
          }
        : null,
    [
      selected?.confirmedLastStopLat,
      selected?.confirmedLastStopLon,
      selected?.confirmedLastStopName,
      selected?.confirmedLastStopDelayMin,
      selected?.confirmedLastStopIsPassing,
      selected?.delayMinutes,
    ],
  );

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[var(--fg)]">
            {lang === 'hr' ? 'Karta vlakova u Hrvatskoj' : 'Croatia live rail map'}
          </h1>
          <p className="text-xs text-[var(--fg-muted)] mt-0.5">
            <span className="mono font-semibold text-[var(--fg)]">{filtered.length}</span>{' '}
            {t.activeTrainsNow} ·{' '}
            {Object.keys(liveByTrain).length > 0 ? t.provenanceLiveHzpp : t.provenanceEstimate} (
            {formatHumanDate(clock.dateStr, lang)},{' '}
            <span className="mono">{formatMinutesHHMM(Math.floor(effectiveMin))}</span>)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={lang === 'hr' ? 'Filteri karte (mogu se kombinirati)' : 'Map filters (combinable)'}>
          <button
            type="button"
            onClick={() => setActiveFilters(new Set())}
            aria-pressed={activeFilters.size === 0}
            className={`min-h-[34px] px-2.5 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
              activeFilters.size === 0
                ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                : 'border-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            {lang === 'hr' ? 'Svi' : 'All'}{' '}
            <span className="mono opacity-80">({allActive.length})</span>
          </button>

          {(
            [
              {
                key: 'fast' as const,
                label: lang === 'hr' ? 'Brzi / IC' : 'Fast / IC',
                count: filterCounts.fast,
                title:
                  lang === 'hr'
                    ? 'Samo brzi i IC vlakovi (ICN, IC, B, IR), može se kombinirati s ostalim filterima'
                    : 'Fast and IC trains only (ICN, IC, B, IR), combinable with other filters',
              },
              {
                key: 'delayed' as const,
                label: lang === 'hr' ? 'Kasni' : 'Delayed',
                count: filterCounts.delayed,
                title:
                  lang === 'hr'
                    ? 'Vlakovi i busevi s kašnjenjem > 0 min, poredani od najvećeg kašnjenja'
                    : 'Trains and buses delayed > 0 min, sorted by largest delay',
              },
              {
                key: 'bus' as const,
                label: lang === 'hr' ? 'Sada bus' : 'Bus now',
                count: filterCounts.bus,
                title:
                  lang === 'hr'
                    ? 'Samo linije koje upravo u ovom trenutku voze zamjenskim autobusom'
                    : 'Only services currently operating as a replacement bus right now',
              },
              {
                key: 'works' as const,
                label: lang === 'hr' ? 'Radovi' : 'Works',
                count: filterCounts.works,
                title:
                  lang === 'hr'
                    ? 'Sve linije s aktivnom HŽPP obavijesti o radovima ili zamjenskom busu na dijelu rute (uključuje i vlakove dok su na pruzi)'
                    : 'All services with an active HŽPP works or bus notice anywhere on their route (includes trains currently on rail)',
              },
            ]
          ).map((item) => {
            const isOn = activeFilters.has(item.key);
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => toggleFilter(item.key)}
                aria-pressed={isOn}
                title={item.title}
                className={`min-h-[34px] px-2.5 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer transition-colors ${
                  isOn
                    ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                    : 'border-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                {item.label}{' '}
                <span className="mono opacity-80">({item.count})</span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={requestLocation}
            disabled={locating}
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            <Compass size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{locating ? t.locating : 'GPS'}</span>
          </button>
        </div>
      </div>

      {/* Compact Live Network Pulse Strip */}
      {allActive.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs py-1.5 border-y border-[var(--border)]">
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--fg)]">
            <span
              className={`w-1.5 h-1.5 rounded-full bg-[var(--status-ok)] text-[var(--status-ok)] ${
                filterCounts.confirmed > 0 ? 'live-dot-pulse' : ''
              }`}
              aria-hidden="true"
            />
            <span className="mono font-bold">{allActive.length}</span>{' '}
            <span className="text-[var(--fg-muted)]">
              {lang === 'hr' ? 'aktivnih' : 'active'}
            </span>
          </span>
          {filterCounts.confirmed > 0 && (
            <>
              <span className="text-[var(--border-strong)]" aria-hidden="true">
                ·
              </span>
              <span className="inline-flex items-center gap-1 text-[var(--status-ok)] font-medium">
                <span className="mono font-bold">{filterCounts.onTime}</span>{' '}
                <span>{lang === 'hr' ? 'na vrijeme' : 'on time'}</span>
              </span>
              <span className="text-[var(--border-strong)]" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                onClick={() => toggleFilter('delayed')}
                aria-pressed={activeFilters.has('delayed')}
                className={`inline-flex items-center gap-1 font-medium cursor-pointer hover:underline ${
                  activeFilters.has('delayed')
                    ? 'text-[var(--status-danger)] underline'
                    : filterCounts.delayed > 0
                      ? 'text-[var(--status-warn)]'
                      : 'text-[var(--fg-muted)]'
                }`}
              >
                <span className="mono font-bold">{filterCounts.delayed}</span>{' '}
                <span>{lang === 'hr' ? 'kasni' : 'delayed'}</span>
              </button>
            </>
          )}
          {filterCounts.bus > 0 && (
            <>
              <span className="text-[var(--border-strong)]" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                onClick={() => toggleFilter('bus')}
                aria-pressed={activeFilters.has('bus')}
                className="inline-flex items-center gap-1 text-[var(--status-warn)] font-medium cursor-pointer hover:underline"
              >
                <Bus size={12} strokeWidth={2} aria-hidden="true" />
                <span className="mono font-bold">{filterCounts.bus}</span>{' '}
                <span>{lang === 'hr' ? 'bus' : 'bus'}</span>
              </button>
            </>
          )}
          {(() => {
            const passengerGpsRiders = allActive.reduce(
              (sum, tr) => sum + (tr.passengerGps?.contributorCount ?? 0),
              0,
            );
            if (passengerGpsRiders === 0) return null;
            return (
              <>
                <span className="text-[var(--border-strong)]" aria-hidden="true">
                  ·
                </span>
                <span className="inline-flex items-center gap-1 text-[var(--status-ok)] font-medium">
                  <span className="mono font-bold">{passengerGpsRiders}</span>{' '}
                  <span>
                    {lang === 'hr'
                      ? passengerGpsRiders === 1
                        ? 'putnik dijeli GPS'
                        : 'putnika dijeli GPS'
                      : passengerGpsRiders === 1
                        ? 'rider sharing GPS'
                        : 'riders sharing GPS'}
                  </span>
                </span>
              </>
            );
          })()}
        </div>
      )}

      {!onboard.trainNumber && likelyOnboardTrains.length > 0 && (
        <div className="card-reveal px-3.5 py-2 rounded-[var(--radius-md)] border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <Compass size={14} strokeWidth={2} className="text-[var(--status-ok)] shrink-0" aria-hidden="true" />
            <span className="font-semibold text-[var(--fg)]">
              {lang === 'hr' ? 'Najbliži vlak na tvojoj pruzi:' : 'Nearest train on your track:'}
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
                <span className="text-[var(--fg-muted)] truncate max-w-[180px]">
                  {train.originName} → {train.destinationName}
                </span>
                <span className="mono text-[11px] text-[var(--fg-subtle)]">{distToTrainKm} km</span>
                <ArrowRight size={12} strokeWidth={2} className="text-[var(--status-ok)] shrink-0" aria-hidden="true" />
              </Link>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-4 items-start">
        <RailMap
          theme={theme}
          railNetwork={railNetwork}
          trains={filtered}
          stops={selectedRouteOverlay.stops}
          networkStops={schedule?.stops}
          highlightLines={selectedRouteOverlay.highlightLines}
          busLines={selectedRouteOverlay.busLines}
          busBoardingPoints={selectedRouteOverlay.busBoardingPoints}
          contextLines={selectedRouteOverlay.contextLines}
          hasBusRouteLegend={selectedRouteOverlay.busLines.length > 0}
          hasContextLegend={selectedRouteOverlay.contextLines.length > 0}
          lastStopCoord={selectedLastStopCoord}
          confirmedStopCoord={selectedConfirmedStopCoord}
          userLocation={userLocation}
          selectedTrainNumber={selected?.trainNumber ?? null}
          fitKey={selected ? `map-train-${selected.trainNumber}` : 'map-all'}
          onSelectTrain={(tr) => setSelectedTrainNum(tr.trainNumber)}
          onOpenStation={(sid) => navigate(`/kolodvor/${encodeURIComponent(sid)}`)}
          onClearSelection={() => setSelectedTrainNum(null)}
          heightClass="h-[460px] sm:h-[580px]"
          lang={lang}
        />

        {/* Side / Bottom Live Inspector */}
        <aside className="flex flex-col gap-3">
          {selected ? (
            <div
              key={selected.trainNumber}
              className="card-reveal p-4 rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--surface)] flex flex-col gap-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="mono text-sm font-bold px-2 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-fg)]">
                  {selected.category} {selected.trainNumber}
                </span>
                <span className="mono text-xs text-[var(--fg-muted)] inline-flex items-center gap-1">
                  <Gauge size={13} strokeWidth={1.75} aria-hidden="true" />
                  {selected.passengerGps && selected.passengerGps.speedKmh !== null
                    ? `${selected.passengerGps.speedKmh} km/h`
                    : `${selected.avgSpeedKmh} km/h`}
                </span>
              </div>

              <div className="text-sm font-bold text-[var(--fg)]">
                {selected.originName} → {selected.destinationName}
              </div>

              {(selected.composition || selected.isGpsLive) && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  {selected.isGpsLive && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--status-ok-soft)] text-[var(--status-ok)] font-semibold">
                      {selected.passengerGps
                        ? lang === 'hr'
                          ? `GPS putnika · ${selected.passengerGps.contributorCount} ${
                              selected.passengerGps.contributorCount === 1 ? 'putnik' : 'putnika'
                            }`
                          : `Passenger GPS · ${selected.passengerGps.contributorCount} ${
                              selected.passengerGps.contributorCount === 1 ? 'rider' : 'riders'
                            }`
                        : t.provenanceLiveGps}
                    </span>
                  )}
                  {selected.composition && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] font-medium">
                      {lang === 'hr' ? selected.composition.labelHr : selected.composition.labelEn}
                    </span>
                  )}
                </div>
              )}

              <div className="flex flex-col gap-1.5 pt-1 border-t border-[var(--border)] text-xs">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[var(--fg-subtle)]">
                    {selected.confirmedLastStopName &&
                    selected.confirmedLastStopName === selected.lastStopName
                      ? lang === 'hr'
                        ? 'Zadnja stanica (potvrđena)'
                        : 'Last stop (confirmed)'
                      : lang === 'hr'
                        ? 'Zadnja stanica (procjena)'
                        : 'Last stop (estimated)'}
                  </span>
                  <span className="text-[var(--fg)] font-semibold text-right">
                    {selected.lastStopName ?? '—'}
                    {selected.lastStopTimeMin !== null && (
                      <span className="mono text-[var(--fg-muted)] ml-1">
                        {formatMinutesHHMM(selected.lastStopTimeMin)}
                      </span>
                    )}
                  </span>
                </div>

                {selected.confirmedLastStopName &&
                  selected.confirmedLastStopName !== selected.lastStopName && (
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[var(--fg-subtle)]">
                        {lang === 'hr'
                          ? 'Zadnja stanica (potvrđena)'
                          : 'Last stop (confirmed)'}
                      </span>
                      <span className="text-[var(--status-ok)] font-semibold text-right">
                        {selected.confirmedLastStopName}
                        {selected.confirmedLastStopTimeMin !== null && (
                          <span className="mono text-[var(--fg-muted)] ml-1">
                            {formatMinutesHHMM(selected.confirmedLastStopTimeMin)}
                          </span>
                        )}
                      </span>
                    </div>
                  )}

                <div className="flex items-start justify-between gap-2">
                  <span className="text-[var(--fg-subtle)]">
                    {lang === 'hr' ? 'Predviđena lokacija' : 'Predicted location'}
                  </span>
                  <span className="text-[var(--fg)] font-semibold text-right">
                    {selected.currentPositionLabel}
                  </span>
                </div>

                <div className="flex items-start justify-between gap-2">
                  <span className="text-[var(--fg-subtle)]">{t.nextStop}</span>
                  <span className="text-[var(--fg)] font-semibold text-right">
                    {selected.nextStopName ?? '—'}
                    {selected.nextStopTimeMin !== null && (
                      <span className="mono text-[var(--fg-muted)] ml-1">
                        {formatMinutesHHMM(selected.nextStopTimeMin)}
                      </span>
                    )}
                  </span>
                </div>
              </div>

              <div className="text-[11px] text-[var(--fg-subtle)] flex items-center gap-1.5">
                <MapPin size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>
                  {selectedRouteOverlay.stops.length}{' '}
                  {lang === 'hr'
                    ? 'stanica i stajališta označeno na karti'
                    : 'stations & halts marked on map'}
                </span>
              </div>

              {selected.hasReplacementBus && (
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--status-warn)]">
                  <Bus size={14} strokeWidth={2} aria-hidden="true" />
                  {t.busWarning}
                </div>
              )}

              <Link
                to={`/vlak/${encodeURIComponent(selected.trainNumber)}`}
                className="btn-primary !min-h-[38px] text-xs mt-1"
              >
                <span>{lang === 'hr' ? 'Otvori puni pregled vlaka' : 'Open train details'}</span>
                <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
              </Link>
            </div>
          ) : (
            <div className="px-3.5 py-2.5 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-subtle)] text-xs text-[var(--fg-muted)]">
              {lang === 'hr'
                ? 'Klikni bilo koji vlak na karti ili popisu, ili zumiraj kartu da klikneš pojedino stajalište i otvoriš red vožnje.'
                : 'Click any train on the map or list, or zoom in to click any railway stop and open its station board.'}
            </div>
          )}

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--fg-subtle)]">
                {lang === 'hr' ? 'Aktivni vlakovi na karti' : 'Active trains on map'}{' '}
                <span className="mono">({filtered.length})</span>
              </span>
            </div>
            <div className="relative">
              <Search
                size={13}
                strokeWidth={1.75}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--fg-subtle)] pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="search"
                value={listQuery}
                onChange={(e) => setListQuery(e.target.value)}
                placeholder={
                  lang === 'hr'
                    ? 'Traži broj vlaka ili stajalište…'
                    : 'Search train number or station…'
                }
                aria-label={lang === 'hr' ? 'Traži vlak ili stajalište' : 'Search train or station'}
                className="field-input !min-h-[34px] !pl-8 text-xs"
              />
            </div>

            {matchingStops.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pb-1">
                <span className="text-[11px] font-semibold text-[var(--fg-subtle)]">
                  {lang === 'hr' ? 'Kolodvori:' : 'Stations:'}
                </span>
                {matchingStops.map((st) => (
                  <Link
                    key={st.id}
                    to={`/kolodvor/${encodeURIComponent(st.id)}`}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] text-xs font-medium hover:underline"
                  >
                    <MapPin size={11} strokeWidth={2} aria-hidden="true" />
                    <span>{st.name}</span>
                  </Link>
                ))}
              </div>
            )}

            <div className="flex flex-col max-h-[380px] overflow-y-auto">
              {filtered.length === 0 ? (
                <div className="py-6 text-xs text-[var(--fg-muted)] border-t border-[var(--border)] flex flex-col items-start gap-2">
                  <span>
                    {activeFilters.size > 0 || listQuery.trim()
                      ? lang === 'hr'
                        ? 'Nema aktivnih vlakova za odabranu kombinaciju filtera.'
                        : 'No active trains match the selected filter combination.'
                      : t.noActiveTrains}
                  </span>
                  {(activeFilters.size > 0 || listQuery.trim()) && (
                    <button
                      type="button"
                      onClick={() => {
                        setActiveFilters(new Set());
                        setListQuery('');
                      }}
                      className="text-xs font-semibold text-[var(--accent-text)] hover:underline cursor-pointer"
                    >
                      {lang === 'hr' ? 'Poništi filtere' : 'Reset filters'}
                    </button>
                  )}
                </div>
              ) : (
                filtered.map((tr) => {
                  const hasDelay = typeof tr.delayMinutes === 'number' && tr.delayMinutes !== 0;
                  const tone = classifyPunctuality(
                    tr.delayMinutes,
                    tr.isLiveConfirmed,
                    Boolean(tr.isCurrentlyBus),
                  );
                  const toneHex = getPunctualityHex(tone, theme === 'dark', cvdMode);
                  return (
                    <button
                      key={tr.trainNumber}
                      type="button"
                      onClick={() => setSelectedTrainNum(tr.trainNumber)}
                      className={`hairline-row py-2 px-1.5 text-left grid grid-cols-[60px_1fr_auto] gap-2 items-center cursor-pointer transition-colors ${
                        selected?.trainNumber === tr.trainNumber
                          ? 'bg-[var(--surface)]'
                          : 'hover:bg-[var(--surface-subtle)]'
                      }`}
                    >
                      <span className="mono text-xs font-bold text-[var(--fg)] inline-flex items-center gap-1">
                        <TrainFront
                          size={12}
                          strokeWidth={1.75}
                          style={{ color: toneHex }}
                          aria-hidden="true"
                        />
                        {tr.trainNumber}
                      </span>
                      <span className="text-xs text-[var(--fg-muted)] truncate">
                        {tr.originName} → {tr.destinationName}
                      </span>
                      <span
                        className="mono text-[11px] font-semibold"
                        style={{
                          color: tr.isCurrentlyBus || hasDelay ? toneHex : 'var(--fg-subtle)',
                        }}
                      >
                        {tr.isCurrentlyBus
                          ? 'BUS'
                          : hasDelay
                            ? tr.delayMinutes! > 0
                              ? `+${tr.delayMinutes}m`
                              : `${tr.delayMinutes}m`
                            : `${tr.avgSpeedKmh}`}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </aside>
      </div>
    </main>
  );
}
