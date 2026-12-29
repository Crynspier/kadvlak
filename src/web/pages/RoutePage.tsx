import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeftRight,
  Bike,
  Bus,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Gauge,
  GitBranch,
  Map as MapIcon,
  Search,
  Share2,
  Star,
  Ticket,
  TrainFront,
} from 'lucide-react';
import {
  getAlertSummaryForTrain,
  getTrainCancellationInfo,
  isAlertReplacementBusForTrain,
} from '../../lib/alerts/alertMatcher';
import {
  applyLiveMutationsToJourneyOptions,
  type LiveMutatedJourneyOption,
} from '../../lib/alerts/routeMutations';
import { formatHumanDate, formatTransfersCount } from '../../lib/i18n';
import {
  addDaysToDateStr,
  formatDuration,
  formatMinutesHHMM,
  getScheduleDateBounds,
  getZagrebExactMinutes,
} from '../../lib/transit/calendar';
import { splitRailAndBusForSlice } from '../../lib/transit/geometry';
import { buildJourneyUrlFromOption } from '../../lib/transit/journeyTracking';
import { computeTrainSnapshot, type ActiveMapTrain } from '../../lib/transit/position';
import { classifyPunctuality, getPunctualityHex } from '../../lib/transit/punctuality';
import { evaluateTransferRisk, findJourneys } from '../../lib/transit/raptor';
import type { BusBoardingPoint } from '../../lib/transit/types';
import { RailMap, type MapRouteStop, type MapTransferStop } from '../components/LazyRailMap';
import { PageSkeleton } from '../components/PageSkeleton';
import { StationAutocomplete } from '../components/StationAutocomplete';
import { TransferGauge } from '../components/TransferGauge';
import { useApp } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { prefetchRoute } from '../utils/routePrefetch';

type JourneyTemporalState = 'past' | 'active' | 'upcoming';

