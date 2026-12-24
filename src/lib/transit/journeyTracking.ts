import { isAlertReplacementBusForTrain } from '../alerts/alertMatcher';
import { isTripActiveOnDate, parseDateStr } from './calendar';
import { buildTrainTrackCoords, slicePolylineFromPoint, type RailSegmentsMap } from './geometry';
import { findTripForTrainOnDate, type TrainSnapshot } from './position';
import { computeSliceDistanceKm, evaluateTransferRisk } from './raptor';
import type { CompactTrip, JourneyOption, ScheduleBundle, TransferRiskLevel } from './types';

export interface JourneyLegSpec {
  trainNumber: string;
  fromStopId: string;
  toStopId: string;
}

export interface ResolvedJourneyLeg {
  spec: JourneyLegSpec;
  tripIndex: number;
  trip: CompactTrip;
  activeToday: boolean;
  boardPos: number;
  alightPos: number;
  fromStopIdx: number;
  toStopIdx: number;
  stopSliceIndices: number[];
  distanceKm: number;
}

export type LiveTransferPhase =
  | 'scheduled'
  | 'en_route_to_transfer'
  | 'waiting_at_transfer'
  | 'departed_transfer'
  | 'missed';

export type OutgoingDepartureStatus =
  | 'scheduled'
  | 'approaching'
  | 'at_station'
  | 'possibly_holding'
  | 'departed_confirmed'
  | 'departed_estimated';

export interface LiveTransferMetrics {
  stationId: string;
  stationName: string;
  lat: number;
  lon: number;
  scheduledArrMin: number;
  liveArrMin: number;
  incomingDelayMin: number;
  incomingConfirmed: boolean;
  scheduledPickupArrMin: number;
  livePickupArrMin: number;
  scheduledDepMin: number;
  liveDepMin: number;
  outgoingDelayMin: number;
  outgoingConfirmed: boolean;
  /** True ONLY when official HŽPP live data confirmed the connecting train past this transfer station (or finished) */
  outgoingDepartedConfirmed: boolean;
  /** Name of the first/latest confirmed stop AFTER the transfer station when departed is officially confirmed */
  outgoingDepartedConfirmedStopName: string | null;
  /** Factual departure state separating confirmed departure ("Prošao") from a possible connection hold ("Čeka vezu?") */
  outgoingDepartureStatus: OutgoingDepartureStatus;
  /** True when two distinct rail branches merge into this junction with a timed layover (e.g. Koprivnica + Bjelovar at Kloštar) */
  isJunctionFeederConnection: boolean;
  scheduledWaitMin: number;
  liveWaitMin: number;
  liveRisk: TransferRiskLevel;
  affectedByBus: boolean;
  hasIncomingApproach: boolean;
  approachOriginName: string;
  approachTotalStops: number;
  approachStopsRemaining: number;
  approachProgressRatio: number;
  isApproachingTransfer: boolean;
  minutesUntilPickupArrival: number;
  minutesUntilPickupDeparture: number;
  minutesUntilTransferArrival: number;
  transferPhase: LiveTransferPhase;
  outgoingTrainNumber: string;
  outgoingCategory: string;
  outgoingConfirmedStopName: string | null;
  outgoingConfirmedDelayMin: number | null;
  outgoingCurrentPositionLabel: string;
}

/**
 * Encodes a multi-leg (or direct) journey into a compact, human-readable shareable URL
 * that survives nightly GTFS trip-index changes by referencing train numbers + stop IDs.
 */
export function buildJourneyUrl(dateStr: string, legs: JourneyLegSpec[]): string {
  const encodedLegs = legs
    .map((l) => `${l.trainNumber.trim()}:${l.fromStopId.trim()}:${l.toStopId.trim()}`)
    .join(',');
  const params = new URLSearchParams({ date: dateStr, legs: encodedLegs });
  return `/putovanje?${params.toString()}`;
}

export function buildJourneyUrlFromOption(
  bundle: ScheduleBundle,
  journey: JourneyOption,
  dateStr: string,
): string {
  const specs: JourneyLegSpec[] = journey.legs.map((leg) => ({
    trainNumber: leg.trainNumber,
    fromStopId: bundle.stops[leg.fromStopIdx]?.id ?? '',
    toStopId: bundle.stops[leg.toStopIdx]?.id ?? '',
  }));
  return buildJourneyUrl(dateStr, specs);
}

export function parseJourneyLegsParam(raw: string | null): JourneyLegSpec[] {
  if (!raw) return [];
  const specs: JourneyLegSpec[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const pieces = trimmed.split(':');
    if (pieces.length < 3) continue;
    const [trainNumber, fromStopId, toStopId] = pieces.map((p) => p.trim());
    if (!trainNumber || !fromStopId || !toStopId || fromStopId === toStopId) continue;
    specs.push({ trainNumber, fromStopId, toStopId });
  }
  return specs;
}

