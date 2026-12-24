import { isAlertReplacementBusForTrain } from '../alerts/alertMatcher';
import {
  addDaysToDateStr,
  classifyTrainCategory,
  isTripActiveOnDate,
  parseDateStr,
} from './calendar';
import { getSegmentCoords, type RailSegmentsMap } from './geometry';
import { buildJourneyUrl, type JourneyLegSpec } from './journeyTracking';
import { computeSliceDistanceKm, evaluateTransferRisk, matchAlertsForTrip } from './raptor';
import type {
  ScheduleBundle,
  ServiceAlert,
  TrainCategory,
  TransferRiskLevel,
} from './types';

export interface CandidateStopAhead {
  pos: number;
  stopIdx: number;
  stopId: string;
  stopName: string;
  lat: number;
  lon: number;
  arrMin: number;
  depMin: number;
  isHub: boolean;
}

export interface CandidateDeparture {
  tripIndex: number;
  trainNumber: string;
  category: TrainCategory;
  boardPos: number;
  depMin: number;
  finalStopIdx: number;
  finalStopId: string;
  finalStopName: string;
  finalArrMin: number;
  stopsAhead: CandidateStopAhead[];
  hasReplacementBus: boolean;
  lowFloor: boolean;
  bikesAllowed: boolean;
}

export interface CustomPlannedLeg {
  tripIndex: number;
  trainNumber: string;
  category: TrainCategory;
  fromStopIdx: number;
  fromStopId: string;
  fromStopName: string;
  toStopIdx: number;
  toStopId: string;
  toStopName: string;
  boardPos: number;
  alightPos: number;
  depMin: number;
  arrMin: number;
  durationMin: number;
  distanceKm: number;
  stopCount: number;
  hasReplacementBus: boolean;
  lowFloor: boolean;
  bikesAllowed: boolean;
  finalStopName: string;
}

export interface CustomPlanTransfer {
  stationIdx: number;
  stationId: string;
  stationName: string;
  lat: number;
  lon: number;
  waitMin: number;
  risk: TransferRiskLevel;
  affectedByBus: boolean;
}

export interface CustomPlanSummary {
  totalDurationMin: number;
  totalDistanceKm: number;
  transfers: CustomPlanTransfer[];
  journeyUrl: string;
}

const hubStopsCache = new WeakMap<ScheduleBundle, Set<number>>();

/**
 * Identifies rail junction/hub stops (degree >= 3 distinct neighboring stations OR >= 24 daily trips)
 * so the interactive map planner can surface natural transfer hubs prominently while still
 * allowing passengers to hop off at any intermediate halt.
 */
export function getHubStopIndices(bundle: ScheduleBundle): Set<number> {
  const hit = hubStopsCache.get(bundle);
  if (hit) return hit;

  const neighbors = new Map<number, Set<number>>();
  const visitCount = new Map<number, number>();

  for (let i = 0; i < bundle.trips.length; i++) {
    const s = bundle.trips[i].s;
    for (let p = 0; p < s.length; p++) {
      const idx = s[p];
      visitCount.set(idx, (visitCount.get(idx) ?? 0) + 1);
      let nb = neighbors.get(idx);
      if (!nb) {
        nb = new Set<number>();
        neighbors.set(idx, nb);
      }
      if (p > 0) nb.add(s[p - 1]);
      if (p < s.length - 1) nb.add(s[p + 1]);
    }
  }

  const hubs = new Set<number>();
  for (let i = 0; i < bundle.stops.length; i++) {
    const deg = neighbors.get(i)?.size ?? 0;
    const cnt = visitCount.get(i) ?? 0;
    if (deg >= 3 || cnt >= 28) {
      hubs.add(i);
    }
  }

  hubStopsCache.set(bundle, hubs);
  return hubs;
}

/**
 * Returns major hub stops for initial map-click picking before the user has selected an origin.
 */
export function getInitialHubStops(bundle: ScheduleBundle): number[] {
  const hubs = getHubStopIndices(bundle);
  const visitCount = new Map<number, number>();
  for (let i = 0; i < bundle.trips.length; i++) {
    const s = bundle.trips[i].s;
    for (let p = 0; p < s.length; p++) {
      visitCount.set(s[p], (visitCount.get(s[p]) ?? 0) + 1);
    }
  }
  return [...hubs]
    .sort((a, b) => (visitCount.get(b) ?? 0) - (visitCount.get(a) ?? 0))
    .slice(0, 48);
}

/**
 * Finds all active direct departures from `fromStopIdx` on `dateStr` departing at or after `minDepMin`.
 * Deduplicates overlapping GTFS variants for the same train number (keeping the longest active trip).
 */
