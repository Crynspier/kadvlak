import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bike,
  Bus,
  CalendarPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  Gauge,
  Share2,
  Ticket,
  Timer,
  TrainFront,
  XCircle,
} from 'lucide-react';
import { getAlertSummaryForTrain, isAlertReplacementBusForTrain } from '../../lib/alerts/alertMatcher';
import { applyLiveMutationsToJourneyLegs } from '../../lib/alerts/routeMutations';
import { formatHumanDate, formatTransfersCount } from '../../lib/i18n';
import {
  addDaysToDateStr,
  formatDuration,
  formatMinutesHHMM,
  getZagrebExactMinutes,
} from '../../lib/transit/calendar';
import { buildJourneyIcs } from '../../lib/transit/calendarExport';
import { downloadJourneyIcs } from '../utils/downloadIcs';
import {
  detectIncomingTurnaround,
  detectTrainStationHolds,
  resolveActiveHoldPin,
  type IncomingTurnaroundInfo,
  type TrainStationHoldsResult,
} from '../../lib/transit/crossings';
import { splitRailAndBusForSlice } from '../../lib/transit/geometry';
import {
  buildShrinkingApproachLine,
  computeLiveTransferMetrics,
  parseJourneyLegsParam,
  resolveJourneyLegSpec,
  type LiveTransferMetrics,
  type ResolvedJourneyLeg,
} from '../../lib/transit/journeyTracking';
import {
  computeTrainSnapshot,
  type ActiveMapTrain,
  type TrainSnapshot,
} from '../../lib/transit/position';
import {
  classifyPunctuality,
  getPunctualityHex,
} from '../../lib/transit/punctuality';
import type {
  BusBoardingPoint,
  LiveTrainTelemetry,
  TransferRiskLevel,
} from '../../lib/transit/types';
import {
  RailMap,
  type MapRouteStop,
  type MapTransferStop,
} from '../components/LazyRailMap';
import { PageSkeleton } from '../components/PageSkeleton';
import { StationHoldBadge } from '../components/StationHoldBadge';
import { useApp } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';

const RISK_STYLE: Record<
  TransferRiskLevel,
  { color: string; bg: string; icon: typeof CheckCircle2 }
> = {
  safe: {
    color: 'var(--status-ok)',
    bg: 'var(--status-ok-soft)',
    icon: CheckCircle2,
  },
  tight: {
    color: 'var(--status-warn)',
    bg: 'var(--status-warn-soft)',
    icon: Clock,
  },
  risky: {
    color: 'var(--status-danger)',
    bg: 'var(--status-danger-soft)',
    icon: AlertTriangle,
  },
  missed: {
    color: 'var(--status-danger)',
    bg: 'var(--status-danger-soft)',
    icon: XCircle,
  },
};

function formatSignedDelay(delayMin: number, lang: 'hr' | 'en'): string {
  if (delayMin > 0) return `+${delayMin} min`;
  if (delayMin < 0) return `${delayMin} min`;
  return lang === 'hr' ? 'na vrijeme' : 'on time';
}