/**
 * Resolves a single `JourneyLegSpec` against the active schedule bundle on `dateStr`.
 * Prefers an active trip matching both `fromStopId` and `toStopId` in forward order.
 */
export function resolveJourneyLegSpec(
  bundle: ScheduleBundle,
  spec: JourneyLegSpec,
  dateStr: string,
): ResolvedJourneyLeg | null {
  const clean = spec.trainNumber.trim();
  const { dateNum, weekdayBit } = parseDateStr(dateStr);

  const findSlice = (trip: CompactTrip): { boardPos: number; alightPos: number } | null => {
    const boardPos = trip.s.findIndex((sIdx) => bundle.stops[sIdx]?.id === spec.fromStopId);
    if (boardPos < 0) return null;
    for (let i = boardPos + 1; i < trip.s.length; i++) {
      if (bundle.stops[trip.s[i]]?.id === spec.toStopId) {
        return { boardPos, alightPos: i };
      }
    }
    return null;
  };

  let bestActive: { tripIndex: number; trip: CompactTrip; boardPos: number; alightPos: number } | null = null;
  let bestFallback: { tripIndex: number; trip: CompactTrip; boardPos: number; alightPos: number } | null = null;

  for (let i = 0; i < bundle.trips.length; i++) {
    const trip = bundle.trips[i];
    if (trip.n !== clean) continue;
    const slice = findSlice(trip);
    if (!slice) continue;

    if (!bestFallback || trip.s.length > bestFallback.trip.s.length) {
      bestFallback = { tripIndex: i, trip, ...slice };
    }
    if (isTripActiveOnDate(trip, dateNum, weekdayBit)) {
      if (!bestActive || trip.s.length > bestActive.trip.s.length) {
        bestActive = { tripIndex: i, trip, ...slice };
      }
    }
  }

  const chosen = bestActive ?? bestFallback;
  if (!chosen) {
    // Graceful fallback: try generic train lookup if stop IDs slightly drifted across GTFS updates
    const generic = findTripForTrainOnDate(bundle, clean, dateStr);
    if (!generic) return null;
    const slice = findSlice(generic.trip);
    if (!slice) return null;
    const stopSliceIndices = generic.trip.s.slice(slice.boardPos, slice.alightPos + 1);
    return {
      spec,
      tripIndex: generic.tripIndex,
      trip: generic.trip,
      activeToday: generic.activeToday,
      boardPos: slice.boardPos,
      alightPos: slice.alightPos,
      fromStopIdx: stopSliceIndices[0],
      toStopIdx: stopSliceIndices[stopSliceIndices.length - 1],
      stopSliceIndices,
      distanceKm: computeSliceDistanceKm(bundle, stopSliceIndices),
    };
  }

  const stopSliceIndices = chosen.trip.s.slice(chosen.boardPos, chosen.alightPos + 1);
  return {
    spec,
    tripIndex: chosen.tripIndex,
    trip: chosen.trip,
    activeToday: Boolean(bestActive),
    boardPos: chosen.boardPos,
    alightPos: chosen.alightPos,
    fromStopIdx: stopSliceIndices[0],
    toStopIdx: stopSliceIndices[stopSliceIndices.length - 1],
    stopSliceIndices,
    distanceKm: computeSliceDistanceKm(bundle, stopSliceIndices),
  };
}

/**
 * Computes real-time transfer health, wait window, and connecting-train pickup countdown
 * by combining live telemetry of BOTH the incoming leg and the outgoing connecting leg.
 */