export function findCandidateDepartures(
  bundle: ScheduleBundle,
  fromStopIdx: number,
  dateStr: string,
  minDepMin: number,
  alerts: ServiceAlert[] = [],
): CandidateDeparture[] {
  if (fromStopIdx < 0 || fromStopIdx >= bundle.stops.length) return [];
  const dayOffset = minDepMin >= 1440 ? Math.floor(minDepMin / 1440) : 0;
  const shiftMin = dayOffset * 1440;
  const effectiveDateStr = addDaysToDateStr(dateStr, dayOffset);
  const effectiveMinDep = minDepMin - shiftMin;
  const { dateNum, weekdayBit } = parseDateStr(effectiveDateStr);
  const hubs = getHubStopIndices(bundle);

  const bestByKey = new Map<
    string,
    { scoreStops: number; scoreKm: number; candidate: CandidateDeparture }
  >();

  for (let tripIndex = 0; tripIndex < bundle.trips.length; tripIndex++) {
    const trip = bundle.trips[tripIndex];
    if (!isTripActiveOnDate(trip, dateNum, weekdayBit)) continue;

    const boardPos = trip.s.indexOf(fromStopIdx);
    if (boardPos < 0 || boardPos >= trip.s.length - 1) continue;

    const depMin = trip.d[boardPos];
    if (depMin < effectiveMinDep) continue;

    const finalPos = trip.s.length - 1;
    const finalStopIdx = trip.s[finalPos];
    const finalStop = bundle.stops[finalStopIdx];
    if (!finalStop) continue;

    const dedupeKey = `${trip.n}|${depMin}`;
    const prev = bestByKey.get(dedupeKey);
    if (
      prev &&
      (prev.scoreStops > trip.s.length ||
        (prev.scoreStops === trip.s.length && prev.scoreKm >= trip.km))
    ) {
      continue;
    }

    const stopsAhead: CandidateStopAhead[] = [];
    for (let pos = boardPos + 1; pos < trip.s.length; pos++) {
      const sIdx = trip.s[pos];
      const st = bundle.stops[sIdx];
      if (!st) continue;
      stopsAhead.push({
        pos,
        stopIdx: sIdx,
        stopId: st.id,
        stopName: st.name,
        lat: st.lat,
        lon: st.lon,
        arrMin: trip.a[pos] + shiftMin,
        depMin: trip.d[pos] + shiftMin,
        isHub: hubs.has(sIdx) || pos === finalPos,
      });
    }
    if (stopsAhead.length === 0) continue;

    const slice = trip.s.slice(boardPos);
    const matchedAlerts =
      alerts.length > 0
        ? matchAlertsForTrip(
            bundle,
            trip,
            slice,
            alerts,
            effectiveDateStr,
            depMin,
            trip.a[finalPos],
          )
        : [];

    const candidate: CandidateDeparture = {
      tripIndex,
      trainNumber: trip.n,
      category: classifyTrainCategory(trip.n),
      boardPos,
      depMin: depMin + shiftMin,
      finalStopIdx,
      finalStopId: finalStop.id,
      finalStopName: finalStop.name,
      finalArrMin: trip.a[finalPos] + shiftMin,
      stopsAhead,
      hasReplacementBus: matchedAlerts.some((a) => isAlertReplacementBusForTrain(a, trip.n)),
      lowFloor: trip.w === 1,
      bikesAllowed: trip.b === 1,
    };

    bestByKey.set(dedupeKey, {
      scoreStops: trip.s.length,
      scoreKm: trip.km,
      candidate,
    });
  }

  return [...bestByKey.values()]
    .map((x) => x.candidate)
    .sort((a, b) => a.depMin - b.depMin || a.trainNumber.localeCompare(b.trainNumber));
}

/**
 * Builds deduplicated OSM rail polylines representing every rail corridor directly reachable
 * from the current station via `candidates` (renders cleanly on the map without overlapping dupes).
 */
export function buildReachableCorridorLines(
  bundle: ScheduleBundle,
  railSegments: RailSegmentsMap | null | undefined,
  candidates: CandidateDeparture[],
): [number, number][][] {
  if (candidates.length === 0) return [];
  const seenEdges = new Set<string>();
  const lines: [number, number][][] = [];

  for (const cand of candidates) {
    const trip = bundle.trips[cand.tripIndex];
    if (!trip) continue;
    for (let pos = cand.boardPos; pos < trip.s.length - 1; pos++) {
      const a = trip.s[pos];
      const b = trip.s[pos + 1];
      const edgeKey = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (seenEdges.has(edgeKey)) continue;
      seenEdges.add(edgeKey);
      const seg = getSegmentCoords(bundle, railSegments, a, b);
      if (seg.length >= 2) lines.push(seg);
    }
  }

  return lines;
}

/**
 * Builds a committed `CustomPlannedLeg` when the user chooses an alighting/transfer stop
 * (`alightPos`) on a candidate departure.
 */