function formatCountdownMin(minutes: number, lang: 'hr' | 'en'): string {
  if (minutes <= 0) return lang === 'hr' ? 'upravo sada' : 'right now';
  if (minutes < 60) return lang === 'hr' ? `za ${minutes} min` : `in ${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (lang === 'hr') return m > 0 ? `za ${h} h ${m} min` : `za ${h} h`;
  return m > 0 ? `in ${h}h ${m}m` : `in ${h}h`;
}

function formatExactCountdown(remainingMinutes: number, lang: 'hr' | 'en'): string {
  const totalSec = Math.max(0, Math.floor(remainingMinutes * 60));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  const prefix = lang === 'hr' ? 'za ' : 'in ';
  if (h > 0) return `${prefix}${h}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${prefix}${m}m ${pad(s)}s`;
  return `${prefix}${s}s`;
}

export function JourneyPage() {
  const [searchParams] = useSearchParams();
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
  } = useApp();

  const dateStr = searchParams.get('date') || clock.dateStr;
  const legsParam = searchParams.get('legs');
  const prevDateStr = addDaysToDateStr(clock.dateStr, -1);

  const [copied, setCopied] = useState(false);
  const [selectedMapTrain, setSelectedMapTrain] = useState<string | null>(null);
  const [expandedLegs, setExpandedLegs] = useState<Record<number, boolean>>({});
  const [showOriginalSchedule, setShowOriginalSchedule] = useState(false);
  const [liveFallbackByTrain, setLiveFallbackByTrain] = useState<
    Record<string, LiveTrainTelemetry>
  >({});

  // Reset leg expansion when switching journeys
  useEffect(() => {
    setExpandedLegs({});
    setShowOriginalSchedule(false);
  }, [legsParam, dateStr]);

  const legSpecs = useMemo(() => parseJourneyLegsParam(legsParam), [legsParam]);

  const baseResolvedLegs = useMemo<ResolvedJourneyLeg[]>(() => {
    if (!schedule || legSpecs.length === 0) return [];
    const out: ResolvedJourneyLeg[] = [];
    for (const spec of legSpecs) {
      const resolved = resolveJourneyLegSpec(schedule, spec, dateStr);
      if (resolved) out.push(resolved);
    }
    return out;
  }, [schedule, legSpecs, dateStr]);

  // Automatically morph the viewed journey on the fly whenever an active HŽPP notice replaces
  // a train or splits the route mid-way (e.g. 931 -> 2207 + Bus 931, or 2208 -> 2210 at Gradec)
  const liveMutationResult = useMemo(() => {
    if (!schedule || baseResolvedLegs.length === 0) {
      return { legs: baseResolvedLegs, mutations: [], corridorIncidents: [] };
    }
    return applyLiveMutationsToJourneyLegs(schedule, baseResolvedLegs, alerts, dateStr);
  }, [schedule, baseResolvedLegs, alerts, dateStr]);

  const resolvedLegs =
    showOriginalSchedule || liveMutationResult.mutations.length === 0
      ? baseResolvedLegs
      : liveMutationResult.legs;
  const activeMutations = liveMutationResult.mutations;
  const corridorIncidents = liveMutationResult.corridorIncidents;

  const latestLegArrMin =
    resolvedLegs.length > 0 ? Math.max(...resolvedLegs.map((l) => l.trip.a[l.alightPos])) : 0;
  const isOvernightContinuation = Boolean(
    dateStr === prevDateStr &&
      clock.minutesOfDay < 780 &&
      latestLegArrMin >= 1440 &&
      clock.minutesOfDay + 1440 <= latestLegArrMin + 180,
  );
  const isToday = dateStr === clock.dateStr || isOvernightContinuation;

  const originStop = resolvedLegs[0]
    ? schedule?.stops[resolvedLegs[0].fromStopIdx] ?? null
    : null;
  const destStop = resolvedLegs.length > 0
    ? schedule?.stops[resolvedLegs[resolvedLegs.length - 1].toStopIdx] ?? null
    : null;

  useDocumentTitle(
    originStop && destStop
      ? `${originStop.name} → ${destStop.name}`
      : lang === 'hr'
        ? 'Putovanje'
        : 'Journey',
  );

  // Fetch per-train live telemetry fallback for any leg not yet present in shared /api/live cache
  const legNumbersKey = resolvedLegs.map((l) => l.spec.trainNumber).join(',');
  useEffect(() => {
    setLiveFallbackByTrain({});
    if (!isToday || !legNumbersKey) {
      return;
    }
    let active = true;
    const nums = Array.from(new Set(legNumbersKey.split(',').filter(Boolean)));
    for (const tn of nums) {
      if (liveByTrain[tn]) continue;
      fetch(`/api/train/${encodeURIComponent(tn)}/live`)
        .then((r) =>
          r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null,
        )
        .then((data: { telemetry?: LiveTrainTelemetry | null } | null) => {
          if (active && data?.telemetry) {
            setLiveFallbackByTrain((prev) => ({ ...prev, [tn]: data.telemetry! }));
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [isToday, legNumbersKey, liveByTrain]);

  // Smooth 1-second live motion & transfer pickup countdown ticker whenever today's journey hasn't finished yet
  const needsLiveTicker = useMemo(() => {
    if (!isToday || resolvedLegs.length === 0) return false;
    const nowMinForCheck = isOvernightContinuation ? clock.minutesOfDay + 1440 : clock.minutesOfDay;
    return nowMinForCheck <= latestLegArrMin + 180;
  }, [isToday, isOvernightContinuation, resolvedLegs.length, latestLegArrMin, clock.minutesOfDay]);

  const [liveExactMin, setLiveExactMin] = useState<number>(() => getZagrebExactMinutes());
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

  const effectiveNowMin = isOvernightContinuation
    ? (needsLiveTicker ? liveExactMin : clock.minutesOfDay) + 1440
    : dateStr > clock.dateStr
      ? -1
      : dateStr < clock.dateStr
        ? 9999
        : needsLiveTicker
          ? liveExactMin
          : clock.minutesOfDay;

  const legSnapshots = useMemo<TrainSnapshot[]>(() => {
    if (!schedule || resolvedLegs.length === 0) return [];
    return resolvedLegs.map((leg) => {
      const liveTelemetry = isToday
        ? liveByTrain[leg.spec.trainNumber] ?? liveFallbackByTrain[leg.spec.trainNumber] ?? null
        : null;
      return computeTrainSnapshot(
        schedule,
        leg.tripIndex,
        dateStr,
        effectiveNowMin,
        leg.activeToday,
        alerts,
        liveTelemetry,
        railSegments,
        { includeTrackCoords: false, learned: isToday ? learnedProfiles : null },
      );
    });
  }, [
    schedule,
    resolvedLegs,
    isToday,
    liveByTrain,
    liveFallbackByTrain,
    dateStr,
    effectiveNowMin,
    alerts,
    railSegments,
    learnedProfiles,
  ]);

  const liveTransfers = useMemo<LiveTransferMetrics[]>(() => {
    const out: LiveTransferMetrics[] = [];
    for (let i = 0; i < resolvedLegs.length - 1; i++) {
      const incSnap = legSnapshots[i];
      const outSnap = legSnapshots[i + 1];
      if (!incSnap || !outSnap) continue;
      out.push(
        computeLiveTransferMetrics(
          incSnap,
          resolvedLegs[i].alightPos,
          outSnap,
          resolvedLegs[i + 1].boardPos,
          effectiveNowMin,
          isToday,
        ),
      );
    }
    return out;
  }, [resolvedLegs, legSnapshots, effectiveNowMin, isToday]);

  const legStationHolds = useMemo<TrainStationHoldsResult[]>(() => {
    if (!schedule || resolvedLegs.length === 0) return [];
    const mergedLive =
      Object.keys(liveFallbackByTrain).length > 0
        ? { ...liveFallbackByTrain, ...liveByTrain }
        : liveByTrain;
    return resolvedLegs.map((leg, i) => {
      const snap = legSnapshots[i];
      if (!snap) return { byPos: new Map(), currentStopHold: null, nextCrossingAhead: null };
      return detectTrainStationHolds(
        schedule,
        leg.tripIndex,
        dateStr,
        effectiveNowMin,
        isToday,
        snap,
        mergedLive,
      );
    });
  }, [schedule, resolvedLegs, legSnapshots, dateStr, effectiveNowMin, isToday, liveByTrain, liveFallbackByTrain]);

  // Detect incoming turnaround consist (odakle dolazi garnitura) for any leg starting at its trip origin;
  // returns null automatically once that leg has confirmed departure past origin!
  const legTurnarounds = useMemo<(IncomingTurnaroundInfo | null)[]>(() => {
    if (!schedule || resolvedLegs.length === 0) return [];
    const mergedLive =
      Object.keys(liveFallbackByTrain).length > 0
        ? { ...liveFallbackByTrain, ...liveByTrain }
        : liveByTrain;
    return resolvedLegs.map((leg, i) => {
      const snap = legSnapshots[i];
      if (!snap || leg.boardPos !== 0) return null;
      return detectIncomingTurnaround(
        schedule,
        leg.tripIndex,
        dateStr,
        effectiveNowMin,
        isToday,
        snap,
        mergedLive,
      );
    });
  }, [schedule, resolvedLegs, legSnapshots, dateStr, effectiveNowMin, isToday, liveByTrain, liveFallbackByTrain]);

  // Live snapshots for any actively approaching incoming turnaround consists (disappear automatically once leg departs)
  const legTurnaroundSnaps = useMemo<(TrainSnapshot | null)[]>(() => {
    if (!schedule || !isToday || legTurnarounds.length === 0) return [];
    const mergedLive =
      Object.keys(liveFallbackByTrain).length > 0
        ? { ...liveFallbackByTrain, ...liveByTrain }
        : liveByTrain;
    return legTurnarounds.map((inc) => {
      if (!inc || !inc.isApproaching) return null;
      return computeTrainSnapshot(
        schedule,
        inc.tripIndex,
        dateStr,
        effectiveNowMin,
        true,
        alerts,
        mergedLive[inc.trainNumber] ?? null,
        railSegments,
        { includeTrackCoords: false, learned: learnedProfiles },
      );
    });
  }, [
    schedule,
    isToday,
    legTurnarounds,
    liveByTrain,
    liveFallbackByTrain,
    dateStr,
    effectiveNowMin,
    alerts,
    railSegments,
    learnedProfiles,
  ]);

  // Static rail/bus geometry for the passenger's own journey legs (never recomputed on 1s ticks)
  const alertsSig = legSnapshots.map((s) => s.alerts.map((a) => a.id).join(',')).join('|');
  const staticRouteOverlay = useMemo(() => {
    const highlightLines: [number, number][][] = [];
    const contextLines: [number, number][][] = [];
    const busLines: [number, number][][] = [];
    const busStopIds = new Set<string>();
    const busBoardingPoints: BusBoardingPoint[] = [];
    const seenBoardingStopIds = new Set<string>();

    if (!schedule || resolvedLegs.length === 0) {
      return { highlightLines, contextLines, busLines, busStopIds, busBoardingPoints };
    }

    for (let i = 0; i < resolvedLegs.length; i++) {
      const leg = resolvedLegs[i];
      const snap = legSnapshots[i];
      if (!snap) continue;
      const split = splitRailAndBusForSlice(
        schedule,
        railSegments,
        leg.stopSliceIndices,
        snap.alerts,
        false,
        snap.trainNumber,
      );
      highlightLines.push(...split.highlightLines);
      busLines.push(...split.busLines);
      contextLines.push(...split.contextLines);
      for (const sid of split.busStopIds) busStopIds.add(sid);
      for (const bp of split.busBoardingPoints) {
        if (!seenBoardingStopIds.has(bp.stopId)) {
          seenBoardingStopIds.add(bp.stopId);
          busBoardingPoints.push(bp);
        }
      }
    }

    return { highlightLines, contextLines, busLines, busStopIds, busBoardingPoints };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule, resolvedLegs, railSegments, alertsSig]);

  // Dynamic shrinking ("eaten") teal approach lines for connecting trains heading toward a transfer station
  // AND for approaching incoming turnaround consists (automatically cleared once the boarding train confirms departure)
  const approachLines = useMemo<[number, number][][]>(() => {
    if (!schedule || !isToday) return [];
    const lines: [number, number][][] = [];
    for (let i = 0; i < liveTransfers.length; i++) {
      const tr = liveTransfers[i];
      if (!tr.isApproachingTransfer || tr.outgoingDepartedConfirmed) continue;
      const outLeg = resolvedLegs[i + 1];
      const outSnap = legSnapshots[i + 1];
      if (!outLeg || !outSnap) continue;
      const tail = buildShrinkingApproachLine(
        schedule,
        railSegments,
        outLeg.trip.s,
        outLeg.boardPos,
        outSnap.lat,
        outSnap.lon,
      );
      if (tail.length >= 2) lines.push(tail);
    }
    for (let i = 0; i < legTurnarounds.length; i++) {
      const inc = legTurnarounds[i];
      const incSnap = legTurnaroundSnaps[i];
      if (!inc || !incSnap || incSnap.runState !== 'running') continue;
      const incTrip = schedule.trips[inc.tripIndex];
      if (!incTrip || incTrip.s.length < 2) continue;
      const tail = buildShrinkingApproachLine(
        schedule,
        railSegments,
        incTrip.s,
        incTrip.s.length - 1,
        incSnap.lat,
        incSnap.lon,
      );
      if (tail.length >= 2) lines.push(tail);
    }
    return lines;
  }, [
    schedule,
    isToday,
    liveTransfers,
    resolvedLegs,
    legSnapshots,
    legTurnarounds,
    legTurnaroundSnaps,
    railSegments,
  ]);

  // Route stops along the passenger's journey (deduplicated at transfer stations)
  const stopSig = legSnapshots
    .map(
      (s, i) =>
        `${s.runState}|${s.delayMinutes ?? 0}|${s.timeline
          .slice(resolvedLegs[i]?.boardPos ?? 0, (resolvedLegs[i]?.alightPos ?? 0) + 1)
          .map((st) => `${st.status[0]}${st.confirmed ? 'c' : ''}${st.delayMin}`)
          .join(',')}`,
    )
    .join(';');

  const mapStops = useMemo<MapRouteStop[]>(() => {
    const out: MapRouteStop[] = [];
    const seenIds = new Set<string>();
    for (let legIdx = 0; legIdx < resolvedLegs.length; legIdx++) {
      const leg = resolvedLegs[legIdx];
      const snap = legSnapshots[legIdx];
      if (!snap) continue;
      for (let pos = leg.boardPos; pos <= leg.alightPos; pos++) {
        const entry = snap.timeline[pos];
        if (!entry || seenIds.has(entry.stopId)) continue;
        seenIds.add(entry.stopId);
        const isLegEnd = pos === leg.alightPos;
        const isJourneyEndpoint =
          (legIdx === 0 && pos === leg.boardPos) ||
          (legIdx === resolvedLegs.length - 1 && pos === leg.alightPos);
        out.push({
          id: entry.stopId,
          name: entry.stopName,
          lat: entry.lat,
          lon: entry.lon,
          timeLabel: formatMinutesHHMM(
            isLegEnd ? entry.estimatedArrMin : entry.estimatedDepMin,
          ),
          status: entry.status,
          confirmed: entry.confirmed,
          delayMin: entry.delayMin,
          isEndpoint: isJourneyEndpoint,
        });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedLegs, stopSig]);

  const mapTransferStops = useMemo<MapTransferStop[]>(() => {
    return liveTransfers.map((tr) => ({
      lat: tr.lat,
      lon: tr.lon,
      name: tr.stationName,
      label:
        tr.transferPhase === 'waiting_at_transfer' && tr.minutesUntilPickupArrival > 0
          ? `${tr.stationName} · ${tr.outgoingTrainNumber} za ${tr.minutesUntilPickupArrival}m`
          : `${tr.stationName} · ${tr.liveWaitMin}m`,
      risk: tr.liveRisk,
    }));
  }, [liveTransfers]);

  // Active trains on the map:
  // - Removes earlier feeder leg(s) automatically once a subsequent leg has confirmed departed!
  // - Pins any outgoing leg that is `possibly_holding` (or waiting on a crossing/junction feeder) at the station so it cannot falsely glide away!
  // - Includes approaching incoming turnaround consists until our boarding train confirms departure!
  const mapTrains = useMemo<ActiveMapTrain[]>(() => {
    if (!isToday) return [];
    const out: ActiveMapTrain[] = [];
    const seenNumbers = new Set<string>();

    // Find the latest leg index that has already officially confirmed departure past its boarding station
    let latestConfirmedActiveLegIdx = -1;
    for (let i = 0; i < liveTransfers.length; i++) {
      if (liveTransfers[i]?.outgoingDepartureStatus === 'departed_confirmed') {
        latestConfirmedActiveLegIdx = i + 1;
      }
    }

    for (let i = 0; i < legSnapshots.length; i++) {
      const snap = legSnapshots[i];
      if (!snap || seenNumbers.has(snap.trainNumber)) continue;

      // Once a later connecting train has confirmed departed, remove earlier feeder train(s) from the map
      if (i < latestConfirmedActiveLegIdx) continue;

      const transferBefore = i > 0 ? liveTransfers[i - 1] : null;
      const prevSnap = i > 0 ? legSnapshots[i - 1] : null;
      const holdingAtTransfer = Boolean(
        transferBefore && transferBefore.outgoingDepartureStatus === 'possibly_holding',
      );
      const stationHoldPin = !holdingAtTransfer
        ? resolveActiveHoldPin(
            snap,
            legStationHolds[i] ?? { byPos: new Map(), currentStopHold: null, nextCrossingAhead: null },
            effectiveNowMin,
            isToday,
            legTurnarounds[i],
          )
        : null;

      if (snap.runState !== 'running' && !holdingAtTransfer && !stationHoldPin) continue;

      seenNumbers.add(snap.trainNumber);
      const pinnedLat = holdingAtTransfer
        ? transferBefore!.lat
        : stationHoldPin
          ? stationHoldPin.lat
          : snap.lat;
      const pinnedLon = holdingAtTransfer
        ? transferBefore!.lon
        : stationHoldPin
          ? stationHoldPin.lon
          : snap.lon;
      const isPinned = holdingAtTransfer || Boolean(stationHoldPin);
      const pinnedLabel = holdingAtTransfer
        ? lang === 'hr'
          ? `Čeka vezu (${prevSnap?.trainNumber ?? ''}) u ${transferBefore!.stationName}`
          : `Holding for ${prevSnap?.trainNumber ?? ''} at ${transferBefore!.stationName}`
        : stationHoldPin
          ? lang === 'hr'
            ? `Čeka ${stationHoldPin.waitingForCategory} ${stationHoldPin.waitingForTrainNumber} u ${stationHoldPin.stopName}`
            : `Holding for ${stationHoldPin.waitingForCategory} ${stationHoldPin.waitingForTrainNumber} at ${stationHoldPin.stopName}`
          : snap.currentPositionLabel;

      out.push({
        tripIndex: snap.tripIndex,
        trainNumber: snap.trainNumber,
        category: snap.category,
        originName: snap.originName,
        destinationName: snap.destinationName,
        lat: pinnedLat,
        lon: pinnedLon,
        bearingDeg: isPinned ? null : snap.bearingDeg,
        progressRatio: snap.progressRatio,
        currentPositionLabel: pinnedLabel,
        lastStopName: holdingAtTransfer
          ? transferBefore!.stationName
          : stationHoldPin
            ? stationHoldPin.stopName
            : snap.lastStopName,
        lastStopLat: pinnedLat,
        lastStopLon: pinnedLon,
        lastStopTimeMin: snap.lastStopTimeMin,
        confirmedLastStopName: snap.confirmedLastStopName,
        confirmedLastStopLat: snap.confirmedLastStopLat,
        confirmedLastStopLon: snap.confirmedLastStopLon,
        confirmedLastStopTimeMin: snap.confirmedLastStopTimeMin,
        confirmedLastStopDelayMin: snap.confirmedLastStopDelayMin,
        confirmedLastStopIsPassing: snap.confirmedLastStopIsPassing,
        nextStopName: snap.nextStopName,
        nextStopTimeMin: snap.nextStopTimeMin,
        delayMinutes: snap.delayMinutes,
        hasReplacementBus: snap.hasReplacementBus,
        isCurrentlyBus: isPinned ? false : snap.isCurrentlyBus,
        hasAlert: snap.alerts.length > 0,
        avgSpeedKmh: snap.overallAvgSpeedKmh,
        provenance: snap.provenance,
        isLiveConfirmed: snap.isLiveConfirmed,
        isGpsLive: snap.isGpsLive,
        composition: snap.composition,
      });
    }

    // Add approaching incoming turnaround consist(s) for legs that haven't departed yet
    for (let i = 0; i < legTurnaroundSnaps.length; i++) {
      if (i < latestConfirmedActiveLegIdx) continue;
      const incSnap = legTurnaroundSnaps[i];
      if (!incSnap || incSnap.runState !== 'running' || seenNumbers.has(incSnap.trainNumber)) {
        continue;
      }
      seenNumbers.add(incSnap.trainNumber);
      out.push({
        tripIndex: incSnap.tripIndex,
        trainNumber: incSnap.trainNumber,
        category: incSnap.category,
        originName: incSnap.originName,
        destinationName: incSnap.destinationName,
        lat: incSnap.lat,
        lon: incSnap.lon,
        bearingDeg: incSnap.bearingDeg,
        progressRatio: incSnap.progressRatio,
        currentPositionLabel: incSnap.currentPositionLabel,
        lastStopName: incSnap.lastStopName,
        lastStopLat: incSnap.lastStopLat,
        lastStopLon: incSnap.lastStopLon,
        lastStopTimeMin: incSnap.lastStopTimeMin,
        confirmedLastStopName: incSnap.confirmedLastStopName,
        confirmedLastStopLat: incSnap.confirmedLastStopLat,
        confirmedLastStopLon: incSnap.confirmedLastStopLon,
        confirmedLastStopTimeMin: incSnap.confirmedLastStopTimeMin,
        confirmedLastStopDelayMin: incSnap.confirmedLastStopDelayMin,
        confirmedLastStopIsPassing: incSnap.confirmedLastStopIsPassing,
        nextStopName: incSnap.nextStopName,
        nextStopTimeMin: incSnap.nextStopTimeMin,
        delayMinutes: incSnap.delayMinutes,
        hasReplacementBus: incSnap.hasReplacementBus,
        isCurrentlyBus: incSnap.isCurrentlyBus,
        hasAlert: incSnap.alerts.length > 0,
        avgSpeedKmh: incSnap.overallAvgSpeedKmh,
        provenance: incSnap.provenance,
        isLiveConfirmed: incSnap.isLiveConfirmed,
        isGpsLive: incSnap.isGpsLive,
        composition: incSnap.composition,
      });
    }

    return out;
  }, [
    isToday,
    legSnapshots,
    liveTransfers,
    legStationHolds,
    legTurnarounds,
    legTurnaroundSnaps,
    effectiveNowMin,
    lang,
  ]);

  const handleShare = async () => {
    const shareUrl = window.location.href;
    const shareTitle =
      originStop && destStop
        ? `Kadvlak · ${originStop.name} → ${destStop.name}`
        : 'Kadvlak';
    if (navigator.share) {
      try {
        await navigator.share({
          title: shareTitle,
          text:
            originStop && destStop
              ? `${originStop.name} → ${destStop.name} (${dateStr})`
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
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleDownloadIcs = () => {
    if (!originStop || !destStop || resolvedLegs.length === 0 || legSnapshots.length === 0) return;
    const ics = buildJourneyIcs({
      dateStr,
      fromName: originStop.name,
      toName: destStop.name,
      legs: resolvedLegs.map((leg, i) => {
        const snap = legSnapshots[i];
        const boardEntry = snap?.timeline[leg.boardPos];
        const alightEntry = snap?.timeline[leg.alightPos];
        return {
          trainNumber: leg.trip.n,
          category: snap?.category,
          fromStopName: boardEntry?.stopName ?? originStop.name,
          toStopName: alightEntry?.stopName ?? destStop.name,
          depMin: boardEntry?.scheduledDepMin ?? 0,
          arrMin: alightEntry?.scheduledArrMin ?? 0,
          hasReplacementBus: Boolean(snap?.hasReplacementBus),
        };
      }),
      url: window.location.href,
    });
    const trainTag = resolvedLegs.map((l) => l.trip.n).join('-');
    downloadJourneyIcs(`kadvlak-${dateStr}-${trainTag}.ics`, ics);
  };

  if (scheduleLoading) {
    return <PageSkeleton label={t.loadingSchedule} />;
  }

  if (!schedule || resolvedLegs.length === 0 || legSnapshots.length === 0 || !originStop || !destStop) {
    return (
      <main className="container-shell py-8 flex flex-col gap-4">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-sm text-[var(--fg-muted)] hover:text-[var(--fg)]"
        >
          <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
          {t.navSearch}
        </Link>
        <h1 className="text-xl font-bold">
          {lang === 'hr' ? 'Putovanje nije pronađeno' : 'Journey not found'}
        </h1>
        <p className="text-sm text-[var(--fg-muted)]">
          {lang === 'hr'
            ? 'Odabrana kombinacija vlakova nije dostupna za ovaj datum. Otvori pretragu relacije za aktualne veze.'
            : 'The selected train combination is not available for this date. Open route search for current connections.'}
        </p>
      </main>
    );
  }

  const firstLeg = resolvedLegs[0];
  const lastLeg = resolvedLegs[resolvedLegs.length - 1];
  const firstSnap = legSnapshots[0];
  const lastSnap = legSnapshots[legSnapshots.length - 1];

  const firstBoardEntry = firstSnap.timeline[firstLeg.boardPos];
  const lastAlightEntry = lastSnap.timeline[lastLeg.alightPos];

  const scheduledJourneyDep = firstBoardEntry.scheduledDepMin;
  const liveJourneyDep = firstBoardEntry.estimatedDepMin;
  const scheduledJourneyArr = lastAlightEntry.scheduledArrMin;
  const liveJourneyArr = lastAlightEntry.estimatedArrMin;

  const finalDelayMin = Math.round(liveJourneyArr - scheduledJourneyArr);
  const scheduledTotalDuration = Math.max(1, scheduledJourneyArr - scheduledJourneyDep);
  const liveTotalDuration = Math.max(1, Math.round(liveJourneyArr - liveJourneyDep));
  const totalDistanceKm =
    Math.round(resolvedLegs.reduce((sum, l) => sum + l.distanceKm, 0) * 10) / 10;
  const avgSpeedKmh = Math.round((totalDistanceKm / (scheduledTotalDuration / 60)) * 10) / 10;

  // Determine overall current passenger phase along this journey
  const activeTransfer =
    liveTransfers.find((tr) => tr.transferPhase === 'waiting_at_transfer') ??
    liveTransfers.find((tr) => tr.transferPhase === 'en_route_to_transfer') ??
    liveTransfers[0] ??
    null;

  let activeLegIdx: number | null = null;
  if (isToday) {
    for (let i = 0; i < resolvedLegs.length; i++) {
      const snap = legSnapshots[i];
      const leg = resolvedLegs[i];
      const legStart = snap.timeline[leg.boardPos].estimatedDepMin;
      const legEnd = snap.timeline[leg.alightPos].estimatedArrMin;
      if (effectiveNowMin >= legStart && effectiveNowMin <= legEnd) {
        activeLegIdx = i;
        break;
      }
    }
  }

  const isWaitingAtTransferNow = Boolean(
    isToday && activeTransfer?.transferPhase === 'waiting_at_transfer',
  );
  const isJourneyFinished = Boolean(
    dateStr < clock.dateStr || (isToday && effectiveNowMin > liveJourneyArr),
  );
  const isJourneyUpcoming = Boolean(
    dateStr > clock.dateStr || (isToday && effectiveNowMin < liveJourneyDep),
  );

  const overallStateLabel = isWaitingAtTransferNow
    ? lang === 'hr'
      ? `Čekanje presjedanja · ${activeTransfer!.stationName}`
      : `Waiting at transfer · ${activeTransfer!.stationName}`
    : activeLegIdx !== null
      ? lang === 'hr'
        ? `U vožnji · dionica ${activeLegIdx + 1}/${resolvedLegs.length}`
        : `In progress · leg ${activeLegIdx + 1}/${resolvedLegs.length}`
      : isJourneyFinished
        ? t.stateFinished
        : t.stateUpcoming;

  const overallStateColor = isWaitingAtTransferNow
    ? 'var(--status-warn)'
    : activeLegIdx !== null
      ? finalDelayMin > 0
        ? 'var(--status-danger)'
        : 'var(--status-ok)'
      : 'var(--fg-muted)';

  const backToRouteUrl = `/relacija?from=${encodeURIComponent(originStop.id)}&to=${encodeURIComponent(destStop.id)}&date=${encodeURIComponent(dateStr)}`;
  const selectedTrainObj = selectedMapTrain
    ? mapTrains.find((tr) => tr.trainNumber === selectedMapTrain) ?? null
    : null;

  const fitKey = `journey-page-${dateStr}-${legsParam ?? ''}-${staticRouteOverlay.busLines.length}-${approachLines.length > 0 ? 'app' : 'noapp'}`;

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-5">
      {/* Top Breadcrumb & Share/Ticket Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to={backToRouteUrl}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
        >
          <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>
            {lang === 'hr'
              ? `Sve veze ${originStop.name} → ${destStop.name}`
              : `All connections ${originStop.name} → ${destStop.name}`}
          </span>
        </Link>

        <div className="flex items-center gap-2">
          <span className="text-xs text-[var(--fg-muted)]">
            {formatHumanDate(dateStr, lang)}
          </span>
          <button
            type="button"
            onClick={handleDownloadIcs}
            aria-label={lang === 'hr' ? 'Dodaj u kalendar (.ics)' : 'Add to calendar (.ics)'}
            title={lang === 'hr' ? 'Dodaj putovanje u kalendar (.ics)' : 'Add journey to calendar (.ics)'}
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            <CalendarPlus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="hidden sm:inline">
              {lang === 'hr' ? 'Kalendar' : 'Calendar'}
            </span>
          </button>
          <button
            type="button"
            onClick={handleShare}
            aria-label={copied ? t.copiedLink : t.share}
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            {copied ? (
              <Check size={14} strokeWidth={2} className="text-[var(--status-ok)]" />
            ) : (
              <Share2 size={14} strokeWidth={1.75} />
            )}
            <span className="hidden sm:inline">{copied ? t.copiedLink : t.share}</span>
          </button>
          <a
            href="https://prodaja.hzpp.hr/"
            target="_blank"
            rel="noopener noreferrer"
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            <Ticket size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="hidden sm:inline">
              {lang === 'hr' ? 'Kupi kartu' : 'Buy ticket'}
            </span>
          </a>
        </div>
      </div>

      {/* Journey Identity Header */}
      <section className="flex flex-col gap-2 pb-4 border-b border-[var(--border)]">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl sm:text-2xl font-bold text-[var(--fg)] m-0">
              {originStop.name} → {destStop.name}
            </h1>
            <div className="flex flex-wrap items-center gap-1">
              {legSnapshots.map((snap, idx) => (
                <span key={`${snap.trainNumber}-${idx}`} className="inline-flex items-center gap-1">
                  {idx > 0 && <ArrowRight size={12} className="text-[var(--fg-subtle)]" />}
                  <Link
                    to={`/vlak/${encodeURIComponent(snap.trainNumber)}?date=${encodeURIComponent(dateStr)}&from=${encodeURIComponent(resolvedLegs[idx].spec.fromStopId)}&to=${encodeURIComponent(resolvedLegs[idx].spec.toStopId)}`}
                    className="mono text-xs font-bold px-2 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-fg)] hover:opacity-90"
                  >
                    {snap.category} {snap.trainNumber}
                  </Link>
                </span>
              ))}
            </div>
          </div>

          <div
            className="flex flex-wrap items-center gap-2 text-xs font-semibold"
            style={{ color: overallStateColor }}
          >
            <span>{overallStateLabel}</span>
            <span className="text-[var(--fg-subtle)]">·</span>
            <span className="mono text-[var(--fg-muted)]">
              {formatMinutesHHMM(liveJourneyDep)} → {formatMinutesHHMM(liveJourneyArr)} (
              {formatDuration(liveTotalDuration, lang)})
            </span>
          </div>
        </div>

        <p className="text-xs text-[var(--fg-subtle)] m-0">
          {formatTransfersCount(liveTransfers.length, lang)} ·{' '}
          <span className="mono">{totalDistanceKm} km</span> ·{' '}
          <span className="mono">{avgSpeedKmh} km/h</span>
          {staticRouteOverlay.busLines.length > 0 && (
            <>
              {' · '}
              <span className="text-[var(--status-warn)] font-medium">
                {lang === 'hr'
                  ? 'Dio putovanja pokriva zamjenski autobus'
                  : 'Part of this journey uses a replacement bus'}
              </span>
            </>
          )}
        </p>
      </section>

      {/* Live Automatic Route Update Strip (morphs route + map automatically on HŽPP disruption) */}
      {activeMutations.length > 0 && (
        <section className="rounded-[var(--radius-md)] border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-3.5 py-2.5 flex flex-col gap-1.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              <AlertTriangle
                size={15}
                strokeWidth={2}
                className="text-[var(--status-warn)] shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="flex flex-col gap-1 min-w-0">
                <span className="text-xs font-bold text-[var(--status-warn)]">
                  {showOriginalSchedule
                    ? lang === 'hr'
                      ? 'Prikazuje se izvorni vozni red (ne vrijedi danas zbog izmjene)'
                      : 'Showing original timetable (superseded today by disruption)'
                    : lang === 'hr'
                      ? 'Ruta automatski ažurirana prema HŽPP obavijesti'
                      : 'Route automatically updated from HŽPP notice'}
                </span>
                {activeMutations.map((mut, idx) => (
                  <p key={idx} className="text-xs text-[var(--fg)] leading-snug m-0">
                    {lang === 'hr' ? mut.summaryHr : mut.summaryEn}
                  </p>
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowOriginalSchedule((v) => !v)}
              className="text-[11px] font-semibold text-[var(--fg-muted)] hover:text-[var(--fg)] underline cursor-pointer shrink-0"
            >
              {showOriginalSchedule
                ? lang === 'hr'
                  ? 'Vrati aktualnu rutu'
                  : 'Return to live route'
                : lang === 'hr'
                  ? 'Izvorni vozni red'
                  : 'Original timetable'}
            </button>
          </div>
        </section>
      )}

      {corridorIncidents.length > 0 && (
        <section className="rounded-[var(--radius-md)] border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2 flex flex-col gap-1">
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
                  {lang === 'hr' ? `Izvanredno (${inc.stopName}):` : `Breaking (${inc.stopName}):`}
                </span>
                <span className="text-[var(--fg-muted)]">{inc.note}</span>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Live 4-KPI Summary Strip (including live transfer pickup countdown!) */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 pb-4 border-b border-[var(--border)]">
        {/* KPI 1: Current Phase / Active Leg */}
        <div>
          <div className="text-xs text-[var(--fg-subtle)] mb-1">
            {lang === 'hr' ? 'Trenutni status' : 'Current status'}
          </div>
          {isWaitingAtTransferNow && activeTransfer ? (
            <>
              <div className="text-base sm:text-lg font-bold text-[var(--status-warn)] leading-snug">
                {activeTransfer.stationName}
              </div>
              <div className="text-xs text-[var(--fg-muted)] mt-0.5">
                {lang === 'hr'
                  ? `Čekaš ${activeTransfer.outgoingCategory} ${activeTransfer.outgoingTrainNumber}`
                  : `Waiting for ${activeTransfer.outgoingCategory} ${activeTransfer.outgoingTrainNumber}`}
              </div>
            </>
          ) : activeLegIdx !== null ? (
            <>
              <div className="text-base sm:text-lg font-bold text-[var(--fg)] leading-snug">
                {legSnapshots[activeLegIdx].category} {legSnapshots[activeLegIdx].trainNumber}
              </div>
              <div className="text-xs text-[var(--fg-muted)] mt-0.5 truncate">
                {legSnapshots[activeLegIdx].confirmedLastStopName
                  ? `${lang === 'hr' ? 'Potvrđen' : 'Confirmed'}: ${legSnapshots[activeLegIdx].confirmedLastStopName}`
                  : legSnapshots[activeLegIdx].currentPositionLabel}
              </div>
            </>
          ) : isJourneyUpcoming ? (
            <>
              <div className="text-base sm:text-lg font-bold text-[var(--fg)] leading-snug">
                {originStop.name}
              </div>
              <div className="mono text-xs text-[var(--fg-muted)] mt-0.5">
                {formatMinutesHHMM(liveJourneyDep)}
                {isToday && liveJourneyDep > effectiveNowMin
                  ? ` · ${formatCountdownMin(Math.ceil(liveJourneyDep - effectiveNowMin), lang)}`
                  : ''}
              </div>
            </>
          ) : (
            <>
              <div className="text-base sm:text-lg font-bold text-[var(--fg)] leading-snug">
                {destStop.name}
              </div>
              <div className="mono text-xs text-[var(--fg-muted)] mt-0.5">
                {formatMinutesHHMM(liveJourneyArr)}
              </div>
            </>
          )}
        </div>

        {/* KPI 2: Live Transfer Pickup Countdown (ticks every second & updates from confirmed stations!) */}
        <div>
          <div className="text-xs text-[var(--fg-subtle)] mb-1">
            {activeTransfer
              ? lang === 'hr'
                ? `Dolazak za presjedanje (${activeTransfer.stationName})`
                : `Transfer pickup (${activeTransfer.stationName})`
              : t.delayLabel}
          </div>
          {activeTransfer ? (
            isToday &&
            !activeTransfer.outgoingDepartedConfirmed &&
            effectiveNowMin < activeTransfer.liveDepMin ? (
              <>
                <div className="mono tabular-nums text-base sm:text-lg font-bold text-[var(--fg)] leading-snug inline-flex items-center gap-1.5">
                  <Timer size={16} strokeWidth={2} className="text-[#14B8A6] shrink-0" aria-hidden="true" />
                  <span>
                    {effectiveNowMin < activeTransfer.livePickupArrMin
                      ? formatExactCountdown(activeTransfer.livePickupArrMin - effectiveNowMin, lang)
                      : formatExactCountdown(activeTransfer.liveDepMin - effectiveNowMin, lang)}
                  </span>
                </div>
                <div className="text-xs text-[var(--fg-muted)] mt-0.5 truncate">
                  {activeTransfer.outgoingConfirmedStopName
                    ? lang === 'hr'
                      ? `${activeTransfer.outgoingTrainNumber} kod ${activeTransfer.outgoingConfirmedStopName} (${formatSignedDelay(activeTransfer.outgoingDelayMin, 'hr')})`
                      : `${activeTransfer.outgoingTrainNumber} at ${activeTransfer.outgoingConfirmedStopName} (${formatSignedDelay(activeTransfer.outgoingDelayMin, 'en')})`
                    : lang === 'hr'
                      ? `${activeTransfer.outgoingCategory} ${activeTransfer.outgoingTrainNumber} · dolazak ${formatMinutesHHMM(activeTransfer.livePickupArrMin)}`
                      : `${activeTransfer.outgoingCategory} ${activeTransfer.outgoingTrainNumber} · ETA ${formatMinutesHHMM(activeTransfer.livePickupArrMin)}`}
                </div>
              </>
            ) : (
              <>
                <div className="mono text-base sm:text-lg font-bold text-[var(--fg)] leading-snug">
                  {activeTransfer.liveWaitMin} min
                </div>
                <div className="text-xs text-[var(--fg-muted)] mt-0.5">
                  {formatMinutesHHMM(activeTransfer.liveArrMin)} →{' '}
                  {formatMinutesHHMM(activeTransfer.liveDepMin)}
                </div>
              </>
            )
          ) : (
            <div
              className="mono text-base sm:text-lg font-bold leading-snug"
              style={{
                color:
                  finalDelayMin !== 0
                    ? getPunctualityHex(
                        classifyPunctuality(finalDelayMin, lastSnap.isLiveConfirmed, false),
                        theme === 'dark',
                        cvdMode,
                      )
                    : 'var(--status-ok)',
              }}
            >
              {formatSignedDelay(finalDelayMin, lang)}
            </div>
          )}
        </div>

        {/* KPI 3: Live Final Destination ETA */}
        <div>
          <div className="text-xs text-[var(--fg-subtle)] mb-1">
            {lang === 'hr' ? `Dolazak (${destStop.name})` : `Arrival (${destStop.name})`}
          </div>
          <div className="flex items-baseline gap-2 mono">
            <span className="text-base sm:text-lg font-bold text-[var(--fg)]">
              {formatMinutesHHMM(liveJourneyArr)}
            </span>
            {finalDelayMin !== 0 && (
              <span
                className="text-xs font-bold"
                style={{
                  color: getPunctualityHex(
                    classifyPunctuality(finalDelayMin, lastSnap.isLiveConfirmed, false),
                    theme === 'dark',
                    cvdMode,
                  ),
                }}
              >
                {finalDelayMin > 0 ? `+${finalDelayMin}m` : `${finalDelayMin}m`}
              </span>
            )}
          </div>
          <div className="mono text-xs text-[var(--fg-muted)] mt-0.5">
            {finalDelayMin !== 0
              ? `${lang === 'hr' ? 'Redovno' : 'Sched.'} ${formatMinutesHHMM(scheduledJourneyArr)}`
              : lastSnap.isLiveConfirmed
                ? lang === 'hr'
                  ? 'Potvrđeno na vrijeme'
                  : 'Confirmed on time'
                : lang === 'hr'
                  ? 'Po voznom redu'
                  : 'Per timetable'}
          </div>
        </div>

        {/* KPI 4: Total Duration & Distance */}
        <div>
          <div className="text-xs text-[var(--fg-subtle)] mb-1">
            {lang === 'hr' ? 'Ukupno trajanje' : 'Total duration'}
          </div>
          <div className="mono text-base sm:text-lg font-bold text-[var(--fg)] inline-flex items-center gap-1.5">
            <Gauge size={16} strokeWidth={1.75} className="text-[var(--fg-muted)]" aria-hidden="true" />
            <span>{formatDuration(liveTotalDuration, lang)}</span>
          </div>
          <div className="mono text-xs text-[var(--fg-muted)] mt-0.5">
            {totalDistanceKm} km · {avgSpeedKmh} km/h
          </div>
        </div>
      </section>

      {/* Sticky Mobile Journey Summary Strip (visible on phones while scrolling map + legs) */}
      <div className="lg:hidden sticky top-14 z-20 -mx-4 px-4 py-2 border-y border-[var(--border)] bg-[var(--bg)]/95 backdrop-blur-sm flex items-center justify-between gap-2 text-xs">
        <div className="min-w-0 flex items-center gap-1.5">
          <span className="font-bold text-[var(--fg)] truncate">
            {originStop.name} → {destStop.name}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0 mono">
          {activeTransfer && isToday && effectiveNowMin < activeTransfer.liveDepMin ? (
            <span
              className="inline-flex items-center gap-1 font-bold"
              style={{ color: theme === 'dark' ? '#5EEAD4' : '#0F766E' }}
            >
              <Timer size={12} strokeWidth={2} aria-hidden="true" />
              {effectiveNowMin < activeTransfer.livePickupArrMin
                ? formatExactCountdown(activeTransfer.livePickupArrMin - effectiveNowMin, lang)
                : formatExactCountdown(activeTransfer.liveDepMin - effectiveNowMin, lang)}
            </span>
          ) : (
            <span className="font-bold text-[var(--fg)]">
              {formatMinutesHHMM(liveJourneyArr)}
              {finalDelayMin !== 0 && (
                <span
                  className="ml-1"
                  style={{
                    color: getPunctualityHex(
                      classifyPunctuality(finalDelayMin, lastSnap.isLiveConfirmed, false),
                      theme === 'dark',
                    ),
                  }}
                >
                  {finalDelayMin > 0 ? `+${finalDelayMin}m` : `${finalDelayMin}m`}
                </span>
              )}
            </span>
          )}
        </div>
      </div>

      {/* Primary 2-Column Split: LEFT Sticky Full-Journey Map (matching TrainPage) + RIGHT Unified Collapsible Timeline */}
      <div className="grid grid-cols-1 lg:grid-cols-[1.15fr_1fr] gap-6 items-start">
        {/* LEFT COLUMN: Sticky Full-Journey Interactive Map */}
        <section className="lg:sticky lg:top-20 flex flex-col gap-2.5">
          <RailMap
            theme={theme}
            railNetwork={railNetwork}
            trains={mapTrains}
            stops={mapStops}
            highlightLines={staticRouteOverlay.highlightLines}
            contextLines={staticRouteOverlay.contextLines}
            approachLines={approachLines}
            busLines={staticRouteOverlay.busLines}
            busBoardingPoints={staticRouteOverlay.busBoardingPoints}
            transferStops={mapTransferStops}
            hasContextLegend={staticRouteOverlay.contextLines.length > 0}
            hasBusRouteLegend={staticRouteOverlay.busLines.length > 0}
            hasApproachLegend={approachLines.length > 0}
            selectedTrainNumber={selectedMapTrain}
            onSelectTrain={(tr) =>
              setSelectedMapTrain((cur) => (cur === tr.trainNumber ? null : tr.trainNumber))
            }
            onClearSelection={() => setSelectedMapTrain(null)}
            fitKey={fitKey}
            heightClass="h-[310px] sm:h-[380px] lg:h-[560px]"
            lang={lang}
          />

          {/* Compact Selected Train Info Strip when user taps a train arrow on the journey map */}
          {selectedTrainObj && (
            <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <div className="font-bold text-[var(--fg)]">
                  {selectedTrainObj.category} {selectedTrainObj.trainNumber} ·{' '}
                  {selectedTrainObj.originName} → {selectedTrainObj.destinationName}
                </div>
                <div className="text-[var(--fg-muted)] mt-0.5">
                  {selectedTrainObj.confirmedLastStopName
                    ? `${lang === 'hr' ? 'Potvrđen' : 'Confirmed'}: ${selectedTrainObj.confirmedLastStopName}`
                    : selectedTrainObj.currentPositionLabel}
                  {selectedTrainObj.delayMinutes !== null && (
                    <span className="mono font-semibold ml-1.5">
                      ({formatSignedDelay(selectedTrainObj.delayMinutes, lang)})
                    </span>
                  )}
                </div>
              </div>
              <Link
                to={`/vlak/${encodeURIComponent(selectedTrainObj.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
                className="btn-ghost !min-h-[32px] !px-2.5 text-xs shrink-0"
              >
                <span>{lang === 'hr' ? 'Otvori vlak' : 'Open train'}</span>
                <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
              </Link>
            </div>
          )}
        </section>

        {/* RIGHT COLUMN: Unified Multi-Leg Timeline (collapsible stops per leg) */}
        <div className="flex flex-col gap-3.5">
          {resolvedLegs.length > 1 && (() => {
            const allExpanded = resolvedLegs.every((_, idx) => Boolean(expandedLegs[idx]));
            return (
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--fg-muted)]">
                  {lang === 'hr'
                    ? `${resolvedLegs.length} dionice · klikni dionicu za prikaz stajališta`
                    : `${resolvedLegs.length} legs · expand any leg to view stops`}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const next: Record<number, boolean> = {};
                    for (let idx = 0; idx < resolvedLegs.length; idx++) {
                      next[idx] = !allExpanded;
                    }
                    setExpandedLegs(next);
                  }}
                  className="text-xs font-semibold text-[var(--accent-text)] hover:underline cursor-pointer shrink-0"
                >
                  {allExpanded
                    ? lang === 'hr'
                      ? 'Sažmi sva stajališta'
                      : 'Collapse all stops'
                    : lang === 'hr'
                      ? 'Proširi sva stajališta'
                      : 'Expand all stops'}
                </button>
              </div>
            );
          })()}

          {resolvedLegs.map((leg, legIdx) => {
            const snap = legSnapshots[legIdx];
            if (!snap) return null;

            const isLegExpanded =
              resolvedLegs.length === 1
                ? expandedLegs[legIdx] ?? true
                : expandedLegs[legIdx] ?? false;
            const toggleLegStops = () =>
              setExpandedLegs((prev) => ({
                ...prev,
                [legIdx]: !(
                  resolvedLegs.length === 1
                    ? prev[legIdx] ?? true
                    : prev[legIdx] ?? false
                ),
              }));

            const legStartEntry = snap.timeline[leg.boardPos];
            const legEndEntry = snap.timeline[leg.alightPos];
            const legDelayMin = Math.round(
              legEndEntry.estimatedArrMin - legEndEntry.scheduledArrMin,
            );
            const legDurMin = Math.max(
              1,
              Math.round(legEndEntry.estimatedArrMin - legStartEntry.estimatedDepMin),
            );
            const legSliceEntries = snap.timeline.slice(leg.boardPos, leg.alightPos + 1);
            const scopedTrainUrl = `/vlak/${encodeURIComponent(snap.trainNumber)}?date=${encodeURIComponent(dateStr)}&from=${encodeURIComponent(leg.spec.fromStopId)}&to=${encodeURIComponent(leg.spec.toStopId)}`;
            const primaryAlert =
              snap.alerts.find((a) => isAlertReplacementBusForTrain(a, snap.trainNumber)) ??
              snap.alerts[0] ??
              null;
            const primaryIsBus = primaryAlert
              ? isAlertReplacementBusForTrain(primaryAlert, snap.trainNumber)
              : false;

            const delayToneColor =
              legDelayMin !== 0 || snap.isLiveConfirmed
                ? getPunctualityHex(
                    classifyPunctuality(legDelayMin, snap.isLiveConfirmed, false),
                    theme === 'dark',
                    cvdMode,
                  )
                : null;

            const transferAfter = liveTransfers[legIdx] ?? null;

            return (
              <div key={`${snap.trainNumber}-${legIdx}`} className="flex flex-col gap-3">
                {/* Leg Header Box */}
                <section className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                  <div className="px-3.5 py-3 border-b border-[var(--border)] flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="mono text-[11px] font-bold w-5 h-5 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)] inline-flex items-center justify-center shrink-0">
                          {legIdx + 1}
                        </span>
                        <Link
                          to={scopedTrainUrl}
                          className="mono text-xs font-bold px-2 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-fg)] hover:opacity-90 shrink-0"
                        >
                          {snap.category} {snap.trainNumber}
                        </Link>
                        <span className="text-sm font-bold text-[var(--fg)] truncate">
                          {legStartEntry.stopName} → {legEndEntry.stopName}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {delayToneColor && (
                          <span
                            className="mono text-xs font-bold px-1.5 py-0.5 rounded bg-[var(--surface-subtle)]"
                            style={{ color: delayToneColor }}
                          >
                            {formatSignedDelay(legDelayMin, lang)}
                          </span>
                        )}
                        <Link
                          to={scopedTrainUrl}
                          className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-text)] hover:underline"
                          title={
                            lang === 'hr'
                              ? 'Otvori zasebnu stranicu ovog vlaka'
                              : 'Open individual train page'
                          }
                        >
                          <span>{lang === 'hr' ? 'Vlak' : 'Train'}</span>
                          <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
                        </Link>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--fg-muted)]">
                      <span className="mono font-medium text-[var(--fg)]">
                        {formatMinutesHHMM(legStartEntry.estimatedDepMin)} →{' '}
                        {formatMinutesHHMM(legEndEntry.estimatedArrMin)} (
                        {formatDuration(legDurMin, lang)})
                      </span>
                      <span className="mono">
                        {legSliceEntries.length} {t.stopsCount} · {leg.distanceKm} km
                      </span>
                      {snap.amenities.lowFloorConfirmed && (
                        <span className="inline-flex items-center gap-1 text-[var(--status-ok)]">
                          <TrainFront size={12} strokeWidth={1.75} aria-hidden="true" />
                          {t.lowFloorYes}
                        </span>
                      )}
                      {snap.amenities.bikesConfirmed && (
                        <span className="inline-flex items-center gap-1">
                          <Bike size={12} strokeWidth={1.75} aria-hidden="true" />
                          {t.bikesYes}
                        </span>
                      )}
                    </div>

                    {isToday && snap.runState === 'running' && (
                      <div className="text-xs text-[var(--fg-muted)] flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-0.5">
                        <span className="inline-flex items-center gap-1.5 text-[var(--fg)] font-medium">
                          <span
                            className="w-2 h-2 rounded-full inline-block"
                            style={{
                              backgroundColor: getPunctualityHex(
                                classifyPunctuality(
                                  snap.delayMinutes,
                                  snap.isLiveConfirmed,
                                  snap.isCurrentlyBus,
                                ),
                                theme === 'dark',
                                cvdMode,
                              ),
                            }}
                          />
                          {snap.confirmedLastStopName
                            ? lang === 'hr'
                              ? `Potvrđen: ${snap.confirmedLastStopName}`
                              : `Confirmed: ${snap.confirmedLastStopName}`
                            : snap.currentPositionLabel}
                        </span>
                        {snap.nextStopName && (
                          <span className="text-[var(--fg-subtle)]">
                            · {t.nextStop}: {snap.nextStopName}
                            {snap.nextStopTimeMin !== null ? (
                              <span className="mono ml-1">
                                ({formatMinutesHHMM(snap.nextStopTimeMin)})
                              </span>
                            ) : null}
                          </span>
                        )}
                      </div>
                    )}

                    {legTurnarounds[legIdx] && (() => {
                      const inc = legTurnarounds[legIdx]!;
                      const isWarn = inc.isOverdueUnconfirmed || (inc.isApproaching && inc.delayMin >= 5);
                      const labelText =
                        inc.relation === 'feeder'
                          ? lang === 'hr'
                            ? '← Vezni vlak (moguće čekanje veze)'
                            : '← Feeder train (possible connection hold)'
                          : inc.confidence === 'confirmed'
                            ? lang === 'hr'
                              ? `← Dolazeća garnitura${inc.unitCode ? ` (${inc.unitCode})` : ''}`
                              : `← Incoming consist${inc.unitCode ? ` (${inc.unitCode})` : ''}`
                            : lang === 'hr'
                              ? '← Moguća dolazeća garnitura'
                              : '← Probable incoming consist';
                      const statusText = inc.isOverdueUnconfirmed
                        ? lang === 'hr'
                          ? `još nije stigao · oček. ~${formatMinutesHHMM(inc.liveArrMin)}${inc.confirmedStopName ? ` (${inc.confirmedStopName})` : ''}`
                          : `not yet arrived · ETA ~${formatMinutesHHMM(inc.liveArrMin)}${inc.confirmedStopName ? ` (${inc.confirmedStopName})` : ''}`
                        : inc.hasArrived
                          ? inc.arrivalConfirmed
                            ? lang === 'hr'
                              ? `stigao ${formatMinutesHHMM(inc.liveArrMin)}`
                              : `arrived ${formatMinutesHHMM(inc.liveArrMin)}`
                            : lang === 'hr'
                              ? `po voznom redu ${formatMinutesHHMM(inc.liveArrMin)}`
                              : `sched. ${formatMinutesHHMM(inc.liveArrMin)}`
                          : lang === 'hr'
                            ? `stiže ~${formatMinutesHHMM(inc.liveArrMin)}${inc.delayMin > 0 ? ` (+${inc.delayMin}m)` : ''}`
                            : `ETA ~${formatMinutesHHMM(inc.liveArrMin)}${inc.delayMin > 0 ? ` (+${inc.delayMin}m)` : ''}`;
                      return (
                        <Link
                          to={`/vlak/${encodeURIComponent(inc.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
                          className={`mt-0.5 px-2.5 py-1.5 rounded-[var(--radius-sm)] border text-xs flex flex-wrap items-center justify-between gap-2 transition-colors ${
                            isWarn
                              ? 'border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] hover:opacity-90'
                              : 'border-[#14B8A6]/35 bg-[#14B8A6]/10 hover:bg-[#14B8A6]/15'
                          }`}
                        >
                          <span className="text-[var(--fg)] font-medium">
                            <span
                              style={
                                isWarn
                                  ? undefined
                                  : { color: theme === 'dark' ? '#5EEAD4' : '#0F766E' }
                              }
                              className={`font-semibold ${isWarn ? 'text-[var(--status-warn)]' : ''}`}
                            >
                              {labelText}
                            </span>
                            {': '}
                            <span className="mono font-bold">
                              {inc.category} {inc.trainNumber}
                            </span>{' '}
                            <span className="text-[var(--fg-muted)]">
                              ({inc.originName} → {inc.stationName})
                            </span>
                          </span>
                          <span
                            className={`mono text-[11px] font-semibold shrink-0 ${
                              isWarn ? 'text-[var(--status-warn)]' : 'text-[var(--fg)]'
                            }`}
                          >
                            {statusText}
                          </span>
                        </Link>
                      );
                    })()}

                    {primaryAlert && (
                      <Link
                        to={`/stanje?alert=${encodeURIComponent(primaryAlert.id)}`}
                        className="mt-0.5 px-2.5 py-1.5 rounded-[var(--radius-sm)] bg-[var(--status-warn-soft)] text-xs text-[var(--status-warn)] flex items-center justify-between gap-2 hover:opacity-90 transition-opacity"
                      >
                        <span className="flex flex-col gap-0.5 min-w-0">
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            {primaryIsBus ? (
                              <Bus size={13} strokeWidth={2} className="shrink-0" aria-hidden="true" />
                            ) : (
                              <AlertTriangle size={13} strokeWidth={2} className="shrink-0" aria-hidden="true" />
                            )}
                            <span className="font-semibold truncate">
                              {primaryIsBus
                                ? lang === 'hr'
                                  ? `Zamjenski autobus · ${primaryAlert.title}`
                                  : `Replacement bus · ${primaryAlert.title}`
                                : primaryAlert.title}
                            </span>
                            {primaryAlert.timeWindow && (
                              <span className="mono text-[11px] opacity-85 shrink-0 hidden sm:inline">
                                ({primaryAlert.timeWindow})
                              </span>
                            )}
                          </span>
                          {primaryAlert.category === 'daily' && (
                            <span className="text-[11px] leading-snug opacity-90 line-clamp-2 pl-[19px]">
                              {getAlertSummaryForTrain(primaryAlert, snap.trainNumber)}
                            </span>
                          )}
                        </span>
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold shrink-0 underline-offset-2 hover:underline">
                          <span>{lang === 'hr' ? 'Stanje' : 'Status'}</span>
                          <ArrowRight size={11} strokeWidth={2} aria-hidden="true" />
                        </span>
                      </Link>
                    )}
                  </div>

                  {/* Collapsible Toggle for Stops Strictly on Passenger's Slice of This Leg */}
                  <button
                    type="button"
                    onClick={toggleLegStops}
                    aria-expanded={isLegExpanded}
                    className="w-full px-3.5 py-2 flex items-center justify-between gap-2 text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-subtle)] cursor-pointer transition-colors"
                  >
                    <span>
                      {isLegExpanded
                        ? lang === 'hr'
                          ? `Sakrij stajališta (${legSliceEntries.length})`
                          : `Hide stops (${legSliceEntries.length})`
                        : lang === 'hr'
                          ? `Stajališta dionice (${legSliceEntries.length})`
                          : `Leg stops (${legSliceEntries.length})`}
                    </span>
                    <ChevronDown
                      size={15}
                      className="chevron-rotate shrink-0"
                      data-open={isLegExpanded}
                      aria-hidden="true"
                    />
                  </button>

                  <div className="collapsible-grid" data-open={isLegExpanded}>
                    <div className="collapsible-inner">
                      <div className="px-3 py-2 border-t border-[var(--border)] flex flex-col">
                    {legSliceEntries.map((stop, sliceIdx) => {
                      const isFirstInLeg = sliceIdx === 0;
                      const isLastInLeg = sliceIdx === legSliceEntries.length - 1;
                      const isPassed = stop.status === 'passed';
                      const isCurrent = stop.status === 'current';
                      const isBusStop = staticRouteOverlay.busStopIds.has(stop.stopId);
                      const isConfirmedReached = Boolean(
                        stop.confirmed && (isPassed || isCurrent),
                      );
                      let prevConfirmedDelayMin: number | null = null;
                      if (isConfirmedReached) {
                        for (let p = sliceIdx - 1; p >= 0; p--) {
                          const prevSt = legSliceEntries[p];
                          if (prevSt.confirmed && (prevSt.status === 'passed' || prevSt.status === 'current')) {
                            prevConfirmedDelayMin = prevSt.delayMin;
                            break;
                          }
                        }
                      }
                      const confirmedSegmentDelta =
                        prevConfirmedDelayMin !== null ? stop.delayMin - prevConfirmedDelayMin : null;

                      const shownEstMin = isLastInLeg
                        ? stop.estimatedArrMin
                        : stop.estimatedDepMin;
                      const shownSchedMin = isLastInLeg
                        ? stop.scheduledArrMin
                        : stop.scheduledDepMin;
                      const shownDelayMin = Math.round(shownEstMin - shownSchedMin);
                      const isUnconfirmedPast = Boolean(
                        isPassed && !stop.confirmed && snap.isLiveConfirmed,
                      );
                      const hasLaterConfirmedDelay =
                        isUnconfirmedPast &&
                        shownDelayMin === 0 &&
                        ((snap.confirmedLastStopDelayMin !== null &&
                          Math.abs(snap.confirmedLastStopDelayMin) >= 5) ||
                          legSliceEntries
                            .slice(sliceIdx + 1)
                            .some((later) => later.confirmed && Math.abs(later.delayMin) >= 5));
                      const isEstimatedPast = isUnconfirmedPast && shownDelayMin !== 0;
                      const prevStop = sliceIdx > 0 ? legSliceEntries[sliceIdx - 1] : null;
                      const prevShownDelayMin = prevStop
                        ? Math.round(prevStop.estimatedDepMin - prevStop.scheduledDepMin)
                        : null;
                      const delayChangedHere =
                        prevShownDelayMin === null || shownDelayMin !== prevShownDelayMin;
                      const showDelayDetail =
                        shownDelayMin !== 0 &&
                        (isConfirmedReached ||
                          delayChangedHere ||
                          isFirstInLeg ||
                          isLastInLeg);

                      const stopToneColor = isConfirmedReached
                        ? getPunctualityHex(
                            classifyPunctuality(stop.delayMin, true, false),
                            theme === 'dark',
                            cvdMode,
                          )
                        : shownDelayMin !== 0
                          ? getPunctualityHex(
                              classifyPunctuality(shownDelayMin, false, false),
                              theme === 'dark',
                              cvdMode,
                            )
                          : null;

                      const dotColor = isBusStop
                        ? 'var(--status-warn)'
                        : isConfirmedReached && stopToneColor
                          ? stopToneColor
                          : isCurrent
                            ? 'var(--accent)'
                            : isPassed
                              ? '#64748B'
                              : isFirstInLeg || isLastInLeg
                                ? 'var(--accent)'
                                : 'var(--fg)';

                      return (
                        <div
                          key={`${legIdx}-${stop.stopId}-${sliceIdx}`}
                          className="grid grid-cols-[60px_22px_1fr_auto] gap-2.5 items-stretch"
                        >
                          {/* Time column */}
                          <div
                            className="py-1.5 mono text-right"
                            title={
                              shownDelayMin !== 0
                                ? lang === 'hr'
                                  ? `Redovno ${formatMinutesHHMM(shownSchedMin)} (${shownDelayMin > 0 ? '+' : ''}${shownDelayMin} min)`
                                  : `Scheduled ${formatMinutesHHMM(shownSchedMin)} (${shownDelayMin > 0 ? '+' : ''}${shownDelayMin} min)`
                                : undefined
                            }
                          >
                            <div
                              className={`text-sm font-semibold leading-tight ${
                                isCurrent
                                  ? 'text-[var(--accent-text)]'
                                  : isPassed
                                    ? 'text-[var(--fg-subtle)]'
                                    : 'text-[var(--fg)]'
                              }`}
                            >
                              {isEstimatedPast ? `~${formatMinutesHHMM(shownEstMin)}` : formatMinutesHHMM(shownEstMin)}
                            </div>
                            {showDelayDetail && (
                              <div className="text-[11px] leading-tight mt-0.5 flex items-center justify-end gap-1">
                                <span className="line-through text-[var(--fg-subtle)]">
                                  {formatMinutesHHMM(shownSchedMin)}
                                </span>
                                <span
                                  className="font-semibold"
                                  style={{ color: stopToneColor ?? 'var(--fg-muted)' }}
                                >
                                  {shownDelayMin > 0 ? `+${shownDelayMin}` : shownDelayMin}m
                                </span>
                              </div>
                            )}
                          </div>

                          {/* Vertical rail spine + station dot */}
                          <div className="relative flex flex-col items-center">
                            <div
                              className="w-0.5 flex-1"
                              style={{
                                backgroundColor: isFirstInLeg
                                  ? 'transparent'
                                  : isBusStop
                                    ? 'var(--status-warn)'
                                    : isPassed
                                      ? '#64748B'
                                      : 'var(--border-strong)',
                              }}
                            />
                            <span
                              className={`shrink-0 rounded-full border-2 ${
                                isCurrent
                                  ? 'w-3.5 h-3.5'
                                  : isFirstInLeg || isLastInLeg
                                    ? 'w-3 h-3'
                                    : 'w-2.5 h-2.5'
                              }`}
                              style={{
                                backgroundColor:
                                  isPassed || isCurrent || isFirstInLeg || isLastInLeg || isBusStop
                                    ? dotColor
                                    : 'var(--surface)',
                                borderColor: dotColor,
                              }}
                            />
                            <div
                              className="w-0.5 flex-1"
                              style={{
                                backgroundColor: isLastInLeg
                                  ? 'transparent'
                                  : isBusStop
                                    ? 'var(--status-warn)'
                                    : isPassed
                                      ? '#64748B'
                                      : 'var(--border-strong)',
                              }}
                            />
                          </div>

                          {/* Station name, role badges & single-track crossing / dwell annotation */}
                          <div className="py-1.5 min-w-0 flex flex-col justify-center">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              <Link
                                to={`/kolodvor/${encodeURIComponent(stop.stopId)}`}
                                className={`text-sm hover:underline truncate ${
                                  isFirstInLeg || isLastInLeg || isCurrent
                                    ? 'font-semibold text-[var(--fg)]'
                                    : isPassed
                                      ? 'text-[var(--fg-subtle)]'
                                      : 'text-[var(--fg)]'
                                }`}
                              >
                                {stop.stopName}
                              </Link>

                              {isFirstInLeg && legIdx === 0 && (
                                <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-text)]">
                                  {lang === 'hr' ? 'Polazak' : 'Start'}
                                </span>
                              )}
                              {isLastInLeg && legIdx === resolvedLegs.length - 1 && (
                                <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-text)]">
                                  {lang === 'hr' ? 'Odredište' : 'Finish'}
                                </span>
                              )}
                              {isBusStop && (
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
                                  <Bus size={10} strokeWidth={2} aria-hidden="true" />
                                  BUS
                                </span>
                              )}
                            </div>
                            {(() => {
                              const absPos = leg.boardPos + sliceIdx;
                              const holdInfo = legStationHolds[legIdx]?.byPos.get(absPos);
                              if (!holdInfo) return null;
                              return (
                                <StationHoldBadge
                                  hold={holdInfo}
                                  dateStr={dateStr}
                                  isCurrent={isCurrent}
                                  isPassed={isPassed}
                                  lang={lang}
                                />
                              );
                            })()}
                          </div>

                          {/* Right status / speed column */}
                          <div className="py-1.5 text-right text-[11px] mono text-[var(--fg-subtle)] self-center shrink-0">
                            {isConfirmedReached ? (
                              <span
                                className="font-semibold"
                                style={{ color: stopToneColor ?? 'var(--status-ok)' }}
                                title={
                                  confirmedSegmentDelta !== null && Math.abs(confirmedSegmentDelta) >= 2
                                    ? lang === 'hr'
                                      ? `Potvrđeno iz HŽPP uživo · promjena na dionici: ${confirmedSegmentDelta > 0 ? `+${confirmedSegmentDelta}` : confirmedSegmentDelta} min`
                                      : `Confirmed by HŽPP live · segment change: ${confirmedSegmentDelta > 0 ? `+${confirmedSegmentDelta}` : confirmedSegmentDelta} min`
                                    : lang === 'hr'
                                      ? 'Potvrđen prolazak/dolazak iz HŽPP uživo podataka'
                                      : 'Confirmed by live HŽPP telemetry'
                                }
                              >
                                ✓ {formatSignedDelay(stop.delayMin, lang)}
                                {confirmedSegmentDelta !== null && Math.abs(confirmedSegmentDelta) >= 2 && (
                                  <span className="ml-1 text-[10px] font-normal opacity-80">
                                    ({confirmedSegmentDelta > 0 ? `+${confirmedSegmentDelta}` : `−${Math.abs(confirmedSegmentDelta)}`})
                                  </span>
                                )}
                              </span>
                            ) : hasLaterConfirmedDelay ? (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-subtle)] text-[var(--fg-subtle)] border border-[var(--border)]"
                                title={
                                  lang === 'hr'
                                    ? 'Vrijeme iz voznog reda (HŽPP nije poslao potvrdu na ovoj stanici)'
                                    : 'Timetable time only (not confirmed live by HŽPP)'
                                }
                              >
                                {lang === 'hr' ? 'po VR' : 'sched.'}
                              </span>
                            ) : stop.segmentSpeedKmh ? (
                              <span>{stop.segmentSpeedKmh} km/h</span>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                      </div>
                    </div>
                  </div>
                </section>

                {/* Live Transfer & Connecting Train Pickup Card between Leg i and Leg i+1 */}
                {transferAfter && (() => {
                  const depStatus = transferAfter.outgoingDepartureStatus;
                  const isDepartedConfirmed = depStatus === 'departed_confirmed';
                  const isDepartedEstimated = depStatus === 'departed_estimated';
                  const isPossiblyHolding = depStatus === 'possibly_holding';
                  const isSmallNegativeBeforeDep =
                    !isDepartedConfirmed &&
                    !isDepartedEstimated &&
                    !isPossiblyHolding &&
                    transferAfter.liveWaitMin < 2 &&
                    transferAfter.liveWaitMin >= -12;

                  const riskCfg = RISK_STYLE[transferAfter.liveRisk];
                  const pillColor = isDepartedConfirmed || isDepartedEstimated
                    ? 'var(--fg-muted)'
                    : isPossiblyHolding || isSmallNegativeBeforeDep
                      ? 'var(--status-warn)'
                      : riskCfg.color;
                  const pillBg = isDepartedConfirmed || isDepartedEstimated
                    ? 'var(--surface)'
                    : isPossiblyHolding || isSmallNegativeBeforeDep
                      ? 'var(--status-warn-soft)'
                      : riskCfg.bg;
                  const PillIcon = isDepartedConfirmed
                    ? CheckCircle2
                    : isDepartedEstimated
                      ? TrainFront
                      : isPossiblyHolding || isSmallNegativeBeforeDep
                        ? Clock
                        : riskCfg.icon;

                  const pillLabel = isDepartedConfirmed
                    ? lang === 'hr'
                      ? `Potvrđeno prošao (${transferAfter.outgoingTrainNumber})`
                      : `Confirmed departed (${transferAfter.outgoingTrainNumber})`
                    : isDepartedEstimated
                      ? lang === 'hr'
                        ? `Prošao (${formatMinutesHHMM(transferAfter.liveDepMin)})`
                        : `Departed (${formatMinutesHHMM(transferAfter.liveDepMin)})`
                      : isPossiblyHolding
                        ? lang === 'hr'
                          ? 'Moguće čeka vezu'
                          : 'May be holding'
                        : isSmallNegativeBeforeDep
                          ? lang === 'hr'
                            ? 'Moguće čekanje veze'
                            : 'May wait for connection'
                          : transferAfter.liveRisk === 'safe'
                            ? t.riskSafe
                            : transferAfter.liveRisk === 'tight'
                              ? t.riskTight
                              : transferAfter.liveRisk === 'risky'
                                ? t.riskRisky
                                : t.riskMissed;

                  const showWaitSuffixInPill =
                    !isDepartedConfirmed && !isDepartedEstimated && !isPossiblyHolding;

                  const nextLeg = resolvedLegs[legIdx + 1];
                  const nextSnap = legSnapshots[legIdx + 1];
                  const approachStops =
                    nextLeg && nextSnap && nextLeg.boardPos > 0
                      ? nextSnap.timeline.slice(0, nextLeg.boardPos + 1)
                      : [];
                  const isWaitingHere = transferAfter.transferPhase === 'waiting_at_transfer';

                  return (
                    <section
                      className={`rounded-[var(--radius-md)] border overflow-hidden divide-y divide-[var(--border)] ${
                        isWaitingHere
                          ? 'border-[#14B8A6] bg-[var(--surface)]'
                          : 'border-[var(--border-strong)] bg-[var(--surface-subtle)]'
                      }`}
                    >
                      {/* Transfer Title + Calm Factual Status Pill */}
                      <div className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <Clock
                            size={15}
                            strokeWidth={2}
                            className="text-[#14B8A6] shrink-0"
                            aria-hidden="true"
                          />
                          <span className="text-sm font-bold text-[var(--fg)] truncate">
                            {lang === 'hr'
                              ? `Presjedanje · ${transferAfter.stationName}`
                              : `Transfer · ${transferAfter.stationName}`}
                          </span>
                        </div>

                        <span
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-xs font-semibold shrink-0 border border-transparent"
                          style={{
                            backgroundColor: pillBg,
                            color: pillColor,
                            borderColor:
                              isDepartedConfirmed || isDepartedEstimated
                                ? 'var(--border)'
                                : 'transparent',
                          }}
                        >
                          <PillIcon size={12} strokeWidth={2} aria-hidden="true" />
                          <span>{pillLabel}</span>
                          {showWaitSuffixInPill && (
                            <span className="mono">· {transferAfter.liveWaitMin} min</span>
                          )}
                        </span>
                      </div>

                      {/* Hairline-Separated 3-Column Timing Row (flat, zero nested card chrome) */}
                      <div className="grid grid-cols-3 divide-x divide-[var(--border)] text-xs bg-[var(--bg)]/50">
                        <div className="px-3 py-2">
                          <div className="text-[11px] text-[var(--fg-subtle)]">
                            {lang === 'hr' ? 'Dolazak' : 'Arrival'} {snap.trainNumber}
                          </div>
                          <div className="mono font-bold text-[var(--fg)] mt-0.5">
                            {formatMinutesHHMM(transferAfter.liveArrMin)}
                            {transferAfter.incomingDelayMin !== 0 && (
                              <span
                                className="ml-1 text-[11px]"
                                style={{
                                  color: getPunctualityHex(
                                    classifyPunctuality(
                                      transferAfter.incomingDelayMin,
                                      transferAfter.incomingConfirmed,
                                      false,
                                    ),
                                    theme === 'dark',
                                    cvdMode,
                                  ),
                                }}
                              >
                                {transferAfter.incomingDelayMin > 0
                                  ? `+${transferAfter.incomingDelayMin}m`
                                  : `${transferAfter.incomingDelayMin}m`}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="text-center px-2 py-2">
                          <div className="text-[11px] text-[var(--fg-subtle)]">
                            {isDepartedConfirmed || isDepartedEstimated || isPossiblyHolding
                              ? lang === 'hr'
                                ? `Status ${transferAfter.outgoingTrainNumber}`
                                : `Status ${transferAfter.outgoingTrainNumber}`
                              : lang === 'hr'
                                ? 'Presjedanje'
                                : 'Transfer'}
                          </div>
                          <div
                            className="mono font-bold mt-0.5"
                            style={{ color: pillColor }}
                          >
                            {isDepartedConfirmed
                              ? lang === 'hr'
                                ? '✓ Prošao'
                                : '✓ Departed'
                              : isDepartedEstimated
                                ? lang === 'hr'
                                  ? 'Prošao'
                                  : 'Departed'
                                : isPossiblyHolding
                                  ? lang === 'hr'
                                    ? 'Čeka vezu?'
                                    : 'Holding?'
                                  : transferAfter.liveWaitMin >= 0
                                    ? `~${transferAfter.liveWaitMin} min`
                                    : `${transferAfter.liveWaitMin} min`}
                          </div>
                        </div>

                        <div className="text-right px-3 py-2">
                          <div className="text-[11px] text-[var(--fg-subtle)]">
                            {lang === 'hr' ? 'Polazak' : 'Departure'}{' '}
                            {transferAfter.outgoingTrainNumber}
                          </div>
                          <div className="mono font-bold text-[var(--fg)] mt-0.5">
                            {formatMinutesHHMM(transferAfter.liveDepMin)}
                            {transferAfter.outgoingDelayMin !== 0 && (
                              <span
                                className="ml-1 text-[11px]"
                                style={{
                                  color: getPunctualityHex(
                                    classifyPunctuality(
                                      transferAfter.outgoingDelayMin,
                                      transferAfter.outgoingConfirmed,
                                      false,
                                    ),
                                    theme === 'dark',
                                    cvdMode,
                                  ),
                                }}
                              >
                                {transferAfter.outgoingDelayMin > 0
                                  ? `+${transferAfter.outgoingDelayMin}m`
                                  : `${transferAfter.outgoingDelayMin}m`}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Factual clarification when departing is confirmed, possibly holding, or overlapping */}
                      {isDepartedConfirmed && transferAfter.outgoingDepartedConfirmedStopName && (
                        <div className="px-3.5 py-2 text-[11px] text-[var(--fg-muted)] leading-snug">
                          {lang === 'hr'
                            ? `✓ Vlak ${transferAfter.outgoingTrainNumber} potvrđen iza kolodvora (zadnja potvrda: ${transferAfter.outgoingDepartedConfirmedStopName}).`
                            : `✓ Train ${transferAfter.outgoingTrainNumber} confirmed past ${transferAfter.stationName} (latest: ${transferAfter.outgoingDepartedConfirmedStopName}).`}
                        </div>
                      )}
                      {isPossiblyHolding && (
                        <div className="px-3.5 py-2 text-[11px] text-[var(--status-warn)] bg-[var(--status-warn-soft)] leading-snug">
                          {transferAfter.isJunctionFeederConnection
                            ? lang === 'hr'
                              ? `Čvorište ${transferAfter.stationName}: ${transferAfter.outgoingTrainNumber} (${formatMinutesHHMM(transferAfter.liveDepMin)}) još nije potvrđen dalje, moguće čeka ${snap.hasReplacementBus ? 'autobus/' : 'vezu '}${snap.trainNumber} (bez javnog jamstva HŽPP-a).`
                              : `Junction ${transferAfter.stationName}: ${transferAfter.outgoingTrainNumber} (${formatMinutesHHMM(transferAfter.liveDepMin)}) has no downstream confirmation yet, may be holding for ${snap.hasReplacementBus ? 'bus/' : ''}${snap.trainNumber}.`
                            : lang === 'hr'
                              ? `Polazak ${transferAfter.outgoingTrainNumber} (${formatMinutesHHMM(transferAfter.liveDepMin)}) još nije potvrđen na idućoj stanici, moguće čeka vezu ${snap.trainNumber}.`
                              : `Departure of ${transferAfter.outgoingTrainNumber} (${formatMinutesHHMM(transferAfter.liveDepMin)}) is unconfirmed downstream, may be holding for ${snap.trainNumber}.`}
                        </div>
                      )}
                      {isSmallNegativeBeforeDep && (
                        <div className="px-3.5 py-2 text-[11px] text-[var(--fg-muted)] leading-snug">
                          {lang === 'hr'
                            ? `Dolazak ${snap.trainNumber} kasni ${Math.abs(transferAfter.liveWaitMin)} min iza polaska ${transferAfter.outgoingTrainNumber}. Čvorišni vlakovi ponekad pričekaju; čim ${transferAfter.outgoingTrainNumber} potvrdi idući kolodvor, prikazat će se „✓ Prošao”.`
                            : `${snap.trainNumber} ETA is ${Math.abs(transferAfter.liveWaitMin)} min after ${transferAfter.outgoingTrainNumber} departure. Junction trains sometimes hold; status switches to “✓ Departed” once confirmed downstream.`}
                        </div>
                      )}

                      {/* Integrated Live Second-by-Second Pickup Countdown Strip */}
                      {isToday && !isDepartedConfirmed && effectiveNowMin < transferAfter.liveDepMin && (() => {
                        const arrivingStill = effectiveNowMin < transferAfter.livePickupArrMin;
                        const remainingMin = arrivingStill
                          ? transferAfter.livePickupArrMin - effectiveNowMin
                          : transferAfter.liveDepMin - effectiveNowMin;
                        const countdownText = formatExactCountdown(remainingMin, lang);
                        return (
                          <div className="bg-[#14B8A6]/10 px-3.5 py-2.5 flex flex-col gap-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span className="font-semibold text-[var(--fg)] inline-flex items-center gap-1.5">
                                <Timer
                                  size={14}
                                  strokeWidth={2}
                                  className="text-[#14B8A6] shrink-0"
                                  aria-hidden="true"
                                />
                                <span>
                                  {arrivingStill
                                    ? lang === 'hr'
                                      ? `${transferAfter.outgoingCategory} ${transferAfter.outgoingTrainNumber} stiže (${formatMinutesHHMM(transferAfter.livePickupArrMin)})`
                                      : `${transferAfter.outgoingCategory} ${transferAfter.outgoingTrainNumber} arrives (${formatMinutesHHMM(transferAfter.livePickupArrMin)})`
                                    : lang === 'hr'
                                      ? `${transferAfter.outgoingCategory} ${transferAfter.outgoingTrainNumber} u kolodvoru · polazak ${formatMinutesHHMM(transferAfter.liveDepMin)}`
                                      : `${transferAfter.outgoingCategory} ${transferAfter.outgoingTrainNumber} at station · departs ${formatMinutesHHMM(transferAfter.liveDepMin)}`}
                                </span>
                              </span>

                              <span
                                className="mono tabular-nums text-sm sm:text-base font-bold"
                                style={{ color: theme === 'dark' ? '#5EEAD4' : '#0F766E' }}
                              >
                                {countdownText}
                              </span>
                            </div>

                            {/* Confirmed-station status & progress bar showing eaten approach track */}
                            {transferAfter.hasIncomingApproach && (
                              <>
                                <div className="w-full h-1.5 rounded-full bg-[var(--border)] overflow-hidden">
                                  <div
                                    className="h-full rounded-full bg-[#14B8A6] transition-all duration-500"
                                    style={{
                                      width: `${Math.round(transferAfter.approachProgressRatio * 100)}%`,
                                    }}
                                  />
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-[var(--fg-muted)]">
                                  <span>
                                    {transferAfter.outgoingConfirmedStopName
                                      ? lang === 'hr'
                                        ? `Potvrđen: ${transferAfter.outgoingConfirmedStopName} (${formatSignedDelay(transferAfter.outgoingDelayMin, 'hr')})`
                                        : `Confirmed: ${transferAfter.outgoingConfirmedStopName} (${formatSignedDelay(transferAfter.outgoingDelayMin, 'en')})`
                                      : transferAfter.isApproachingTransfer
                                        ? `${transferAfter.outgoingCurrentPositionLabel}`
                                        : lang === 'hr'
                                          ? `Iz smjera ${transferAfter.approachOriginName} · ETA ${formatMinutesHHMM(transferAfter.livePickupArrMin)}`
                                          : `From ${transferAfter.approachOriginName} · ETA ${formatMinutesHHMM(transferAfter.livePickupArrMin)}`}
                                  </span>
                                  {transferAfter.approachStopsRemaining > 0 && (
                                    <span className="mono font-medium text-[var(--fg)]">
                                      {lang === 'hr'
                                        ? `još ${transferAfter.approachStopsRemaining} ${transferAfter.approachStopsRemaining === 1 ? 'stanica' : transferAfter.approachStopsRemaining < 5 ? 'stanice' : 'stanica'}`
                                        : `${transferAfter.approachStopsRemaining} stops away`}
                                    </span>
                                  )}
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })()}

                      {/* 1-click next alternatives recovery link whenever transfer is tight, risky, holding, or departed */}
                      {(transferAfter.liveRisk !== 'safe' ||
                        isPossiblyHolding ||
                        isDepartedConfirmed ||
                        isDepartedEstimated) && (
                        <div className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs bg-[var(--surface)]">
                          <span className="text-[var(--fg-muted)]">
                            {lang === 'hr'
                              ? 'Trebaš drugu vezu ako ne stigneš?'
                              : 'Need a backup connection?'}
                          </span>
                          <Link
                            to={`/relacija?from=${encodeURIComponent(transferAfter.stationId)}&to=${encodeURIComponent(destStop.id)}&date=${encodeURIComponent(dateStr)}`}
                            className="inline-flex items-center gap-1 font-semibold text-[var(--accent-text)] hover:underline"
                          >
                            <span>
                              {lang === 'hr'
                                ? `Sljedeće veze ${transferAfter.stationName} → ${destStop.name}`
                                : `Next connections ${transferAfter.stationName} → ${destStop.name}`}
                            </span>
                            <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
                          </Link>
                        </div>
                      )}

                      {/* Optional collapsed drawer for incoming connecting train's pre-boarding stops */}
                      {approachStops.length > 1 && (
                        <details className="text-xs text-[var(--fg-muted)] px-3.5 py-2">
                          <summary className="cursor-pointer list-none flex items-center justify-between gap-2 text-[var(--fg-muted)] hover:text-[var(--fg)] font-medium">
                            <span>
                              {lang === 'hr'
                                ? `Dolazak vlaka ${transferAfter.outgoingTrainNumber} prije ukrcaja (${transferAfter.approachOriginName} → ${transferAfter.stationName}, ${approachStops.length - 1})`
                                : `Incoming ${transferAfter.outgoingTrainNumber} before boarding (${transferAfter.approachOriginName} → ${transferAfter.stationName}, ${approachStops.length - 1})`}
                            </span>
                            <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
                          </summary>

                          <div className="mt-2 pt-2 border-t border-[var(--border)] flex flex-col gap-1 pl-1">
                            {approachStops.map((st, idx) => {
                              const isTransferStop = idx === approachStops.length - 1;
                              const isPassedSt = st.status === 'passed';
                              const isCurrentSt = st.status === 'current';
                              const estMin = isTransferStop
                                ? st.estimatedArrMin
                                : st.estimatedDepMin;
                              const schedMin = isTransferStop
                                ? st.scheduledArrMin
                                : st.scheduledDepMin;
                              const dMin = Math.round(estMin - schedMin);
                              const confirmedHere = Boolean(
                                st.confirmed && (isPassedSt || isCurrentSt),
                              );

                              return (
                                <div
                                  key={`app-${st.stopId}-${idx}`}
                                  className={`flex items-center justify-between gap-2 py-0.5 ${
                                    isTransferStop
                                      ? 'font-semibold text-[var(--fg)]'
                                      : isPassedSt
                                        ? 'text-[var(--fg-subtle)]'
                                        : 'text-[var(--fg-muted)]'
                                  }`}
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="mono w-11 text-right shrink-0">
                                      {formatMinutesHHMM(estMin)}
                                    </span>
                                    <span
                                      className="w-2 h-2 rounded-full shrink-0"
                                      style={{
                                        backgroundColor: isTransferStop
                                          ? '#14B8A6'
                                          : confirmedHere
                                            ? getPunctualityHex(
                                                classifyPunctuality(st.delayMin, true, false),
                                                theme === 'dark',
                                                cvdMode,
                                              )
                                            : isPassedSt
                                              ? '#64748B'
                                              : 'var(--border-strong)',
                                      }}
                                    />
                                    <span className="truncate">{st.stopName}</span>
                                  </div>
                                  <span className="mono text-[11px] shrink-0">
                                    {confirmedHere ? (
                                      <span
                                        style={{
                                          color: getPunctualityHex(
                                            classifyPunctuality(st.delayMin, true, false),
                                            theme === 'dark',
                                            cvdMode,
                                          ),
                                        }}
                                      >
                                        ✓ {formatSignedDelay(st.delayMin, lang)}
                                      </span>
                                    ) : dMin !== 0 && isTransferStop ? (
                                      <span>
                                        {dMin > 0 ? `+${dMin}m` : `${dMin}m`}
                                      </span>
                                    ) : null}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </details>
                      )}
                    </section>
                  );
                })()}
              </div>
            );
          })}
        </div>
      </div>
    </main>
  );
}