export function RoutePage() {
  const {
    lang,
    t,
    theme,
    cvdMode,
    schedule,
    railNetwork,
    railSegments,
    scheduleLoading,
    alerts,
    liveByTrain,
    learnedProfiles,
    clock,
    addRecentSearch,
    isFavorite,
    toggleFavorite,
  } = useApp();
  const [searchParams, setSearchParams] = useSearchParams();

  const stops = schedule?.stops ?? [];
  const fromParam = searchParams.get('from');
  const toParam = searchParams.get('to');
  const dateParam = searchParams.get('date') || clock.dateStr;

  const initialFromIdx = useMemo(() => {
    if (!fromParam) return null;
    const idx = stops.findIndex((s) => s.id === fromParam || s.name === fromParam);
    return idx >= 0 ? idx : null;
  }, [stops, fromParam]);

  const initialToIdx = useMemo(() => {
    if (!toParam) return null;
    const idx = stops.findIndex((s) => s.id === toParam || s.name === toParam);
    return idx >= 0 ? idx : null;
  }, [stops, toParam]);

  const [draftFromIdx, setDraftFromIdx] = useState<number | null>(initialFromIdx);
  const [draftToIdx, setDraftToIdx] = useState<number | null>(initialToIdx);
  const [draftDate, setDraftDate] = useState(dateParam);

  useEffect(() => {
    setDraftFromIdx(initialFromIdx);
    setDraftToIdx(initialToIdx);
    setDraftDate(dateParam);
    setSimDelayMin(0);
    setExpandedId(null);
    setMapJourneyId(null);
    setShowPast(false);
    setDirectOnly(false);
  }, [initialFromIdx, initialToIdx, dateParam]);
  const [simDelayMin, setSimDelayMin] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [mapJourneyId, setMapJourneyId] = useState<string | null>(null);
  const [showPast, setShowPast] = useState(false);
  const [directOnly, setDirectOnly] = useState(false);
  const [routeCopied, setRouteCopied] = useState(false);
  const [swapTurns, setSwapTurns] = useState(0);
  const [liveExactMin, setLiveExactMin] = useState<number>(() => getZagrebExactMinutes());

  const activeFromIdx = initialFromIdx;
  const activeToIdx = initialToIdx;
  const isToday = dateParam === clock.dateStr;
  const tomorrowStr = addDaysToDateStr(clock.dateStr, 1);

  // Smooth 1s client-side motion ticker ONLY when an inline full-journey map is open on today's date (pauses in background tabs)
  useEffect(() => {
    if (!mapJourneyId || !isToday) return;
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
  }, [mapJourneyId, isToday]);

  // Full-day RAPTOR search (00:00..23:59) + automatic on-the-fly HŽPP disruption morphing
  const { journeys: allJourneys, corridorIncidents } = useMemo(() => {
    if (!schedule || activeFromIdx === null || activeToIdx === null) {
      return { journeys: [] as LiveMutatedJourneyOption[], corridorIncidents: [] };
    }
    const raw = findJourneys(schedule, {
      fromStopIdx: activeFromIdx,
      toStopIdx: activeToIdx,
      dateStr: dateParam,
      departureMin: 0,
      minTransferMin: 0,
      maxTransfers: 3,
      alerts,
      simulatedFirstLegDelayMin: simDelayMin,
    });
    return applyLiveMutationsToJourneyOptions(schedule, raw, alerts, dateParam);
  }, [schedule, activeFromIdx, activeToIdx, dateParam, alerts, simDelayMin]);

  const hasDirectAndTransfer = useMemo(() => {
    let hasDirect = false;
    let hasTransfer = false;
    for (const j of allJourneys) {
      if (j.transfers.length === 0) hasDirect = true;
      else hasTransfer = true;
      if (hasDirect && hasTransfer) return true;
    }
    return false;
  }, [allJourneys]);

  const directCount = useMemo(
    () => allJourneys.filter((j) => j.transfers.length === 0).length,
    [allJourneys],
  );

  const visibleJourneys = useMemo(
    () => (directOnly && hasDirectAndTransfer ? allJourneys.filter((j) => j.transfers.length === 0) : allJourneys),
    [allJourneys, directOnly, hasDirectAndTransfer],
  );

  const classified = useMemo(() => {
    const past: LiveMutatedJourneyOption[] = [];
    const active: LiveMutatedJourneyOption[] = [];
    const upcoming: LiveMutatedJourneyOption[] = [];

    for (const j of visibleJourneys) {
      if (dateParam < clock.dateStr) {
        past.push(j);
      } else if (!isToday) {
        upcoming.push(j);
      } else {
        const firstLeg = j.legs[0];
        const lastLeg = j.legs[j.legs.length - 1];
        const firstDelay = firstLeg ? liveByTrain[firstLeg.trainNumber]?.delayMinutes ?? 0 : 0;
        const lastDelay = lastLeg ? liveByTrain[lastLeg.trainNumber]?.delayMinutes ?? 0 : 0;
        const effectiveDep = j.depMin + Math.max(0, firstDelay);
        const effectiveArr = j.arrMin + Math.max(0, lastDelay);
        if (effectiveArr < clock.minutesOfDay) {
          past.push(j);
        } else if (effectiveDep <= clock.minutesOfDay && effectiveArr >= clock.minutesOfDay) {
          active.push(j);
        } else {
          upcoming.push(j);
        }
      }
    }
    return { past, active, upcoming };
  }, [visibleJourneys, dateParam, isToday, clock.dateStr, clock.minutesOfDay, liveByTrain]);

  const fromStop = activeFromIdx !== null ? stops[activeFromIdx] : null;
  const toStop = activeToIdx !== null ? stops[activeToIdx] : null;

  useDocumentTitle(
    fromStop && toStop ? `${fromStop.name} → ${toStop.name}` : lang === 'hr' ? 'Relacija' : 'Route',
  );

  const scheduleBounds = useMemo(() => getScheduleDateBounds(schedule), [schedule]);
  const isAfterScheduleEnd = Boolean(scheduleBounds && dateParam > scheduleBounds.maxDateStr);
  const isBeforeScheduleStart = Boolean(scheduleBounds && dateParam < scheduleBounds.minDateStr);

  const handleShareRoute = async () => {
    const shareUrl = window.location.href;
    const shareTitle =
      fromStop && toStop ? `Kadvlak · ${fromStop.name} → ${toStop.name}` : 'Kadvlak';
    if (navigator.share) {
      try {
        await navigator.share({
          title: shareTitle,
          text:
            fromStop && toStop
              ? `${fromStop.name} → ${toStop.name} (${dateParam})`
              : undefined,
          url: shareUrl,
        });
        return;
      } catch {
        // Fallback to clipboard
      }
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      setRouteCopied(true);
      window.setTimeout(() => setRouteCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (draftFromIdx === null || draftToIdx === null || draftFromIdx === draftToIdx) return;
    const fStop = stops[draftFromIdx];
    const tStop = stops[draftToIdx];
    if (!fStop || !tStop) return;
    const next = new URLSearchParams({
      from: fStop.id,
      to: tStop.id,
      date: draftDate,
    });
    setSearchParams(next);
    setMapJourneyId(null);
    addRecentSearch({
      type: 'route',
      label: `${fStop.name} → ${tStop.name}`,
      url: `/relacija?${next.toString()}`,
      dateStr: draftDate,
    });
  };

  // Memoize static route geometry & stops for the currently open quick-map journey so 1s live motion
  // NEVER forces RailMap to re-upload and re-tile static GeoJSON layers every second!
  const openMapJourney = useMemo(
    () => (mapJourneyId ? allJourneys.find((j) => j.id === mapJourneyId) ?? null : null),
    [mapJourneyId, allJourneys],
  );

  const staticOpenMapData = useMemo(() => {
    if (!schedule || !openMapJourney) return null;
    const highlightLines: [number, number][][] = [];
    const contextLines: [number, number][][] = [];
    const busLines: [number, number][][] = [];
    const busBoardingPoints: BusBoardingPoint[] = [];
    const seenBoardingStopIds = new Set<string>();
    const routeStops: MapRouteStop[] = [];
    const seenStopIds = new Set<string>();

    for (let legIdx = 0; legIdx < openMapJourney.legs.length; legIdx++) {
      const leg = openMapJourney.legs[legIdx];
      const trip = schedule.trips[leg.tripIndex];
      if (!trip) continue;

      const split = splitRailAndBusForSlice(
        schedule,
        railSegments,
        leg.stopSliceIndices,
        leg.matchedAlerts,
        false,
        leg.trainNumber,
      );
      highlightLines.push(...split.highlightLines);
      busLines.push(...split.busLines);
      contextLines.push(...split.contextLines);
      for (const bp of split.busBoardingPoints) {
        if (!seenBoardingStopIds.has(bp.stopId)) {
          seenBoardingStopIds.add(bp.stopId);
          busBoardingPoints.push(bp);
        }
      }

      const boardPos = trip.s.indexOf(leg.fromStopIdx);
      for (let i = 0; i < leg.stopSliceIndices.length; i++) {
        const sIdx = leg.stopSliceIndices[i];
        const s = schedule.stops[sIdx];
        if (!s || seenStopIds.has(s.id)) continue;
        seenStopIds.add(s.id);
        const isLegEnd = i === leg.stopSliceIndices.length - 1;
        const timeAtStop =
          boardPos >= 0
            ? isLegEnd
              ? trip.a[boardPos + i]
              : trip.d[boardPos + i]
            : isLegEnd
              ? leg.arrMin
              : leg.depMin;
        routeStops.push({
          id: s.id,
          name: s.name,
          lat: s.lat,
          lon: s.lon,
          timeLabel: formatMinutesHHMM(timeAtStop),
          status: isToday && clock.minutesOfDay >= timeAtStop ? 'passed' : 'upcoming',
          isEndpoint:
            (legIdx === 0 && i === 0) ||
            (legIdx === openMapJourney.legs.length - 1 && isLegEnd),
        });
      }
    }

    const transferStops: MapTransferStop[] = openMapJourney.transfers.map((tr) => {
      const s = schedule.stops[tr.stationIdx];
      return {
        lat: s.lat,
        lon: s.lon,
        name: tr.stationName,
        label: `${tr.stationName} · ${tr.effectiveWaitMin}m`,
        risk: tr.risk,
      };
    });

    return {
      highlightLines,
      contextLines,
      busLines,
      busBoardingPoints,
      routeStops,
      transferStops,
    };
  }, [schedule, openMapJourney, railSegments, isToday, clock.minutesOfDay]);

  const liveOpenMapTrains = useMemo<ActiveMapTrain[]>(() => {
    if (!schedule || !openMapJourney || !isToday) return [];
    const liveTrains: ActiveMapTrain[] = [];
    for (const leg of openMapJourney.legs) {
      const snap = computeTrainSnapshot(
        schedule,
        leg.tripIndex,
        dateParam,
        liveExactMin,
        true,
        alerts,
        liveByTrain[leg.trainNumber] ?? null,
        railSegments,
        { includeTrackCoords: false, learned: learnedProfiles },
      );
      if (snap.runState === 'running') {
        liveTrains.push({
          tripIndex: snap.tripIndex,
          trainNumber: snap.trainNumber,
          category: snap.category,
          originName: snap.originName,
          destinationName: snap.destinationName,
          lat: snap.lat,
          lon: snap.lon,
          bearingDeg: snap.bearingDeg,
          progressRatio: snap.progressRatio,
          currentPositionLabel: snap.currentPositionLabel,
          lastStopName: snap.lastStopName,
          lastStopLat: snap.lastStopLat,
          lastStopLon: snap.lastStopLon,
          lastStopTimeMin: snap.lastStopTimeMin,
          confirmedLastStopName: snap.confirmedLastStopName,
          confirmedLastStopLat: snap.confirmedLastStopLat,
          confirmedLastStopLon: snap.confirmedLastStopLon,
          confirmedLastStopTimeMin: snap.confirmedLastStopTimeMin,
          nextStopName: snap.nextStopName,
          nextStopTimeMin: snap.nextStopTimeMin,
          delayMinutes: snap.delayMinutes,
          hasReplacementBus: snap.hasReplacementBus,
          isCurrentlyBus: snap.isCurrentlyBus,
          hasAlert: snap.alerts.length > 0,
          avgSpeedKmh: snap.overallAvgSpeedKmh,
          provenance: snap.provenance,
          isLiveConfirmed: snap.isLiveConfirmed,
        });
      }
    }
    return liveTrains;
  }, [schedule, openMapJourney, isToday, dateParam, liveExactMin, alerts, liveByTrain, railSegments, learnedProfiles]);

  const TRANSFER_RISK_RANK: Record<string, number> = {
    safe: 0,
    tight: 1,
    risky: 2,
    missed: 3,
  };

  const renderJourneyRow = (journey: LiveMutatedJourneyOption, state: JourneyTemporalState) => {
    const isOpen = expandedId === journey.id;
    const isMapOpen = mapJourneyId === journey.id;
    const isPast = state === 'past';
    const isActive = state === 'active';

    // Reflect live delays in transfer risk on today's journeys when simulation is at 0 (matches JourneyPage!)
    const effectiveTransfers = journey.transfers.map((tr, idx) => {
      if (!isToday || isPast || simDelayMin > 0) return tr;
      const incLeg = journey.legs[idx];
      const outLeg = journey.legs[idx + 1];
      const incLive = incLeg ? liveByTrain[incLeg.trainNumber]?.delayMinutes ?? null : null;
      const outLive = outLeg ? liveByTrain[outLeg.trainNumber]?.delayMinutes ?? null : null;
      if (incLive === null && outLive === null) return tr;
      const incDelay = Math.max(incLive ?? 0, incLeg?.estimatedDelayMin ?? 0);
      const outDelay = outLive ?? outLeg?.estimatedDelayMin ?? 0;
      const netDelay = incDelay - outDelay;
      const liveEffWait = tr.scheduledWaitMin - netDelay;
      return {
        ...tr,
        incomingDelayMin: Math.max(0, netDelay),
        effectiveWaitMin: liveEffWait,
        risk: evaluateTransferRisk(tr.scheduledWaitMin, netDelay, tr.affectedByBus, tr.isTimedConnection),
      };
    });

    const tightestTransfer = effectiveTransfers.reduce<typeof effectiveTransfers[0] | null>(
      (worst, tr) => {
        if (!worst) return tr;
        const rDiff = (TRANSFER_RISK_RANK[tr.risk] ?? 0) - (TRANSFER_RISK_RANK[worst.risk] ?? 0);
        if (rDiff !== 0) return rDiff > 0 ? tr : worst;
        return tr.effectiveWaitMin < worst.effectiveWaitMin ? tr : worst;
      },
      null,
    );
    const mapData =
      isOpen && isMapOpen && staticOpenMapData && openMapJourney?.id === journey.id
        ? { ...staticOpenMapData, liveTrains: liveOpenMapTrains }
        : null;

    const legCancellations = journey.legs.map((leg) => {
      const handledBySplit = journey.liveMutations?.some(
        (m) =>
          (m.kind === 'split_train_then_bus' ||
            m.kind === 'split_bus_then_train' ||
            m.kind === 'split_midroute_pickup') &&
          m.originalTrainNumber === leg.trainNumber,
      );
      if (handledBySplit) return null;
      return getTrainCancellationInfo(alerts, leg.trainNumber, dateParam);
    });
    const anyCancelled = legCancellations.some(Boolean);
    const firstConfirmedStop =
      isToday && !isPast
        ? journey.legs
            .map((leg) => liveByTrain[leg.trainNumber]?.confirmedStopName ?? null)
            .find((s): s is string => Boolean(s)) ?? null
        : null;

    return (
      <div
        key={journey.id}
        className={`hairline-row cv-auto ${isPast ? 'opacity-65' : ''}`}
      >
        <button
          type="button"
          onClick={() => setExpandedId(isOpen ? null : journey.id)}
          aria-expanded={isOpen}
          className="w-full text-left py-3 sm:py-3.5 px-1.5 flex flex-col gap-2 sm:grid sm:grid-cols-[142px_1fr_115px_132px_28px] sm:gap-4 sm:items-center hover:bg-[var(--surface-subtle)] cursor-pointer transition-colors"
        >
          {/* Line 1 on mobile (Col 1 on desktop): Departure -> Arrival + Mobile right-aligned Duration & Chevron */}
          <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
            <div className="flex items-center gap-2 sm:flex-col sm:items-start sm:gap-0.5 min-w-0">
              <div className="flex items-baseline gap-1.5 mono">
                <span className="text-[17px] sm:text-lg font-bold text-[var(--fg)] tracking-tight">
                  {formatMinutesHHMM(journey.depMin)}
                </span>
                <span className="text-[var(--fg-subtle)] text-sm">→</span>
                <span className="text-[17px] sm:text-lg font-bold text-[var(--fg)] tracking-tight">
                  {formatMinutesHHMM(journey.arrMin)}
                  {journey.arrMin >= 1440 && (
                    <sup
                      className="text-[10px] font-semibold text-[var(--fg-subtle)] ml-0.5"
                      title={lang === 'hr' ? 'Dolazak idućeg dana' : 'Next-day arrival'}
                    >
                      +{Math.floor(journey.arrMin / 1440)}
                    </sup>
                  )}
                </span>
              </div>
              {isActive && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent-text)] shrink-0">
                  <Clock size={11} strokeWidth={2} aria-hidden="true" />
                  <span className="hidden sm:inline">
                    {lang === 'hr' ? 'U vožnji sada' : 'In progress now'}
                  </span>
                  <span className="sm:hidden">{lang === 'hr' ? 'Uživo' : 'Live'}</span>
                </span>
              )}
              {isPast && (
                <span className="text-[11px] text-[var(--fg-subtle)] shrink-0">
                  {lang === 'hr' ? 'Završeno' : 'Finished'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 sm:hidden shrink-0">
              <span className="mono text-xs font-semibold text-[var(--fg-muted)]">
                {formatDuration(journey.totalDurationMin, lang)}
              </span>
              <ChevronDown
                size={15}
                className="chevron-rotate text-[var(--fg-subtle)]"
                data-open={isOpen}
                aria-hidden="true"
              />
            </div>
          </div>

          {/* Line 2 on mobile (Cols 2-4 on desktop): Train badges + Transfer/Bus status */}
          <div className="flex items-center justify-between gap-2 sm:contents">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              {journey.legs.map((leg, i) => {
                const liveDelay =
                  isToday && !isPast ? liveByTrain[leg.trainNumber]?.delayMinutes ?? null : null;
                const cancelInfo = legCancellations[i];
                return (
                  <span key={`${leg.trainNumber}-${i}`} className="inline-flex items-center gap-1 text-xs">
                    {i > 0 && <span className="text-[var(--fg-subtle)]">→</span>}
                    <span
                      className={`mono font-semibold px-1.5 py-0.5 rounded border inline-flex items-center gap-1 ${
                        cancelInfo
                          ? 'bg-[var(--status-danger-soft)] border-[var(--status-danger)]/40 text-[var(--status-danger)]'
                          : 'bg-[var(--surface)] border-[var(--border)] text-[var(--fg)]'
                      }`}
                    >
                      <span className={cancelInfo ? 'line-through' : undefined}>
                        {leg.category} {leg.trainNumber}
                      </span>
                      {cancelInfo?.replacementTrain && (
                        <span className="text-[11px] font-bold text-[var(--accent-text)]">
                          → {cancelInfo.replacementTrain}
                        </span>
                      )}
                      {!cancelInfo && liveDelay !== null && liveDelay !== 0 && (
                        <span
                          className="text-[11px] font-bold"
                          style={{
                            color: getPunctualityHex(
                              classifyPunctuality(liveDelay, true, false),
                              theme === 'dark',
                              cvdMode,
                            ),
                          }}
                        >
                          {liveDelay > 0 ? `+${liveDelay}m` : `${liveDelay}m`}
                        </span>
                      )}
                    </span>
                  </span>
                );
              })}
              <span className="text-xs text-[var(--fg-muted)]">
                · {formatTransfersCount(journey.transfers.length, lang)}
              </span>
              {firstConfirmedStop && !anyCancelled && (
                <span
                  title={
                    lang === 'hr'
                      ? `Zadnji potvrđeni kolodvor: ${firstConfirmedStop}`
                      : `Last confirmed station: ${firstConfirmedStop}`
                  }
                  className="text-[11px] text-[var(--status-ok)] font-medium truncate max-w-[140px]"
                >
                  · {firstConfirmedStop}
                </span>
              )}
              {journey.liveMutations && journey.liveMutations.length > 0 && (
                <span
                  title={
                    lang === 'hr'
                      ? journey.liveMutations[0].summaryHr
                      : journey.liveMutations[0].summaryEn
                  }
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-semibold bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                >
                  <AlertTriangle size={11} strokeWidth={2} aria-hidden="true" />
                  {lang === 'hr' ? 'Izmijenjeno danas' : 'Updated today'}
                </span>
              )}
              {anyCancelled && (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-semibold bg-[var(--status-danger-soft)] text-[var(--status-danger)]">
                  {lang === 'hr' ? 'Izostaje' : 'Cancelled'}
                </span>
              )}
              {journey.hasReplacementBus && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-semibold bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
                  <Bus size={12} strokeWidth={2} aria-hidden="true" />
                  BUS
                </span>
              )}
            </div>

            <div className="hidden sm:flex sm:flex-col items-start gap-0.5">
              <span className="mono text-sm font-semibold text-[var(--fg)]">
                {formatDuration(journey.totalDurationMin, lang)}
              </span>
              <span className="mono text-xs text-[var(--fg-subtle)]">
                {journey.avgSpeedKmh} km/h · {journey.totalDistanceKm} km
              </span>
            </div>

            <div className="shrink-0 sm:text-right">
              {tightestTransfer ? (
                <TransferGauge transfer={tightestTransfer} compact />
              ) : journey.hasDisruption ? (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--status-warn)]">
                  <AlertTriangle size={13} strokeWidth={2} aria-hidden="true" />
                  {t.worksWarning}
                </span>
              ) : (
                <span className="text-xs text-[var(--status-ok)] font-medium">
                  {lang === 'hr' ? 'Izravno' : 'Direct'}
                </span>
              )}
            </div>
          </div>

          <div className="hidden sm:flex justify-end text-[var(--fg-subtle)]">
            <ChevronDown
              size={16}
              className="chevron-rotate"
              data-open={isOpen}
              aria-hidden="true"
            />
          </div>
        </button>

        <div className="collapsible-grid" data-open={isOpen}>
          <div className="collapsible-inner">
            <div className="pb-4 pt-2.5 px-2 sm:px-4 flex flex-col gap-3 bg-[var(--surface-subtle)] border-t border-[var(--border)]">
              {journey.liveMutations && journey.liveMutations.length > 0 && (
                <div className="rounded-[var(--radius-sm)] border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2.5 py-1.5 text-xs text-[var(--fg)] flex items-start gap-2">
                  <AlertTriangle
                    size={13}
                    strokeWidth={2}
                    className="text-[var(--status-warn)] shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <span>
                    {lang === 'hr'
                      ? journey.liveMutations[0].summaryHr
                      : journey.liveMutations[0].summaryEn}
                  </span>
                </div>
              )}
              {/* Full-journey tracking & inline map action bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--border)]">
                <div className="flex flex-wrap items-center gap-2">
                  {schedule && (
                    <Link
                      to={buildJourneyUrlFromOption(schedule, journey, dateParam)}
                      className="btn-primary !min-h-[34px] !px-3 text-xs"
                    >
                      <TrainFront size={14} strokeWidth={2} aria-hidden="true" />
                      <span>
                        {lang === 'hr' ? 'Prati cijelo putovanje →' : 'Track full journey →'}
                      </span>
                    </Link>
                  )}
                  <button
                    type="button"
                    onClick={() => setMapJourneyId(isMapOpen ? null : journey.id)}
                    className={`btn-ghost !min-h-[34px] !px-2.5 text-xs ${
                      isMapOpen ? '!border-[var(--accent)] !text-[var(--accent-text)]' : ''
                    }`}
                  >
                    <MapIcon size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>
                      {isMapOpen
                        ? lang === 'hr'
                          ? 'Sakrij kartu'
                          : 'Hide map'
                        : lang === 'hr'
                          ? 'Brza karta'
                          : 'Quick map'}
                    </span>
                  </button>
                </div>
                <span className="mono text-[11px] text-[var(--fg-subtle)] sm:hidden">
                  {journey.totalDistanceKm} km · {journey.avgSpeedKmh} km/h
                </span>
              </div>

            {mapData && (
              <RailMap
                theme={theme}
                railNetwork={railNetwork}
                trains={mapData.liveTrains}
                stops={mapData.routeStops}
                highlightLines={mapData.highlightLines}
                contextLines={mapData.contextLines}
                busLines={mapData.busLines}
                busBoardingPoints={mapData.busBoardingPoints}
                hasContextLegend={mapData.contextLines.length > 0}
                hasBusRouteLegend={mapData.busLines.length > 0}
                transferStops={mapData.transferStops}
                fitKey={`journey-${journey.id}`}
                heightClass="h-[340px]"
                lang={lang}
              />
            )}

            {journey.legs.map((leg, legIdx) => {
              const legFromId = stops[leg.fromStopIdx]?.id ?? '';
              const legToId = stops[leg.toStopIdx]?.id ?? '';
              const legTrip = schedule?.trips[leg.tripIndex];
              const isSubSegment = Boolean(
                legTrip &&
                  (legTrip.s[0] !== leg.fromStopIdx ||
                    legTrip.s[legTrip.s.length - 1] !== leg.toStopIdx),
              );
              const scopedTrainUrl = `/vlak/${encodeURIComponent(leg.trainNumber)}?date=${encodeURIComponent(dateParam)}&from=${encodeURIComponent(legFromId)}&to=${encodeURIComponent(legToId)}`;
              const fullTrainUrl = `/vlak/${encodeURIComponent(leg.trainNumber)}?date=${encodeURIComponent(dateParam)}`;

              return (
                <div key={`${leg.trainNumber}-${legIdx}`} className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <TrainFront
                        size={15}
                        strokeWidth={1.75}
                        className="text-[var(--accent-text)] shrink-0"
                        aria-hidden="true"
                      />
                      <Link
                        to={scopedTrainUrl}
                        onPointerEnter={() => prefetchRoute('/vlak')}
                        onTouchStart={() => prefetchRoute('/vlak')}
                        className={`mono text-sm font-bold hover:underline ${
                          legCancellations[legIdx]
                            ? 'line-through text-[var(--status-danger)]'
                            : 'text-[var(--accent-text)]'
                        }`}
                      >
                        {leg.category} {leg.trainNumber}
                      </Link>
                      {legCancellations[legIdx]?.replacementTrain && (
                        <Link
                          to={`/vlak/${encodeURIComponent(legCancellations[legIdx]!.replacementTrain!)}?date=${encodeURIComponent(dateParam)}`}
                          onPointerEnter={() => prefetchRoute('/vlak')}
                          className="mono text-xs font-bold px-1.5 py-0.5 rounded bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] hover:underline shrink-0"
                        >
                          {lang === 'hr' ? 'Zamjena:' : 'Replacement:'} {legCancellations[legIdx]!.replacementTrain}
                        </Link>
                      )}
                      <span className="text-sm font-medium text-[var(--fg)] truncate">
                        {leg.fromStopName} → {leg.toStopName}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--fg-muted)] mono">
                      <span>
                        {formatMinutesHHMM(leg.depMin)}
                        {leg.depMin >= 1440 ? ` (+${Math.floor(leg.depMin / 1440)})` : ''} →{' '}
                        {formatMinutesHHMM(leg.arrMin)}
                        {leg.arrMin >= 1440 ? ` (+${Math.floor(leg.arrMin / 1440)})` : ''} (
                        {formatDuration(leg.durationMin, lang)})
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Gauge size={13} strokeWidth={1.75} aria-hidden="true" />
                        {leg.avgSpeedKmh} km/h
                      </span>
                      <span>
                        {leg.stopCount} {t.stopsCount}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[var(--fg-muted)] pl-6">
                    {leg.lowFloor ? (
                      <span
                        title={
                          lang === 'hr'
                            ? 'Niskopodni ulaz bez stepenica (potvrđeno u HŽPP voznom redu)'
                            : 'Step-free low-floor boarding (confirmed in HŽPP timetable)'
                        }
                        className="inline-flex items-center gap-1 text-[var(--status-ok)]"
                      >
                        <TrainFront size={13} strokeWidth={1.75} aria-hidden="true" />
                        {t.lowFloorYes}
                      </span>
                    ) : leg.lowFloorStatus === 2 ? (
                      <span className="inline-flex items-center gap-1 text-[var(--fg-subtle)]">
                        <TrainFront size={13} strokeWidth={1.75} aria-hidden="true" />
                        {t.lowFloorNo}
                      </span>
                    ) : null}
                    {leg.bikesAllowed ? (
                      <span className="inline-flex items-center gap-1 text-[var(--fg)]">
                        <Bike size={13} strokeWidth={1.75} aria-hidden="true" />
                        {t.bikesYes}
                      </span>
                    ) : leg.bikesStatus === 2 ? (
                      <span className="inline-flex items-center gap-1 text-[var(--fg-subtle)]">
                        <Bike size={13} strokeWidth={1.75} aria-hidden="true" />
                        {t.bikesNo}
                      </span>
                    ) : null}
                    <Link
                      to={isSubSegment ? scopedTrainUrl : fullTrainUrl}
                      className="text-[var(--accent-text)] hover:underline font-medium"
                    >
                      {isSubSegment
                        ? lang === 'hr'
                          ? `Tvoja dionica (${leg.fromStopName} → ${leg.toStopName})`
                          : `Your leg (${leg.fromStopName} → ${leg.toStopName})`
                        : lang === 'hr'
                          ? 'Stanice i karta vlaka'
                          : 'Train stops & map'}{' '}
                      →
                    </Link>
                    {isSubSegment && (
                      <Link
                        to={fullTrainUrl}
                        className="text-[var(--fg-subtle)] hover:text-[var(--fg)] hover:underline"
                      >
                        {lang === 'hr' ? 'Cijela ruta vlaka' : 'Full train route'}
                      </Link>
                    )}
                  </div>

                  {leg.matchedAlerts.length > 0 && (() => {
                    const primaryAlert =
                      leg.matchedAlerts.find((a) => isAlertReplacementBusForTrain(a, leg.trainNumber)) ??
                      leg.matchedAlerts[0];
                    const primaryIsBus = isAlertReplacementBusForTrain(primaryAlert, leg.trainNumber);
                    return (
                      <div className="ml-6 px-3 py-2 rounded-[var(--radius-sm)] bg-[var(--status-warn-soft)] text-xs text-[var(--status-warn)] flex flex-col gap-1.5">
                        <div className="flex items-start gap-2">
                          {primaryIsBus ? (
                            <Bus size={14} strokeWidth={2} className="shrink-0 mt-0.5" aria-hidden="true" />
                          ) : (
                            <AlertTriangle size={14} strokeWidth={2} className="shrink-0 mt-0.5" aria-hidden="true" />
                          )}
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5 font-semibold">
                              <span>{primaryAlert.title}</span>
                              {primaryAlert.timeWindow && (
                                <span className="mono font-normal opacity-90">
                                  ({primaryAlert.timeWindow})
                                </span>
                              )}
                              {primaryAlert.busDistanceKm ? (
                                <span className="mono font-normal opacity-90">
                                  · {primaryAlert.busDistanceKm} km {lang === 'hr' ? 'cestom' : 'by road'}
                                </span>
                              ) : null}
                            </div>
                            <div className="text-[var(--fg-muted)] mt-0.5">
                              {getAlertSummaryForTrain(primaryAlert, leg.trainNumber)}
                            </div>
                          </div>
                        </div>

                        {((primaryAlert.busStopLocations && primaryAlert.busStopLocations.length > 0) ||
                          (primaryAlert.corridorStopNames && primaryAlert.corridorStopNames.length > 0)) && (
                          <details className="pl-5 text-[var(--fg-muted)]">
                            <summary className="cursor-pointer font-medium text-[var(--fg)] hover:underline">
                              {lang === 'hr'
                                ? `Stajališta zamjenskog autobusa (${
                                    primaryAlert.busStopLocations?.length ??
                                    primaryAlert.corridorStopNames?.length ??
                                    0
                                  })`
                                : `Replacement bus stops (${
                                    primaryAlert.busStopLocations?.length ??
                                    primaryAlert.corridorStopNames?.length ??
                                    0
                                  })`}
                            </summary>
                            <ul className="mt-1.5 mb-0 pl-4 flex flex-col gap-0.5 text-[11px] leading-relaxed">
                              {(primaryAlert.busStopLocations &&
                              primaryAlert.busStopLocations.length > 0
                                ? primaryAlert.busStopLocations
                                : primaryAlert.corridorStopNames ?? []
                              ).map((stopNote, idx) => (
                                <li key={idx}>{stopNote}</li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </div>
                    );
                  })()}

                  {legIdx < effectiveTransfers.length && (
                    <div className="ml-6">
                      <TransferGauge transfer={effectiveTransfers[legIdx]} />
                    </div>
                  )}
                </div>
              );
            })}
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-5">
      {/* Compact Route Search Header — Date only, zero minTransfer clutter */}
      <form
        id="route-search-form"
        onSubmit={submitSearch}
        className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4 flex flex-col gap-3"
      >
        <div className="relative grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-2 md:gap-2.5 items-end">
          <div className="pr-12 md:pr-0">
            <StationAutocomplete
              id="route-from-input"
              label={lang === 'hr' ? 'Polazak' : 'From'}
              placeholder={t.fromPlaceholder}
              stops={stops}
              selectedIdx={draftFromIdx}
              onSelect={(idx) => setDraftFromIdx(idx)}
            />
          </div>
          <button
            type="button"
            onClick={() => {
              setDraftFromIdx(draftToIdx);
              setDraftToIdx(draftFromIdx);
              setSwapTurns((n) => n + 1);
            }}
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
              id="route-to-input"
              label={lang === 'hr' ? 'Odredište' : 'To'}
              placeholder={t.toPlaceholder}
              stops={stops}
              selectedIdx={draftToIdx}
              onSelect={(idx) => setDraftToIdx(idx)}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setDraftDate(clock.dateStr)}
            className={`min-h-[36px] px-2.5 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
              draftDate === clock.dateStr
                ? 'border-[var(--border-strong)] bg-[var(--bg)] text-[var(--fg)]'
                : 'border-transparent text-[var(--fg-muted)]'
            }`}
          >
            {t.today}
          </button>
          <button
            type="button"
            onClick={() => setDraftDate(tomorrowStr)}
            className={`min-h-[36px] px-2.5 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
              draftDate === tomorrowStr
                ? 'border-[var(--border-strong)] bg-[var(--bg)] text-[var(--fg)]'
                : 'border-transparent text-[var(--fg-muted)]'
            }`}
          >
            {t.tomorrow}
          </button>

          <input
            id="route-travel-date"
            name="date"
            type="date"
            value={draftDate}
            onChange={(e) => {
              if (e.target.value) setDraftDate(e.target.value);
            }}
            onClick={(e) => {
              try {
                e.currentTarget.showPicker?.();
              } catch {
                // Ignore browsers without showPicker
              }
            }}
            aria-label={lang === 'hr' ? 'Datum putovanja' : 'Travel date'}
            className="field-input !w-auto !min-h-[36px] mono text-xs cursor-pointer"
          />

          <button type="submit" className="btn-primary !min-h-[38px] ml-auto">
            <Search size={15} strokeWidth={2} aria-hidden="true" />
            <span>{t.searchAction}</span>
          </button>
        </div>
      </form>

      {/* Route Title & Delay Risk Simulator */}
      {fromStop && toStop && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-1.5 min-w-0">
            <h1 className="text-xl sm:text-2xl font-bold text-[var(--fg)]">
              {fromStop.name} → {toStop.name}
            </h1>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  toggleFavorite({
                    id: `route:${fromStop.id}->${toStop.id}`,
                    type: 'route',
                    label: `${fromStop.name} → ${toStop.name}`,
                    url: `/relacija?from=${encodeURIComponent(fromStop.id)}&to=${encodeURIComponent(toStop.id)}`,
                  })
                }
                aria-pressed={isFavorite(`route:${fromStop.id}->${toStop.id}`)}
                aria-label={
                  isFavorite(`route:${fromStop.id}->${toStop.id}`)
                    ? lang === 'hr'
                      ? 'Ukloni iz spremljenih'
                      : 'Remove from saved'
                    : lang === 'hr'
                      ? 'Spremi relaciju'
                      : 'Save route'
                }
                className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
              >
                <Star
                  size={14}
                  strokeWidth={1.75}
                  className={
                    isFavorite(`route:${fromStop.id}->${toStop.id}`)
                      ? 'text-[var(--status-warn)] fill-current'
                      : ''
                  }
                  aria-hidden="true"
                />
                <span>
                  {isFavorite(`route:${fromStop.id}->${toStop.id}`)
                    ? lang === 'hr'
                      ? 'Spremljeno'
                      : 'Saved'
                    : lang === 'hr'
                      ? 'Spremi'
                      : 'Save'}
                </span>
              </button>
              <button
                type="button"
                onClick={handleShareRoute}
                className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
                aria-label={routeCopied ? t.copiedLink : t.share}
              >
                {routeCopied ? (
                  <Check size={14} strokeWidth={2} className="text-[var(--status-ok)]" aria-hidden="true" />
                ) : (
                  <Share2 size={14} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span>{routeCopied ? t.copiedLink : t.share}</span>
              </button>
              <a
                href="https://prodaja.hzpp.hr/"
                target="_blank"
                rel="noopener noreferrer"
                className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
              >
                <Ticket size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{lang === 'hr' ? 'Kupi kartu' : 'Buy ticket'}</span>
              </a>
              <Link
                to={`/relacija?from=${encodeURIComponent(toStop.id)}&to=${encodeURIComponent(fromStop.id)}&date=${encodeURIComponent(dateParam)}`}
                className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
                title={
                  lang === 'hr'
                    ? `Povratni smjer: ${toStop.name} → ${fromStop.name}`
                    : `Return trip: ${toStop.name} → ${fromStop.name}`
                }
              >
                <ArrowLeftRight size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{lang === 'hr' ? 'Povratak' : 'Return'}</span>
              </Link>
              <Link
                to={`/planer?from=${encodeURIComponent(fromStop.id)}&date=${encodeURIComponent(dateParam)}`}
                className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
                title={
                  lang === 'hr'
                    ? 'Ručno složi rutu i presjedanja po karti'
                    : 'Build a custom step-by-step route on the map'
                }
              >
                <GitBranch size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{lang === 'hr' ? 'Složi po karti' : 'Custom map'}</span>
              </Link>
            </div>
            <p className="text-xs text-[var(--fg-muted)] m-0">
              {formatHumanDate(dateParam, lang)} ·{' '}
              <span className="mono">{allJourneys.length}</span>{' '}
              {lang === 'hr'
                ? 'veza u cijelom danu (0–3 presjedanja)'
                : 'connections across the full day (0–3 transfers)'}
              {isToday && (
                <>
                  {' · '}
                  <span className="mono text-[var(--accent-text)]">
                    {classified.active.length} {lang === 'hr' ? 'u vožnji' : 'active'}
                  </span>
                  {', '}
                  <span className="mono">
                    {classified.upcoming.length} {lang === 'hr' ? 'sljedećih' : 'upcoming'}
                  </span>
                </>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {hasDirectAndTransfer && (
              <button
                type="button"
                aria-pressed={directOnly}
                onClick={() => setDirectOnly((v) => !v)}
                className={`min-h-[32px] px-2.5 rounded-[var(--radius-sm)] font-semibold border cursor-pointer transition-colors ${
                  directOnly
                    ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                    : 'border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                {lang === 'hr' ? 'Samo izravni' : 'Direct only'}{' '}
                <span className="mono opacity-80">({directCount})</span>
              </button>
            )}
            {allJourneys.some((j) => j.transfers.length > 0) && !directOnly && (
              <div className="flex items-center gap-2">
                <span className="text-[var(--fg-muted)]">{t.simulateDelay}:</span>
                <div className="inline-flex rounded-[var(--radius-sm)] border border-[var(--border)] overflow-hidden">
                  {[0, 5, 10, 15, 20].map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setSimDelayMin(m)}
                      className={`px-2 py-1 mono text-xs cursor-pointer transition-colors ${
                        simDelayMin === m
                          ? 'bg-[var(--accent)] text-[var(--accent-fg)] font-semibold'
                          : 'bg-[var(--surface)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                      }`}
                    >
                      {m === 0 ? '0' : `+${m}m`}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Sticky Mobile Route Summary Strip */}
      {fromStop && toStop && allJourneys.length > 0 && (
        <div className="sm:hidden sticky top-14 z-20 -mx-4 px-4 py-2 border-y border-[var(--border)] glass-bar flex items-center justify-between gap-2 text-xs">
          <div className="min-w-0 flex items-center gap-1.5">
            <span className="font-bold text-[var(--fg)] truncate">
              {fromStop.name} → {toStop.name}
            </span>
            <span className="mono text-[var(--fg-subtle)] shrink-0">
              · {allJourneys.length}
            </span>
          </div>
          <button
            type="button"
            onClick={() =>
              document.getElementById('route-search-form')?.scrollIntoView({ behavior: 'smooth' })
            }
            className="mono text-[11px] font-semibold text-[var(--accent-text)] shrink-0 cursor-pointer"
          >
            {lang === 'hr' ? 'Pretraga ↑' : 'Edit ↑'}
          </button>
        </div>
      )}

      {/* Breaking corridor incident warning when an emergency hits stations along this route */}
      {corridorIncidents.length > 0 && (
        <section className="rounded-[var(--radius-md)] border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2.5 flex flex-col gap-1">
          {corridorIncidents.map((inc, idx) => (
            <div key={idx} className="flex items-start gap-2 text-xs text-[var(--fg)]">
              <AlertTriangle
                size={14}
                strokeWidth={2}
                className="text-[var(--status-danger)] shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <span className="font-bold text-[var(--status-danger)] mr-1.5">
                  {lang === 'hr'
                    ? `Izvanredno na dionici (${inc.stopName}):`
                    : `Breaking on corridor (${inc.stopName}):`}
                </span>
                <span className="text-[var(--fg-muted)]">{inc.note}</span>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Full-Day Results Ledger */}
      {scheduleLoading ? (
        <PageSkeleton label={t.loadingSchedule} />
      ) : !fromStop || !toStop ? (
        <div className="py-8 border-t border-b border-[var(--border)] flex flex-col gap-2">
          <p className="text-sm font-medium text-[var(--fg)] m-0">
            {lang === 'hr'
              ? 'Odaberi polazni i odredišni kolodvor pa klikni Pretraži.'
              : 'Choose both origin and destination stations, then click Search.'}
          </p>
        </div>
      ) : allJourneys.length === 0 ? (
        <div className="py-8 border-t border-b border-[var(--border)] flex flex-col gap-3">
          {isAfterScheduleEnd && scheduleBounds ? (
            <>
              <p className="text-sm font-semibold text-[var(--fg)] m-0">
                {lang === 'hr'
                  ? `Službeni HŽPP GTFS vozni red trenutačno pokriva razdoblje zaključno s ${formatHumanDate(scheduleBounds.maxDateStr, 'hr')}.`
                  : `The official HŽPP GTFS timetable currently covers dates through ${formatHumanDate(scheduleBounds.maxDateStr, 'en')}.`}
              </p>
              <p className="text-xs text-[var(--fg-muted)] leading-relaxed m-0 max-w-2xl">
                {lang === 'hr'
                  ? 'Nakon tog datuma stupa na snagu novi godišnji vozni red. Čim HŽPP objavi ažurirani GTFS paket, Kadvlak ga automatski preuzima bez potrebe za ručnim ažuriranjem.'
                  : 'A new annual timetable takes effect after that date. As soon as HŽPP publishes the updated GTFS feed, Kadvlak imports it automatically.'}
              </p>
              {fromStop && toStop && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setDraftDate(scheduleBounds.maxDateStr);
                      setSearchParams(
                        new URLSearchParams({
                          from: fromStop.id,
                          to: toStop.id,
                          date: scheduleBounds.maxDateStr,
                        }),
                      );
                    }}
                    className="btn-primary !min-h-[36px] text-xs"
                  >
                    {lang === 'hr'
                      ? `Prikaži zadnji dostupni dan (${scheduleBounds.maxDateStr.slice(8, 10)}.${scheduleBounds.maxDateStr.slice(5, 7)}.)`
                      : `Show last available day (${scheduleBounds.maxDateStr})`}
                  </button>
                  <a
                    href="https://prodaja.hzpp.hr/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn-ghost !min-h-[36px] text-xs"
                  >
                    {lang === 'hr' ? 'Provjeri na prodaja.hzpp.hr' : 'Check prodaja.hzpp.hr'}
                  </a>
                </div>
              )}
            </>
          ) : isBeforeScheduleStart && scheduleBounds ? (
            <>
              <p className="text-sm font-medium text-[var(--fg)] m-0">
                {lang === 'hr'
                  ? `Odabrani datum je prije početka aktivnog HŽPP GTFS voznog reda (${scheduleBounds.minDateStr}).`
                  : `Selected date is earlier than the active HŽPP GTFS timetable (${scheduleBounds.minDateStr}).`}
              </p>
              {fromStop && toStop && (
                <button
                  type="button"
                  onClick={() => {
                    setDraftDate(clock.dateStr);
                    setSearchParams(
                      new URLSearchParams({ from: fromStop.id, to: toStop.id, date: clock.dateStr }),
                    );
                  }}
                  className="btn-ghost text-xs self-start"
                >
                  {lang === 'hr' ? 'Vrati na današnji datum' : 'Back to today'}
                </button>
              )}
            </>
          ) : (
            <>
              <p className="text-sm font-medium text-[var(--fg)] m-0">{t.noResultsRoute}</p>
              {fromStop && toStop && (
                <button
                  type="button"
                  onClick={() => {
                    const nextDay = addDaysToDateStr(dateParam, 1);
                    setDraftDate(nextDay);
                    setSearchParams(
                      new URLSearchParams({ from: fromStop.id, to: toStop.id, date: nextDay }),
                    );
                  }}
                  className="btn-ghost text-xs self-start"
                >
                  {lang === 'hr' ? 'Provjeri sljedeći dan' : 'Check next day'}
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          {isToday && classified.past.length > 0 && (() => {
            const pastTimesPreview = classified.past
              .slice(0, 5)
              .map((j) => formatMinutesHHMM(j.depMin))
              .join(', ');
            const pastSuffix = classified.past.length > 5 ? ', …' : '';
            return (
              <div className="flex flex-col">
                <button
                  type="button"
                  onClick={() => setShowPast((p) => !p)}
                  className="flex items-center justify-between gap-2 py-2 px-2.5 rounded-[var(--radius-sm)] bg-[var(--surface-subtle)] border border-[var(--border)] text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer text-left"
                >
                  <span>
                    {showPast
                      ? lang === 'hr'
                        ? `Sakrij završene polaske danas (${classified.past.length})`
                        : `Hide finished departures today (${classified.past.length})`
                      : lang === 'hr'
                        ? `Prikaži završene polaske danas (${classified.past.length} · ${pastTimesPreview}${pastSuffix})`
                        : `Show finished departures today (${classified.past.length} · ${pastTimesPreview}${pastSuffix})`}
                  </span>
                  {showPast ? <ChevronUp size={15} className="shrink-0" /> : <ChevronDown size={15} className="shrink-0" />}
                </button>
                {showPast && (
                  <div className="mt-2 flex flex-col">
                    {classified.past.map((j) => renderJourneyRow(j, 'past'))}
                  </div>
                )}
              </div>
            );
          })()}

          {isToday && classified.active.length > 0 && (
            <section className="flex flex-col">
              <div className="flex items-baseline justify-between pb-2">
                <h2 className="text-sm font-bold text-[var(--accent-text)]">
                  {lang === 'hr' ? 'Trenutno u vožnji' : 'Currently running'} ({classified.active.length})
                </h2>
                <span className="mono text-xs text-[var(--fg-subtle)]">
                  {lang === 'hr' ? 'Sada' : 'Now'} · {formatMinutesHHMM(clock.minutesOfDay)}
                </span>
              </div>
              {classified.active.map((j) => renderJourneyRow(j, 'active'))}
            </section>
          )}

          <section className="flex flex-col">
            <div className="hidden sm:grid grid-cols-[142px_1fr_115px_132px_28px] gap-4 pb-2 text-xs font-medium text-[var(--fg-subtle)]">
              <span>{lang === 'hr' ? 'Polazak → Dolazak' : 'Dep → Arr'}</span>
              <span>{lang === 'hr' ? 'Vlakovi i presjedanja' : 'Trains & transfers'}</span>
              <span>{lang === 'hr' ? 'Trajanje / Brzina' : 'Duration / Speed'}</span>
              <span className="text-right">{lang === 'hr' ? 'Rizik / Status' : 'Risk / Status'}</span>
              <span />
            </div>

            {dateParam < clock.dateStr ? (
              classified.past.map((j) => renderJourneyRow(j, 'past'))
            ) : classified.upcoming.length === 0 ? (
              <div className="py-6 border-t border-b border-[var(--border)] text-sm text-[var(--fg-muted)] flex flex-wrap items-center justify-between gap-3">
                <span>
                  {lang === 'hr'
                    ? 'Nema više budućih polazaka danas za ovu relaciju.'
                    : 'No more upcoming departures today for this route.'}
                </span>
                {fromStop && toStop && (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftDate(tomorrowStr);
                      setSearchParams(
                        new URLSearchParams({ from: fromStop.id, to: toStop.id, date: tomorrowStr }),
                      );
                    }}
                    className="btn-ghost text-xs"
                  >
                    {lang === 'hr' ? 'Prikaži sutrašnje polaske' : 'Show tomorrow departures'}
                  </button>
                )}
              </div>
            ) : (
              classified.upcoming.map((j) => renderJourneyRow(j, 'upcoming'))
            )}
          </section>

          {fromStop && toStop && (
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => {
                  const nextDay = addDaysToDateStr(dateParam, 1);
                  setDraftDate(nextDay);
                  setSearchParams(
                    new URLSearchParams({ from: fromStop.id, to: toStop.id, date: nextDay }),
                  );
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="btn-ghost !min-h-[36px] text-xs"
              >
                <span>
                  {lang === 'hr'
                    ? `Pogledaj vlakove za sljedeći dan (${addDaysToDateStr(dateParam, 1).slice(8, 10)}.${addDaysToDateStr(dateParam, 1).slice(5, 7)}.) →`
                    : `View trains for next day (${addDaysToDateStr(dateParam, 1)}) →`}
                </span>
              </button>
            </div>
          )}
        </div>
      )}
    </main>
  );
}