export function buildCustomLeg(
  bundle: ScheduleBundle,
  candidate: CandidateDeparture,
  alightPos: number,
  dateStr: string,
  alerts: ServiceAlert[] = [],
): CustomPlannedLeg | null {
  const trip = bundle.trips[candidate.tripIndex];
  if (!trip || alightPos <= candidate.boardPos || alightPos >= trip.s.length) return null;

  const fromStopIdx = trip.s[candidate.boardPos];
  const toStopIdx = trip.s[alightPos];
  const fromStop = bundle.stops[fromStopIdx];
  const toStop = bundle.stops[toStopIdx];
  if (!fromStop || !toStop) return null;

  const shiftMin = candidate.depMin - trip.d[candidate.boardPos];
  const dayOffset = shiftMin >= 1440 ? Math.floor(shiftMin / 1440) : 0;
  const effectiveDateStr = addDaysToDateStr(dateStr, dayOffset);
  const depMin = trip.d[candidate.boardPos] + shiftMin;
  const arrMin = trip.a[alightPos] + shiftMin;
  const slice = trip.s.slice(candidate.boardPos, alightPos + 1);
  const matchedAlerts =
    alerts.length > 0
      ? matchAlertsForTrip(
          bundle,
          trip,
          slice,
          alerts,
          effectiveDateStr,
          trip.d[candidate.boardPos],
          trip.a[alightPos],
        )
      : [];

  return {
    tripIndex: candidate.tripIndex,
    trainNumber: candidate.trainNumber,
    category: candidate.category,
    fromStopIdx,
    fromStopId: fromStop.id,
    fromStopName: fromStop.name,
    toStopIdx,
    toStopId: toStop.id,
    toStopName: toStop.name,
    boardPos: candidate.boardPos,
    alightPos,
    depMin,
    arrMin,
    durationMin: Math.max(1, arrMin - depMin),
    distanceKm: computeSliceDistanceKm(bundle, slice),
    stopCount: slice.length - 1,
    hasReplacementBus: matchedAlerts.some((a) => isAlertReplacementBusForTrain(a, trip.n)),
    lowFloor: candidate.lowFloor,
    bikesAllowed: candidate.bikesAllowed,
    finalStopName: candidate.finalStopName,
  };
}

export interface DirectionChip {
  stopIdx: number;
  stopId: string;
  stopName: string;
  trainCount: number;
}

/**
 * Extracts the top outgoing rail directions (final destinations) from `candidates`
 * so passengers at busy hubs can narrow 50+ departures to one corridor in a single tap.
 */
export function getTopDirectionChips(
  candidates: CandidateDeparture[],
  maxChips = 6,
): DirectionChip[] {
  if (candidates.length === 0) return [];
  const counts = new Map<number, DirectionChip>();
  for (const c of candidates) {
    const existing = counts.get(c.finalStopIdx);
    if (existing) {
      existing.trainCount += 1;
    } else {
      counts.set(c.finalStopIdx, {
        stopIdx: c.finalStopIdx,
        stopId: c.finalStopId,
        stopName: c.finalStopName,
        trainCount: 1,
      });
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.trainCount - a.trainCount || a.stopName.localeCompare(b.stopName))
    .slice(0, maxChips);
}

/**
 * Aggregates total duration, distance, per-transfer wait/risk, and the shareable `/putovanje` URL
 * for an arbitrary N-leg custom journey built on the map.
 */
export function computeCustomPlanSummary(
  bundle: ScheduleBundle,
  legs: CustomPlannedLeg[],
  dateStr: string,
): CustomPlanSummary | null {
  if (legs.length === 0) return null;

  const first = legs[0];
  const last = legs[legs.length - 1];
  const totalDurationMin = Math.max(1, last.arrMin - first.depMin);
  const totalDistanceKm =
    Math.round(legs.reduce((sum, l) => sum + l.distanceKm, 0) * 10) / 10;

  const transfers: CustomPlanTransfer[] = [];
  for (let i = 0; i < legs.length - 1; i++) {
    const prev = legs[i];
    const next = legs[i + 1];
    const st = bundle.stops[prev.toStopIdx];
    const waitMin = Math.round(next.depMin - prev.arrMin);
    const affectedByBus = prev.hasReplacementBus || next.hasReplacementBus;
    transfers.push({
      stationIdx: prev.toStopIdx,
      stationId: prev.toStopId,
      stationName: prev.toStopName,
      lat: st?.lat ?? 0,
      lon: st?.lon ?? 0,
      waitMin,
      risk: evaluateTransferRisk(waitMin, 0, affectedByBus),
      affectedByBus,
    });
  }

  const specs: JourneyLegSpec[] = legs.map((l) => ({
    trainNumber: l.trainNumber,
    fromStopId: l.fromStopId,
    toStopId: l.toStopId,
  }));

  return {
    totalDurationMin,
    totalDistanceKm,
    transfers,
    journeyUrl: buildJourneyUrl(dateStr, specs),
  };
}