export function computeLiveTransferMetrics(
  incomingSnap: TrainSnapshot,
  incomingAlightPos: number,
  outgoingSnap: TrainSnapshot,
  outgoingBoardPos: number,
  nowMin: number,
  isToday: boolean,
): LiveTransferMetrics {
  const arrEntry =
    incomingSnap.timeline[incomingAlightPos] ??
    incomingSnap.timeline[incomingSnap.timeline.length - 1];
  const depEntry = outgoingSnap.timeline[outgoingBoardPos] ?? outgoingSnap.timeline[0];

  const scheduledArrMin = arrEntry.scheduledArrMin;
  const liveArrMin = arrEntry.estimatedArrMin;
  const incomingDelayMin = Math.round(liveArrMin - scheduledArrMin);

  const scheduledPickupArrMin = depEntry.scheduledArrMin;
  const livePickupArrMin = depEntry.estimatedArrMin;
  const scheduledDepMin = depEntry.scheduledDepMin;
  const liveDepMin = depEntry.estimatedDepMin;
  const outgoingDelayMin = Math.round(liveDepMin - scheduledDepMin);

  const scheduledWaitMin = Math.max(0, Math.round(scheduledDepMin - scheduledArrMin));
  const liveWaitMin = Math.round(liveDepMin - liveArrMin);

  const transferStopId = depEntry.stopId;
  const snapHasBusAtTransfer = (snap: TrainSnapshot): boolean =>
    snap.alerts.some((a) => {
      if (!isAlertReplacementBusForTrain(a, snap.trainNumber)) return false;
      if (a.corridorStopIds && a.corridorStopIds.length >= 2) {
        return a.corridorStopIds.includes(transferStopId);
      }
      return true;
    });
  const affectedByBus = snapHasBusAtTransfer(incomingSnap) || snapHasBusAtTransfer(outgoingSnap);
  // Pass net delay impact (scheduledWait - liveWait) so if Leg 2 is also delayed, the passenger
  // keeps their real transfer buffer instead of a false "missed" alarm.
  const netDelayImpactMin = scheduledWaitMin - liveWaitMin;
  const liveRisk = evaluateTransferRisk(scheduledWaitMin, netDelayImpactMin, affectedByBus);

  const hasIncomingApproach = outgoingBoardPos > 0;
  const approachTotalStops = outgoingBoardPos;

  let approachStopsRemaining = approachTotalStops;
  let approachProgressRatio = 0;

  if (!hasIncomingApproach) {
    approachStopsRemaining = 0;
    approachProgressRatio = 1;
  } else if (outgoingSnap.runState === 'finished' || (isToday && nowMin >= livePickupArrMin)) {
    approachStopsRemaining = 0;
    approachProgressRatio = 1;
  } else if (outgoingSnap.runState === 'running') {
    let lastPassedIdx = -1;
    for (let i = 0; i < outgoingBoardPos; i++) {
      const st = outgoingSnap.timeline[i];
      if (st && (st.status === 'passed' || st.status === 'current')) {
        lastPassedIdx = i;
      }
    }
    approachStopsRemaining = Math.max(1, outgoingBoardPos - Math.max(0, lastPassedIdx));
    const originDep = outgoingSnap.timeline[0]?.estimatedDepMin ?? outgoingSnap.depMin;
    const span = Math.max(1, livePickupArrMin - originDep);
    approachProgressRatio = Math.max(0.04, Math.min(0.98, (nowMin - originDep) / span));
  }

  const isApproachingTransfer = Boolean(
    isToday &&
      hasIncomingApproach &&
      outgoingSnap.runState === 'running' &&
      nowMin < livePickupArrMin,
  );

  const minutesUntilPickupArrival =
    isToday && nowMin < livePickupArrMin ? Math.max(0, Math.ceil(livePickupArrMin - nowMin)) : 0;
  const minutesUntilPickupDeparture =
    isToday && nowMin < liveDepMin ? Math.max(0, Math.ceil(liveDepMin - nowMin)) : 0;
  const minutesUntilTransferArrival =
    isToday && nowMin < liveArrMin ? Math.max(0, Math.ceil(liveArrMin - nowMin)) : 0;

  let outgoingDepartedConfirmedStopName: string | null = null;
  if (isToday && outgoingSnap.isLiveConfirmed) {
    for (let i = outgoingSnap.timeline.length - 1; i > outgoingBoardPos; i--) {
      if (outgoingSnap.timeline[i]?.confirmed) {
        outgoingDepartedConfirmedStopName = outgoingSnap.timeline[i].stopName;
        break;
      }
    }
  }
  const outgoingDepartedConfirmed = Boolean(
    isToday && outgoingSnap.isLiveConfirmed && outgoingDepartedConfirmedStopName !== null,
  );

  // Detect timed junction feeder connections where two distinct rail branches merge at this transfer station
  // (e.g. Koprivnica->Kloštar 2350 merging into Zagreb/Bjelovar->Osijek 985 with a 6-min scheduled layover).
  const incomingBeforeIds = new Set(
    incomingSnap.timeline
      .slice(Math.max(0, incomingAlightPos - 12), incomingAlightPos)
      .map((s) => s.stopId),
  );
  const outgoingAroundIds = [
    ...outgoingSnap.timeline.slice(Math.max(0, outgoingBoardPos - 12), outgoingBoardPos),
    ...outgoingSnap.timeline.slice(outgoingBoardPos + 1, outgoingBoardPos + 13),
  ].map((s) => s.stopId);
  const distinctMergingBranch =
    incomingBeforeIds.size > 0 &&
    outgoingBoardPos > 0 &&
    !outgoingAroundIds.some((id) => incomingBeforeIds.has(id));
  const outgoingScheduledDwell = Math.max(0, scheduledDepMin - scheduledPickupArrMin);
  const isJunctionFeederConnection = Boolean(
    distinctMergingBranch && outgoingScheduledDwell >= 4 && scheduledWaitMin <= 15,
  );

  let outgoingDepartureStatus: OutgoingDepartureStatus = 'scheduled';
  if (!isToday) {
    outgoingDepartureStatus =
      nowMin >= 1440 || outgoingSnap.runState === 'finished'
        ? 'departed_estimated'
        : 'scheduled';
  } else if (outgoingDepartedConfirmed) {
    outgoingDepartureStatus = 'departed_confirmed';
  } else if (outgoingSnap.runState === 'upcoming' || (!hasIncomingApproach && nowMin < livePickupArrMin)) {
    outgoingDepartureStatus = 'scheduled';
  } else if (nowMin < livePickupArrMin) {
    outgoingDepartureStatus = 'approaching';
  } else if (nowMin < liveDepMin) {
    outgoingDepartureStatus = 'at_station';
  } else {
    // Scheduled/estimated departure minute passed, but HŽPP has NOT confirmed the train at any downstream station yet.
    // Junction branch connections (especially with replacement buses) commonly hold longer (~20-25 min).
    const maxHoldOverlap = isJunctionFeederConnection || affectedByBus ? -25 : -15;
    const maxHoldPastDep = isJunctionFeederConnection || affectedByBus ? 22 : 12;
    const withinHoldWindow =
      liveWaitMin >= maxHoldOverlap &&
      liveWaitMin < 2 &&
      nowMin <= Math.max(liveArrMin + 5, liveDepMin + maxHoldPastDep);
    outgoingDepartureStatus = withinHoldWindow ? 'possibly_holding' : 'departed_estimated';
  }

  let transferPhase: LiveTransferPhase = 'scheduled';
  if (isToday) {
    if (
      liveRisk === 'missed' &&
      (outgoingDepartureStatus === 'departed_confirmed' ||
        outgoingDepartureStatus === 'departed_estimated')
    ) {
      transferPhase = 'missed';
    } else if (
      outgoingDepartureStatus === 'departed_confirmed' ||
      outgoingDepartureStatus === 'departed_estimated'
    ) {
      transferPhase = 'departed_transfer';
    } else if (incomingSnap.runState === 'upcoming' && outgoingDepartureStatus === 'scheduled') {
      transferPhase = 'scheduled';
    } else if (nowMin < liveArrMin) {
      transferPhase = 'en_route_to_transfer';
    } else {
      transferPhase = 'waiting_at_transfer';
    }
  }

  return {
    stationId: depEntry.stopId,
    stationName: depEntry.stopName,
    lat: depEntry.lat,
    lon: depEntry.lon,
    scheduledArrMin,
    liveArrMin,
    incomingDelayMin,
    incomingConfirmed: incomingSnap.isLiveConfirmed,
    scheduledPickupArrMin,
    livePickupArrMin,
    scheduledDepMin,
    liveDepMin,
    outgoingDelayMin,
    outgoingConfirmed: outgoingSnap.isLiveConfirmed,
    outgoingDepartedConfirmed,
    outgoingDepartedConfirmedStopName,
    outgoingDepartureStatus,
    isJunctionFeederConnection,
    scheduledWaitMin,
    liveWaitMin,
    liveRisk,
    affectedByBus,
    hasIncomingApproach,
    approachOriginName: outgoingSnap.originName,
    approachTotalStops,
    approachStopsRemaining,
    approachProgressRatio,
    isApproachingTransfer,
    minutesUntilPickupArrival,
    minutesUntilPickupDeparture,
    minutesUntilTransferArrival,
    transferPhase,
    outgoingTrainNumber: outgoingSnap.trainNumber,
    outgoingCategory: outgoingSnap.category,
    outgoingConfirmedStopName: outgoingSnap.confirmedLastStopName,
    outgoingConfirmedDelayMin: outgoingSnap.confirmedLastStopDelayMin ?? outgoingSnap.delayMinutes,
    outgoingCurrentPositionLabel: outgoingSnap.currentPositionLabel,
  };
}

/**
 * Builds the shrinking ("eaten") incoming approach polyline from an approaching connecting
 * train's live `(lat, lon)` up to the passenger's boarding/transfer station.
 */
export function buildShrinkingApproachLine(
  bundle: ScheduleBundle,
  railSegments: RailSegmentsMap | null | undefined,
  tripStops: number[],
  boardPos: number,
  trainLat: number,
  trainLon: number,
): [number, number][] {
  if (boardPos <= 0 || boardPos >= tripStops.length) return [];
  const fullApproachSlice = tripStops.slice(0, boardPos + 1);
  const fullApproachCoords = buildTrainTrackCoords(bundle, railSegments, fullApproachSlice);
  if (fullApproachCoords.length < 2) return [];
  return slicePolylineFromPoint(fullApproachCoords, trainLat, trainLon);
}
