import {
  getAlertDelayMinutesForTrain,
  isAlertReplacementBusForTrain,
} from '../alerts/alertMatcher';
import { matchHzppStationToStop } from '../realtime/hzppLive';
import {
  computeLearnedConfidence,
  computeLearnedEdgeAdjustments,
} from '../realtime/learning';
import {
  addDaysToDateStr,
  classifyTrainCategory,
  describeTrainAmenities,
  getNextActiveDates,
  isTripActiveOnDate,
  parseDateStr,
  type TrainAmenitiesSummary,
} from './calendar';
import {
  buildTrainTrackCoords,
  getSegmentCoords,
  interpolateAlongPolyline,
  snapGpsToTrack,
  type RailSegmentsMap,
} from './geometry';
import { computeSliceDistanceKm, haversineKm, matchAlertsForTrip } from './raptor';
import type {
  BusBoardingPoint,
  CompactTrip,
  DataProvenance,
  LearnedProfilesBundle,
  LiveStopTimeUpdate,
  LiveTrainTelemetry,
  PassengerGpsTelemetry,
  ScheduleBundle,
  ServiceAlert,
  StopRecord,
  TrainCategory,
  TrainComposition,
  TrainRunState,
} from './types';

export interface StopTimelineEntry {
  stopIdx: number;
  stopId: string;
  stopName: string;
  lat: number;
  lon: number;
  scheduledArrMin: number;
  scheduledDepMin: number;
  estimatedArrMin: number;
  estimatedDepMin: number;
  /** Signed cumulative delay at this stop in minutes (+ late, 0 on time, - early), strictly from today's official/live data */
  delayMin: number;
  /** Optional historical learned offset in minutes (NEVER overwrites official/live timetable!) */
  typicalDeltaMin?: number;
  /** Optional historical typical arrival/departure time in minutes (dual informational label only) */
  typicalTimeMin?: number | null;
  /** True ONLY when backed by an official live feed arrival/departure report */
  confirmed: boolean;
  status: 'passed' | 'current' | 'upcoming';
  /** Official scheduled segment average speed (km/h) from timetable */
  segmentSpeedKmh: number | null;
  /** Multi-day learned real-world average speed on this segment (km/h), only when meaningfully different */
  learnedSegmentSpeedKmh?: number | null;
}

export interface TrainSnapshot {
  tripIndex: number;
  trainNumber: string;
  category: TrainCategory;
  routeName: string;
  originName: string;
  destinationName: string;
  runState: TrainRunState;
  provenance: DataProvenance;
  isLiveConfirmed: boolean;
  /** True ONLY when coordinates come directly from live GPS telemetry (snapped to track) */
  isGpsLive: boolean;
  /** True when HŽPP explicitly reports DEPARTURE_NOT_CONFIRMED with no downstream station confirmation yet */
  departureNotConfirmed?: boolean;
  /** Anonymous rail-snapped live GPS telemetry shared by passengers aboard this train */
  passengerGps: PassengerGpsTelemetry | null;
  /** Live rolling-stock / consist composition when reported by GTFS-RT */
  composition: TrainComposition | null;
  delayMinutes: number | null;
  progressRatio: number;
  lat: number;
  lon: number;
  /** Compass heading in degrees (0=N, 90=E, 180=S, 270=W) along the active rail/road segment */
  bearingDeg: number | null;
  currentPositionLabel: string;
  lastStopName: string | null;
  lastStopLat: number | null;
  lastStopLon: number | null;
  lastStopTimeMin: number | null;
  /** Last stop officially confirmed by a live feed (may match lastStopName or be an earlier stop) */
  confirmedLastStopName: string | null;
  confirmedLastStopLat: number | null;
  confirmedLastStopLon: number | null;
  confirmedLastStopTimeMin: number | null;
  confirmedLastStopDelayMin: number | null;
  /** True when the confirmed station is a passing-through kolodvor this express train does not stop at (e.g. Draganići on ICN 522) */
  confirmedLastStopIsPassing: boolean;
  nextStopName: string | null;
  nextStopTimeMin: number | null;
  segmentSpeedKmh: number | null;
  overallAvgSpeedKmh: number;
  /** Learned multi-day real-world average speed across the route (km/h), null until enough samples */
  learnedOverallAvgSpeedKmh: number | null;
  totalDistanceKm: number;
  depMin: number;
  arrMin: number;
  amenities: TrainAmenitiesSummary;
  alerts: ServiceAlert[];
  hasReplacementBus: boolean;
  /** True ONLY when the train is currently running on a bus-replaced section right now */
  isCurrentlyBus: boolean;
  /** Learned downstream adjustment applied from historical segment/train profiles (minutes, 0 if none) */
  learnedAdjustmentMin: number;
  /** Sample count backing the active learned calibration (0 if none) */
  learnedSamples: number;
  timeline: StopTimelineEntry[];
  trackCoords: [number, number][];
  nextActiveDates: string[];
}

export function findTripForTrainOnDate(
  bundle: ScheduleBundle,
  trainNumber: string,
  dateStr: string,
): { tripIndex: number; trip: CompactTrip; activeToday: boolean } | null {
  const clean = trainNumber.trim();
  const { dateNum, weekdayBit } = parseDateStr(dateStr);
  let bestActive: { tripIndex: number; trip: CompactTrip } | null = null;
  let bestFallback: { tripIndex: number; trip: CompactTrip } | null = null;

  const isBetterTrip = (cand: CompactTrip, cur: CompactTrip) =>
    cand.s.length > cur.s.length || (cand.s.length === cur.s.length && cand.km > cur.km);

  for (let i = 0; i < bundle.trips.length; i++) {
    const trip = bundle.trips[i];
    if (trip.n !== clean) continue;
    if (!bestFallback || isBetterTrip(trip, bestFallback.trip)) {
      bestFallback = { tripIndex: i, trip };
    }
    if (isTripActiveOnDate(trip, dateNum, weekdayBit)) {
      if (!bestActive || isBetterTrip(trip, bestActive.trip)) {
        bestActive = { tripIndex: i, trip };
      }
    }
  }
  if (bestActive) {
    return { ...bestActive, activeToday: true };
  }
  if (bestFallback) {
    return { ...bestFallback, activeToday: false };
  }
  return null;
}

function sliceBusRoadBetweenStops(
  busCoords: [number, number][],
  latA: number,
  lonA: number,
  latB: number,
  lonB: number,
  stopIdA?: string,
  stopIdB?: string,
  busStopPoints?: BusBoardingPoint[],
): [number, number][] | null {
  if (busCoords.length < 2) return null;

  if (stopIdA && stopIdB && busStopPoints && busStopPoints.length > 0) {
    const anchorA = busStopPoints.find((p) => p.stopId === stopIdA);
    const anchorB = busStopPoints.find((p) => p.stopId === stopIdB);
    if (
      anchorA &&
      anchorB &&
      anchorA.routeIdx >= 0 &&
      anchorA.routeIdx < busCoords.length &&
      anchorB.routeIdx >= 0 &&
      anchorB.routeIdx < busCoords.length &&
      anchorA.routeIdx !== anchorB.routeIdx
    ) {
      return anchorA.routeIdx < anchorB.routeIdx
        ? busCoords.slice(anchorA.routeIdx, anchorB.routeIdx + 1)
        : busCoords.slice(anchorB.routeIdx, anchorA.routeIdx + 1).reverse();
    }
  }

  let bestA = 0;
  let minA = Infinity;
  let bestB = 0;
  let minB = Infinity;
  for (let k = 0; k < busCoords.length; k++) {
    const [lon, lat] = busCoords[k];
    const dA = (lat - latA) * (lat - latA) + (lon - lonA) * (lon - lonA);
    if (dA < minA) {
      minA = dA;
      bestA = k;
    }
    const dB = (lat - latB) * (lat - latB) + (lon - lonB) * (lon - lonB);
    if (dB < minB) {
      minB = dB;
      bestB = k;
    }
  }
  if (bestA === bestB) return null;
  if (bestA < bestB) {
    return busCoords.slice(bestA, bestB + 1);
  }
  return busCoords.slice(bestB, bestA + 1).reverse();
}

const EMPTY_ALERTS: ServiceAlert[] = [];

// WeakMap keyed on the immutable `alerts` array reference so repeated 1s live ticks
// never re-scan 25 alerts x 45 active trains when neither schedule nor alerts changed.
const alertMatchCacheByAlerts = new WeakMap<ServiceAlert[], Map<string, ServiceAlert[]>>();

function getCachedMatchedAlertsForFullTrip(
  bundle: ScheduleBundle,
  tripIndex: number,
  trip: CompactTrip,
  alerts: ServiceAlert[],
  dateStr: string,
): ServiceAlert[] {
  if (!alerts.length) return EMPTY_ALERTS;
  let perAlertMap = alertMatchCacheByAlerts.get(alerts);
  if (!perAlertMap) {
    perAlertMap = new Map<string, ServiceAlert[]>();
    alertMatchCacheByAlerts.set(alerts, perAlertMap);
  }
  const cacheKey = `${bundle.generatedAt}|${dateStr}|${tripIndex}`;
  let hit = perAlertMap.get(cacheKey);
  if (!hit) {
    hit = matchAlertsForTrip(
      bundle,
      trip,
      trip.s,
      alerts,
      dateStr,
      trip.d[0],
      trip.a[trip.a.length - 1],
    );
    perAlertMap.set(cacheKey, hit);
  }
  return hit;
}

function findPassingAnchorPos(
  bundle: ScheduleBundle,
  trip: CompactTrip,
  passingLat: number | null,
  passingLon: number | null,
  nowMin: number,
  delayMin: number | null,
): number {
  const n = trip.s.length;
  if (n < 2) return 0;

  if (passingLat !== null && passingLon !== null) {
    let bestK = -1;
    let bestDistSq = Infinity;
    const cosLat = Math.cos((passingLat * Math.PI) / 180);
    for (let k = 0; k < n - 1; k++) {
      const a = bundle.stops[trip.s[k]];
      const b = bundle.stops[trip.s[k + 1]];
      const ax = a.lon * cosLat;
      const ay = a.lat;
      const bx = b.lon * cosLat;
      const by = b.lat;
      const px = passingLon * cosLat;
      const py = passingLat;
      const dx = bx - ax;
      const dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq > 1e-10 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq)) : 0;
      const projX = ax + t * dx;
      const projY = ay + t * dy;
      const distSq = (px - projX) * (px - projX) + (py - projY) * (py - projY);
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestK = k;
      }
    }
    // ~0.12 deg (~13 km) generous chord tolerance for curved rail lines between express stops
    if (bestK >= 0 && bestDistSq < 0.12 * 0.12) {
      return bestK;
    }
  }

  // Fallback for dispatcher-only points not in GTFS (e.g. Medak): anchor at the latest stop already departed
  const d = delayMin ?? 0;
  let lastDeparted = 0;
  for (let k = 0; k < n - 1; k++) {
    if (trip.d[k] + d <= nowMin) lastDeparted = k;
  }
  return lastDeparted;
}

export interface ComputeSnapshotOptions {
  /** Skip stitching full polyline trackCoords when caller only needs live marker position (e.g. map dots) */
  includeTrackCoords?: boolean;
  /** Learned day-by-day segment travel drift and train delay profiles */
  learned?: LearnedProfilesBundle | null;
}

export interface ExtrapolationStopMarker {
  alongKm: number;
  schedDwellSec: number;
  nextSegSpeedKmh: number;
}

/**
 * Station-aware kinematic extrapolation along a rail corridor during brief gaps between
 * live passenger GPS pings:
 * - Cruises at the last reported GPS speed on open track,
 * - Automatically begins realistic service braking (~0.55 m/s²) before each scheduled stop
 *   where THIS train actually stops (express trains do not brake for skipped halts!),
 * - Comes to a smooth stop AT the station platform and holds for a realistic dwell (45–120 s)
 *   so the marker never shoots past a station ahead of the real train,
 * - If still extrapolating after dwell, gently accelerates toward the next stop.
 */
export function extrapolateAlongStopsKm(
  startKm: number,
  speedKmh: number,
  elapsedSec: number,
  stopsAlongKm: ExtrapolationStopMarker[],
  totalKm: number,
  maxAdvanceKm = 7.5,
): { alongKm: number; speedKmh: number } {
  const clampedStartKm = Math.max(0, Math.min(totalKm, startKm));
  if (speedKmh <= 2 || elapsedSec <= 0 || totalKm <= 0.05) {
    return { alongKm: clampedStartKm, speedKmh: Math.max(0, Math.round(speedKmh)) };
  }

  const BRAKE_DECEL_MPS2 = 0.55;
  const ACCEL_MPS2 = 0.5;
  const startM = clampedStartKm * 1000;
  const maxPosM = Math.min(totalKm * 1000, startM + maxAdvanceKm * 1000);
  let posM = startM;
  let v = speedKmh / 3.6;
  let tLeft = elapsedSec;

  // Find the next scheduled stop meaningfully ahead (> 40 m so a train already departing a stop
  // does not immediately re-stop at the platform it is leaving).
  let idx = 0;
  while (idx < stopsAlongKm.length && stopsAlongKm[idx].alongKm * 1000 <= posM + 40) {
    idx++;
  }

  let guard = 0;
  while (tLeft > 0.01 && posM < maxPosM && guard++ < 16) {
    if (idx >= stopsAlongKm.length) {
      posM = Math.min(maxPosM, posM + v * tLeft);
      tLeft = 0;
      break;
    }

    const stop = stopsAlongKm[idx];
    const stopM = Math.min(maxPosM, stop.alongKm * 1000);
    const isFinalStop = idx === stopsAlongKm.length - 1;
    const distToStop = Math.max(0, stopM - posM);

    // If capped by maxAdvanceKm before reaching this stop, just cruise to maxPosM
    if (stop.alongKm * 1000 > maxPosM) {
      posM = Math.min(maxPosM, posM + v * tLeft);
      tLeft = 0;
      break;
    }

    const dBrake = (v * v) / (2 * BRAKE_DECEL_MPS2);

    // Phase A: Cruise before entering the braking zone
    if (distToStop > dBrake && v > 0.1) {
      const cruiseDist = distToStop - dBrake;
      const tCruise = cruiseDist / v;
      if (tLeft <= tCruise) {
        posM += v * tLeft;
        tLeft = 0;
        break;
      }
      posM += cruiseDist;
      tLeft -= tCruise;
    }

    // Phase B: Smooth constant deceleration to 0 km/h right at the station platform
    const remBrakeDist = Math.max(0, stopM - posM);
    if (remBrakeDist > 0.5 && v > 0.1) {
      const aEff = (v * v) / (2 * remBrakeDist);
      const tBrake = v / aEff;
      if (tLeft < tBrake) {
        posM += v * tLeft - 0.5 * aEff * tLeft * tLeft;
        v = Math.max(0, v - aEff * tLeft);
        tLeft = 0;
        break;
      }
      posM = stopM;
      v = 0;
      tLeft -= tBrake;
    } else {
      posM = stopM;
      v = 0;
    }

    if (isFinalStop) {
      tLeft = 0;
      break;
    }

    // Phase C: Realistic station dwell (0-min halts like Cabuna/Suhopolje dwell ~15-25s;
    // scheduled >= 1 min station stops dwell 30-120s)
    const dwellSec =
      stop.schedDwellSec > 0 ? Math.max(30, Math.min(120, stop.schedDwellSec)) : 20;
    if (tLeft <= dwellSec) {
      tLeft = 0;
      break;
    }
    tLeft -= dwellSec;

    // Phase D: Gentle re-acceleration toward the next scheduled stop
    idx++;
    const nextStopM =
      idx < stopsAlongKm.length ? Math.min(maxPosM, stopsAlongKm[idx].alongKm * 1000) : maxPosM;
    const spanToNextM = Math.max(0, nextStopM - posM);
    const vTarget = Math.max(8, (stop.nextSegSpeedKmh || speedKmh) / 3.6);
    const vPeak = Math.min(vTarget, Math.sqrt(ACCEL_MPS2 * spanToNextM));
    if (vPeak < 0.5) {
      tLeft = 0;
      break;
    }
    const tAcc = vPeak / ACCEL_MPS2;
    if (tLeft <= tAcc) {
      posM = Math.min(maxPosM, posM + 0.5 * ACCEL_MPS2 * tLeft * tLeft);
      v = ACCEL_MPS2 * tLeft;
      tLeft = 0;
      break;
    }
    posM = Math.min(maxPosM, posM + 0.5 * ACCEL_MPS2 * tAcc * tAcc);
    v = vPeak;
    tLeft -= tAcc;
  }

  return {
    alongKm: Math.min(totalKm, Math.max(0, posM / 1000)),
    speedKmh: Math.max(0, Math.round(v * 3.6)),
  };
}

export function computeTrainSnapshot(
  bundle: ScheduleBundle,
  tripIndex: number,
  dateStr: string,
  nowMin: number,
  activeToday: boolean,
  alerts: ServiceAlert[] = [],
  live?: LiveTrainTelemetry | null,
  railSegments?: RailSegmentsMap | null,
  options?: ComputeSnapshotOptions,
): TrainSnapshot {
  const trip = bundle.trips[tripIndex];
  const category = classifyTrainCategory(trip.n);
  const routeName = bundle.routes[trip.r]?.name ?? '';
  const originStop = bundle.stops[trip.s[0]];
  const destStop = bundle.stops[trip.s[trip.s.length - 1]];
  const matchedAlerts = getCachedMatchedAlertsForFullTrip(
    bundle,
    tripIndex,
    trip,
    alerts,
    dateStr,
  );
  const hasReplacementBus = matchedAlerts.some((a) =>
    isAlertReplacementBusForTrain(a, trip.n),
  );

  const noticeDelay = matchedAlerts.reduce(
    (max, a) => Math.max(max, getAlertDelayMinutesForTrain(a, trip.n) ?? 0),
    0,
  );

  let provenance: DataProvenance = 'schedule_estimate';
  let isLiveConfirmed = false;
  const isOfficialLiveSource = Boolean(
    live &&
      (live.provenance === 'live_npt' ||
        live.provenance === 'live_hzpp' ||
        live.provenance === 'live_gtfs_rt' ||
        live.provenance === 'live_gps'),
  );
  const isGpsLive = Boolean(
    isOfficialLiveSource &&
      live &&
      live.lat !== null &&
      live.lon !== null &&
      (live.isGpsLive || live.provenance === 'live_gps'),
  );
  const hasPerStopLive = Boolean(
    isOfficialLiveSource && live?.stopTimeUpdates && live.stopTimeUpdates.length > 0,
  );
  const matchedHzppStop =
    isOfficialLiveSource && live?.confirmedStopName
      ? matchHzppStationToStop(live.confirmedStopName, bundle, trip.s)
      : null;
  const hzppAnchorPos = matchedHzppStop && matchedHzppStop.tripPos >= 0 ? matchedHzppStop.tripPos : -1;
  const isPassingHzppReport = Boolean(
    isOfficialLiveSource && live?.confirmedStopName && hzppAnchorPos < 0,
  );
  const passingAnchorPos = isPassingHzppReport
    ? findPassingAnchorPos(
        bundle,
        trip,
        matchedHzppStop?.lat ?? null,
        matchedHzppStop?.lon ?? null,
        nowMin,
        live?.delayMinutes ?? null,
      )
    : -1;
  const effectiveAnchorPos = hzppAnchorPos >= 0 ? hzppAnchorPos : passingAnchorPos;

  const passengerGps =
    isOfficialLiveSource && live?.passengerGps ? live.passengerGps : null;
  const hasOfficialStationLive = Boolean(
    isOfficialLiveSource &&
      live &&
      (live.delayMinutes !== null ||
        hasPerStopLive ||
        live.confirmedStopId ||
        live.confirmedStopName ||
        live.finishedAt),
  );
  const hasTripLive = Boolean(hasOfficialStationLive || (isOfficialLiveSource && live && live.lat !== null));

  if (hasTripLive && live) {
    provenance = isGpsLive
      ? 'live_gps'
      : live.provenance === 'live_hzpp'
        ? 'live_hzpp'
        : live.provenance === 'live_gtfs_rt'
          ? 'live_gtfs_rt'
          : 'live_npt';
    isLiveConfirmed = hasOfficialStationLive;
  } else if (noticeDelay > 0 || matchedAlerts.length > 0) {
    provenance = 'hzpp_notice';
  }

  // Index any official GTFS-RT per-stop updates by stopId and stopSequence (never let 1-based seq collide with next stop!)
  const updateByStopId = new Map<string, LiveStopTimeUpdate>();
  const updateBySeq = new Map<number, LiveStopTimeUpdate>();
  let seqOffset = 1;
  if (hasPerStopLive && live?.stopTimeUpdates) {
    if (live.stopTimeUpdates.some((u) => u.stopSequence === 0)) {
      seqOffset = 0;
    }
    for (const u of live.stopTimeUpdates) {
      if (u.stopId) updateByStopId.set(u.stopId, u);
      if (typeof u.stopSequence === 'number' && !u.stopId) {
        updateBySeq.set(u.stopSequence, u);
      }
    }
  }
  const getPerStopUpdate = (idx: number, stopId: string): LiveStopTimeUpdate | undefined =>
    updateByStopId.get(stopId) ?? updateBySeq.get(idx + seqOffset);

  // Cumulative delay propagation (+ late, - early) with dwell recovery at long layovers,
  // day-by-day learned segment travel drift on unconfirmed downstream edges,
  // and real railway rule: an early arrival waits until scheduled departure unless live feed confirms early departure.
  let learnedPriorDelay = 0;
  let learnedPriorSamples = 0;
  const learnedBundle = options?.learned ?? null;
  if (!hasTripLive && noticeDelay === 0 && learnedBundle?.trains?.[trip.n]) {
    const tp = learnedBundle.trains[trip.n];
    const conf = computeLearnedConfidence(tp.samples, 5);
    const weighted = Math.max(-5, Math.min(15, tp.delayMin * conf));
    if (Math.abs(weighted) >= 1.2) {
      learnedPriorDelay = Math.round(weighted * 10) / 10;
      learnedPriorSamples = tp.samples;
    }
  }

  let lastPerStopUpdatePos = -1;
  if (hasPerStopLive) {
    for (let i = 0; i < trip.s.length; i++) {
      const stop = bundle.stops[trip.s[i]];
      if (getPerStopUpdate(i, stop.id)) {
        lastPerStopUpdatePos = i;
      }
    }
  }
  const learningAnchorPos =
    effectiveAnchorPos >= 0
      ? effectiveAnchorPos
      : lastPerStopUpdatePos >= 0
        ? lastPerStopUpdatePos
        : 0;
  const learnedEdges = computeLearnedEdgeAdjustments(
    bundle,
    trip,
    category,
    learningAnchorPos,
    learnedBundle,
  );
  const fullRouteLearned =
    learningAnchorPos === 0
      ? learnedEdges
      : computeLearnedEdgeAdjustments(bundle, trip, category, 0, learnedBundle);

  // Never smear a later confirmed station's live delay backwards onto earlier unconfirmed stops,
  // and NEVER overwrite official timetable times with historical learned habits (passenger safety!).
  // Historical learned profiles are kept separately (`typicalDeltaMin` / `typicalTimeMin`) for dual labels
  // and smoother map motion between confirmed stations.
  let runningDelay =
    hasPerStopLive || effectiveAnchorPos >= 0
      ? 0
      : hasTripLive && live?.delayMinutes !== null && live?.delayMinutes !== undefined
        ? live.delayMinutes
        : noticeDelay > 0
          ? noticeDelay
          : 0;

  const computedArr: number[] = new Array(trip.s.length);
  const computedDep: number[] = new Array(trip.s.length);
  const stopDelayMin: number[] = new Array(trip.s.length);
  const stopConfirmed: boolean[] = new Array(trip.s.length);
  const stopTypicalDelta: number[] = new Array(trip.s.length).fill(0);
  let cumulativeLearnedDelta = learnedPriorDelay;

  // Pre-collect official confirmed delay anchors along this trip so unstaffed halts
  // sitting BETWEEN two confirmed stations (e.g. Rovišće between Sveti Ivan Žabno +13m and Bjelovar +6m)
  // interpolate smoothly instead of dropping to 0 and jumping backwards in time!
  const confirmedAnchors: Array<{ pos: number; delayMin: number }> = [];
  if (isOfficialLiveSource) {
    for (let k = 0; k < trip.s.length; k++) {
      const st = bundle.stops[trip.s[k]];
      const u = getPerStopUpdate(k, st.id);
      if (u && typeof u.actualArrivalMin === 'number') {
        confirmedAnchors.push({ pos: k, delayMin: u.actualArrivalMin - trip.a[k] });
      } else if (u && typeof u.arrivalDelayMin === 'number') {
        confirmedAnchors.push({ pos: k, delayMin: u.arrivalDelayMin });
      } else if (k === hzppAnchorPos && live && live.delayMinutes !== null) {
        confirmedAnchors.push({ pos: k, delayMin: live.delayMinutes });
      } else if (live?.confirmedStops?.[st.id] && (effectiveAnchorPos < 0 || k <= effectiveAnchorPos)) {
        confirmedAnchors.push({ pos: k, delayMin: live.confirmedStops[st.id].delayMin });
      }
    }
  }

  for (let i = 0; i < trip.s.length; i++) {
    const stop = bundle.stops[trip.s[i]];
    const upd = getPerStopUpdate(i, stop.id);
    const trailRec = isOfficialLiveSource ? live?.confirmedStops?.[stop.id] : undefined;
    const isHzppAnchor = i === hzppAnchorPos;
    const isPassingAnchor = hzppAnchorPos < 0 && i === passingAnchorPos;
    const isBeforeAnchor = effectiveAnchorPos >= 0 && i < effectiveAnchorPos;
    const schedArr = trip.a[i];
    const schedDep = trip.d[i];
    const schedDwell = Math.max(0, schedDep - schedArr);
    const learnedEdgeDelta = i > learningAnchorPos ? learnedEdges.edgeDeltaMin[i] : 0;
    if (i > learningAnchorPos) {
      cumulativeLearnedDelta += learnedEdgeDelta;
    }

    // 1. Arrival at stop i (strictly official timetable + today's real live/notice delay)
    let estArr: number;
    if (upd && typeof upd.actualArrivalMin === 'number') {
      estArr = upd.actualArrivalMin;
      runningDelay = estArr - schedArr;
    } else if (upd && typeof upd.arrivalDelayMin === 'number') {
      runningDelay = upd.arrivalDelayMin;
      estArr = schedArr + runningDelay;
    } else if ((isHzppAnchor || isPassingAnchor) && live && live.delayMinutes !== null) {
      // Anchor to the official HŽPP delay right at the confirmed station (or passing segment)
      // so upstream stops stay clean and downstream stops propagate forward with layover recovery.
      runningDelay = live.delayMinutes;
      estArr = schedArr + runningDelay;
      // If HŽPP already reports the train at an intermediate/final stop earlier than scheduled
      // (with zero or negative delay), reflect early arrival immediately — NEVER wipe positive delays
      // or treat origin staging (i === 0) before departure as early!
      if (
        isHzppAnchor &&
        i > 0 &&
        activeToday &&
        live.delayMinutes <= 0 &&
        nowMin < schedArr &&
        nowMin >= schedArr - 30
      ) {
        estArr = Math.floor(nowMin);
        runningDelay = estArr - schedArr;
      }
    } else if (isBeforeAnchor) {
      // Strictly before today's confirmed anchor:
      // - Use real confirmed stops from today's trail directly
      // - For unstaffed halts sitting BETWEEN two confirmed stations, smoothly interpolate delay so the
      //   timeline stays physically monotonic (never jumping backwards in time!)
      // - Before the very first confirmed stop, keep clean scheduled times (never smear backwards!)
      if (trailRec) {
        estArr = schedArr + trailRec.delayMin;
        runningDelay = trailRec.delayMin;
      } else {
        let prevAnc: { pos: number; delayMin: number } | null = null;
        let nextAnc: { pos: number; delayMin: number } | null = null;
        for (const anc of confirmedAnchors) {
          if (anc.pos < i) prevAnc = anc;
          else if (anc.pos > i && !nextAnc) {
            nextAnc = anc;
            break;
          }
        }
        if (prevAnc && nextAnc) {
          const spanSched = Math.max(1, trip.a[nextAnc.pos] - trip.d[prevAnc.pos]);
          const frac = Math.max(0, Math.min(1, (schedArr - trip.d[prevAnc.pos]) / spanSched));
          const interpDelay = Math.round(
            prevAnc.delayMin + (nextAnc.delayMin - prevAnc.delayMin) * frac,
          );
          estArr = schedArr + interpDelay;
          if (i > 0) {
            const minNextArr =
              trip.a[i] > trip.d[i - 1] ? computedDep[i - 1] + 0.5 : computedDep[i - 1];
            if (estArr < minNextArr) estArr = minNextArr;
          }
          runningDelay = estArr - schedArr;
        } else {
          estArr = schedArr;
          runningDelay = 0;
        }
      }
    } else if (trailRec && effectiveAnchorPos < 0) {
      runningDelay = trailRec.delayMin;
      estArr = schedArr + runningDelay;
    } else {
      estArr = schedArr + runningDelay;
    }

    // Keep arrival monotonic relative to previous departure (skip pushing a confirmed anchor forward by an unconfirmed stop)
    if (i > 0 && !isHzppAnchor && !isPassingAnchor && !isBeforeAnchor) {
      const minNextArr =
        trip.a[i] > trip.d[i - 1] ? computedDep[i - 1] + 0.5 : computedDep[i - 1];
      if (estArr < minNextArr) {
        estArr = minNextArr;
        runningDelay = estArr - schedArr;
      }
    }
    const arrDelayHere = Math.round(estArr - schedArr);

    // 2. Departure from stop i
    let estDep: number;
    if (upd && typeof upd.actualDepartureMin === 'number') {
      estDep = Math.max(estArr, upd.actualDepartureMin);
      runningDelay = estDep - schedDep;
    } else if (upd && typeof upd.departureDelayMin === 'number') {
      runningDelay = upd.departureDelayMin;
      estDep = Math.max(estArr, schedDep + runningDelay);
    } else if (isBeforeAnchor) {
      if (trailRec) {
        estDep = Math.max(estArr, schedDep + trailRec.delayMin);
      } else if (runningDelay !== 0) {
        estDep = Math.max(estArr, schedDep + runningDelay);
      } else {
        estDep = schedDep;
      }
      runningDelay = 0;
    } else if (i === trip.s.length - 1) {
      // Final destination: preserve early or late arrival directly
      estDep = estArr;
    } else if (runningDelay < 0) {
      // Early arrival at an intermediate stop: train holds until scheduled departure time
      estDep = Math.max(estArr, schedDep);
      runningDelay = estDep - schedDep;
    } else if (
      runningDelay > 0 &&
      schedDwell > 2 &&
      (effectiveAnchorPos < 0 || i > effectiveAnchorPos || (isHzppAnchor && Boolean(upd))) &&
      !isPassingAnchor
    ) {
      // Dwell recovery: late trains can trim long scheduled layovers down to a 2-min minimum dwell
      // at FUTURE downstream stops (i > effectiveAnchorPos) or GTFS-RT arrival-only updates.
      // Never trim dwell at a direct HŽPP confirmed station (isHzppAnchor without GTFS-RT arrivalDelay),
      // because HŽPP reports the station's departure/passage delay directly (e.g. Varaždin 17:12 +11m = 17:23).
      estDep = Math.max(schedDep, estArr + 2);
      runningDelay = estDep - schedDep;
    } else {
      estDep = Math.max(estArr, schedDep + runningDelay);
      runningDelay = estDep - schedDep;
    }

    computedArr[i] = Math.round(estArr * 100) / 100;
    computedDep[i] = Math.round(estDep * 100) / 100;
    if (i > learningAnchorPos || (!hasTripLive && learnedPriorDelay !== 0)) {
      stopTypicalDelta[i] = Math.round(cumulativeLearnedDelta * 10) / 10;
    }
    stopDelayMin[i] =
      isBeforeAnchor
        ? trailRec
          ? trailRec.delayMin
          : arrDelayHere
        : isPassingAnchor
          ? trailRec
            ? trailRec.delayMin
            : arrDelayHere
          : trailRec && !isHzppAnchor && effectiveAnchorPos < 0
            ? trailRec.delayMin
            : i === trip.s.length - 1 || arrDelayHere !== 0
              ? arrDelayHere
              : Math.round(runningDelay);
    stopConfirmed[i] = Boolean(
      isLiveConfirmed &&
        (upd ||
          isHzppAnchor ||
          (trailRec && (effectiveAnchorPos < 0 || i <= effectiveAnchorPos)) ||
          (live?.confirmedStopId && live.confirmedStopId === stop.id) ||
          (live?.finishedAt && i === trip.s.length - 1)),
    );
  }

  const startMin = computedDep[0];
  const endMin = computedArr[trip.s.length - 1];

  const hasDownstreamConfirmation = Boolean(
    isOfficialLiveSource &&
      (effectiveAnchorPos > 0 ||
        isPassingHzppReport ||
        live?.finishedAt ||
        (live?.confirmedStops &&
          trip.s.slice(1).some((sIdx) => Boolean(live.confirmedStops?.[bundle.stops[sIdx].id])))),
  );
  const departureNotConfirmed = Boolean(
    activeToday &&
      isOfficialLiveSource &&
      live?.liveStatus === 'DEPARTURE_NOT_CONFIRMED' &&
      !hasDownstreamConfirmation,
  );

  let runState: TrainRunState;
  if (!activeToday) {
    runState = 'not_running_today';
  } else if (isLiveConfirmed && live?.finishedAt) {
    runState = 'finished';
  } else if (departureNotConfirmed) {
    runState = nowMin >= startMin - 5 ? 'running' : 'upcoming';
  } else if (nowMin < startMin && effectiveAnchorPos <= 0 && !isPassingHzppReport) {
    runState = 'upcoming';
  } else if (nowMin > endMin) {
    runState = 'finished';
  } else {
    runState = 'running';
  }

  const timeline: StopTimelineEntry[] = [];
  for (let i = 0; i < trip.s.length; i++) {
    const stop = bundle.stops[trip.s[i]];
    const estArr = computedArr[i];
    const estDep = computedDep[i];
    let status: 'passed' | 'current' | 'upcoming' = 'upcoming';
    if (runState === 'finished') {
      status = 'passed';
    } else if (runState === 'running') {
      if (departureNotConfirmed) {
        status = i === 0 ? 'current' : 'upcoming';
      } else if (effectiveAnchorPos >= 0 && i < effectiveAnchorPos) status = 'passed';
      else if (nowMin >= estDep) status = 'passed';
      else if (nowMin >= estArr) status = 'current';
      else status = 'upcoming';
    }

    let segmentSpeedKmh: number | null = null;
    let learnedSegmentSpeedKmh: number | null = null;
    if (i > 0) {
      const segKm = computeSliceDistanceKm(bundle, [trip.s[i - 1], trip.s[i]]);
      const segMin = Math.max(1, trip.a[i] - trip.d[i - 1]);
      segmentSpeedKmh = Math.round((segKm / (segMin / 60)) * 10) / 10;
      const learnedSegDelta = fullRouteLearned.edgeDeltaMin[i] ?? 0;
      if (Math.abs(learnedSegDelta) >= 0.4) {
        const actualSegMin = Math.max(1, segMin + learnedSegDelta);
        const candSpeed = Math.round((segKm / (actualSegMin / 60)) * 10) / 10;
        if (Math.abs(candSpeed - segmentSpeedKmh) >= 2) {
          learnedSegmentSpeedKmh = candSpeed;
        }
      }
    }

    const typDelta = stopTypicalDelta[i];
    const baseTimeForTypical = i === trip.s.length - 1 ? estArr : estDep;
    timeline.push({
      stopIdx: trip.s[i],
      stopId: stop.id,
      stopName: stop.name,
      lat: stop.lat,
      lon: stop.lon,
      scheduledArrMin: trip.a[i],
      scheduledDepMin: trip.d[i],
      estimatedArrMin: estArr,
      estimatedDepMin: estDep,
      delayMin: stopDelayMin[i],
      ...(Math.abs(typDelta) >= 1 && status === 'upcoming'
        ? {
            typicalDeltaMin: Math.round(typDelta),
            typicalTimeMin: Math.round(baseTimeForTypical + typDelta),
          }
        : {}),
      confirmed: stopConfirmed[i],
      status,
      segmentSpeedKmh,
      ...(learnedSegmentSpeedKmh !== null ? { learnedSegmentSpeedKmh } : {}),
    });
  }

  // Determine the active signed delay shown in telemetry (supports both +late and -early!)
  let delayMinutes: number | null = null;
  if (isLiveConfirmed) {
    const activeEntry =
      timeline.find((s) => s.status === 'current') ??
      timeline.find((s) => s.status === 'upcoming') ??
      timeline[timeline.length - 1];
    delayMinutes =
      activeEntry !== undefined
        ? activeEntry.delayMin
        : live?.delayMinutes ?? 0;
  } else if (noticeDelay > 0) {
    delayMinutes = noticeDelay;
  }

  let lat = originStop.lat;
  let lon = originStop.lon;
  let bearingDeg: number | null = null;
  let progressRatio = 0;
  let lastStopName: string | null = null;
  let lastStopLat: number | null = null;
  let lastStopLon: number | null = null;
  let lastStopTimeMin: number | null = null;
  let nextStopName: string | null = originStop.name;
  let nextStopTimeMin: number | null = startMin;
  let currentPositionLabel = originStop.name;
  let segmentSpeedKmh: number | null = null;
  let isCurrentlyBus = false;

  const isEdgeBusReplaced = (stopIdA: string, stopIdB: string): boolean =>
    matchedAlerts.some((a) => {
      if (!isAlertReplacementBusForTrain(a, trip.n)) return false;
      if (a.corridorStopIds && a.corridorStopIds.length >= 2) {
        return a.corridorStopIds.includes(stopIdA) && a.corridorStopIds.includes(stopIdB);
      }
      if (a.dailyBusRoutes && a.dailyBusRoutes.length > 0) {
        return a.dailyBusRoutes.some(
          (sub) =>
            (sub.trainNumbers.length === 0 || sub.trainNumbers.includes(trip.n)) &&
            sub.corridorStopIds.includes(stopIdA) &&
            sub.corridorStopIds.includes(stopIdB),
        );
      }
      return a.trainNumbers.includes(trip.n);
    });

  if (runState === 'finished') {
    lat = destStop.lat;
    lon = destStop.lon;
    progressRatio = 1;
    lastStopName = destStop.name;
    lastStopLat = destStop.lat;
    lastStopLon = destStop.lon;
    lastStopTimeMin = endMin;
    nextStopName = null;
    nextStopTimeMin = null;
    currentPositionLabel = destStop.name;
  } else if (runState === 'running' && departureNotConfirmed) {
    // HŽPP explicitly reports DEPARTURE_NOT_CONFIRMED: keep marker pinned at origin station
    // instead of gliding down the track (unless live passenger GPS below proves it is rolling!).
    progressRatio = 0;
    lat = originStop.lat;
    lon = originStop.lon;
    bearingDeg = null;
    lastStopName = originStop.name;
    lastStopLat = originStop.lat;
    lastStopLon = originStop.lon;
    lastStopTimeMin = startMin;
    nextStopName = timeline[1]?.stopName ?? null;
    nextStopTimeMin = timeline[1]?.estimatedArrMin ?? null;
    currentPositionLabel = originStop.name;
    segmentSpeedKmh = timeline[1]?.segmentSpeedKmh ?? null;
  } else if (runState === 'running') {
    progressRatio = Math.min(
      1,
      Math.max(0, (nowMin - startMin) / Math.max(1, endMin - startMin)),
    );
    let matchedRunningPos = false;
    for (let i = 0; i < timeline.length; i++) {
      const cur = timeline[i];
      if (nowMin >= cur.estimatedArrMin && nowMin <= cur.estimatedDepMin) {
        matchedRunningPos = true;
        lat = cur.lat;
        lon = cur.lon;
        lastStopName = cur.stopName;
        lastStopLat = cur.lat;
        lastStopLon = cur.lon;
        lastStopTimeMin = cur.estimatedArrMin;
        nextStopName = timeline[i + 1]?.stopName ?? null;
        nextStopTimeMin = timeline[i + 1]?.estimatedArrMin ?? null;
        currentPositionLabel = cur.stopName;
        segmentSpeedKmh = timeline[i + 1]?.segmentSpeedKmh ?? cur.segmentSpeedKmh;
        const nextStop = timeline[i + 1];
        const prevStop = timeline[i - 1];
        if (nextStop) {
          const nextSeg = getSegmentCoords(bundle, railSegments, cur.stopIdx, nextStop.stopIdx);
          bearingDeg = interpolateAlongPolyline(nextSeg, 0).bearingDeg;
        } else if (prevStop) {
          const prevSeg = getSegmentCoords(bundle, railSegments, prevStop.stopIdx, cur.stopIdx);
          bearingDeg = interpolateAlongPolyline(prevSeg, 1).bearingDeg;
        }
        isCurrentlyBus = Boolean(
          (nextStop && isEdgeBusReplaced(cur.stopId, nextStop.stopId)) ||
            (!nextStop && prevStop && isEdgeBusReplaced(prevStop.stopId, cur.stopId)),
        );
        break;
      }
      if (i < timeline.length - 1) {
        const next = timeline[i + 1];
        if (nowMin > cur.estimatedDepMin && nowMin < next.estimatedArrMin) {
          matchedRunningPos = true;
          // Calibrate moving-dot pace on this active segment using learned segment duration
          // without ever altering the official timetable displayed to passengers!
          const segLearnedDelta = i + 1 > learningAnchorPos ? learnedEdges.edgeDeltaMin[i + 1] : 0;
          const calibratedSegDur = Math.max(
            1,
            next.estimatedArrMin - cur.estimatedDepMin + segLearnedDelta,
          );
          const frac = Math.max(0, Math.min(1, (nowMin - cur.estimatedDepMin) / calibratedSegDur));
          // If this segment is covered by an active replacement bus with an OSRM main-road route,
          // glide the estimated marker along the main road instead of the closed rail track!
          isCurrentlyBus = isEdgeBusReplaced(cur.stopId, next.stopId);
          let segPolyline: [number, number][] | null = null;
          for (const a of matchedAlerts) {
            if (!isAlertReplacementBusForTrain(a, trip.n)) continue;
            if (
              a.busRouteCoords &&
              a.busRouteCoords.length >= 2 &&
              a.corridorStopIds &&
              a.corridorStopIds.includes(cur.stopId) &&
              a.corridorStopIds.includes(next.stopId)
            ) {
              segPolyline = sliceBusRoadBetweenStops(
                a.busRouteCoords,
                cur.lat,
                cur.lon,
                next.lat,
                next.lon,
                cur.stopId,
                next.stopId,
                a.busStopPoints,
              );
              if (segPolyline) break;
            }
            if (a.dailyBusRoutes && a.dailyBusRoutes.length > 0) {
              for (const sub of a.dailyBusRoutes) {
                if (
                  (sub.trainNumbers.length === 0 || sub.trainNumbers.includes(trip.n)) &&
                  sub.busRouteCoords.length >= 2 &&
                  sub.corridorStopIds.includes(cur.stopId) &&
                  sub.corridorStopIds.includes(next.stopId)
                ) {
                  segPolyline = sliceBusRoadBetweenStops(
                    sub.busRouteCoords,
                    cur.lat,
                    cur.lon,
                    next.lat,
                    next.lon,
                    cur.stopId,
                    next.stopId,
                    sub.busStopPoints,
                  );
                  if (segPolyline) break;
                }
              }
              if (segPolyline) break;
            }
          }
          if (!segPolyline) {
            segPolyline = getSegmentCoords(bundle, railSegments, cur.stopIdx, next.stopIdx);
          }
          let clampedFrac = frac;
          if (isPassingHzppReport && i === passingAnchorPos && matchedHzppStop) {
            // Never render an express train's live dot BEHIND a passing-through station
            // that HŽPP already officially confirmed it passed (e.g. 415 past Zagreb ZK)!
            const cosLat = Math.cos((matchedHzppStop.lat * Math.PI) / 180);
            let totalLen = 0;
            const cumLen: number[] = [0];
            for (let k = 1; k < segPolyline.length; k++) {
              const dx = (segPolyline[k][0] - segPolyline[k - 1][0]) * cosLat;
              const dy = segPolyline[k][1] - segPolyline[k - 1][1];
              totalLen += Math.hypot(dx, dy);
              cumLen.push(totalLen);
            }
            if (totalLen > 1e-7) {
              let bestDistSq = Infinity;
              let bestAlong = 0;
              for (let k = 1; k < segPolyline.length; k++) {
                const ax = segPolyline[k - 1][0] * cosLat;
                const ay = segPolyline[k - 1][1];
                const bx = segPolyline[k][0] * cosLat;
                const by = segPolyline[k][1];
                const px = matchedHzppStop.lon * cosLat;
                const py = matchedHzppStop.lat;
                const dx = bx - ax;
                const dy = by - ay;
                const lenSq = dx * dx + dy * dy;
                const t =
                  lenSq > 1e-12
                    ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
                    : 0;
                const distSq = (px - (ax + t * dx)) ** 2 + (py - (ay + t * dy)) ** 2;
                if (distSq < bestDistSq) {
                  bestDistSq = distSq;
                  bestAlong = cumLen[k - 1] + t * (cumLen[k] - cumLen[k - 1]);
                }
              }
              const passingFrac = Math.max(0, Math.min(0.98, bestAlong / totalLen));
              clampedFrac = Math.max(clampedFrac, passingFrac);
            }
          }
          const pt = interpolateAlongPolyline(segPolyline, clampedFrac);
          lat = pt.lat;
          lon = pt.lon;
          bearingDeg = pt.bearingDeg;
          lastStopName = cur.stopName;
          lastStopLat = cur.lat;
          lastStopLon = cur.lon;
          lastStopTimeMin = cur.estimatedDepMin;
          nextStopName = next.stopName;
          nextStopTimeMin = next.estimatedArrMin;
          currentPositionLabel = `${cur.stopName} → ${next.stopName}`;
          segmentSpeedKmh = next.segmentSpeedKmh;
          break;
        }
      }
    }
    // Fallback when running due to a live anchor earlier than estimated startMin (never leave marker stuck at origin)
    if (!matchedRunningPos && timeline.length > 0) {
      const anchorIdx = Math.max(0, Math.min(timeline.length - 1, effectiveAnchorPos));
      const anc = timeline[anchorIdx];
      lat = isPassingHzppReport && matchedHzppStop ? matchedHzppStop.lat : anc.lat;
      lon = isPassingHzppReport && matchedHzppStop ? matchedHzppStop.lon : anc.lon;
      lastStopName = isPassingHzppReport && matchedHzppStop ? matchedHzppStop.stopName : anc.stopName;
      lastStopLat = lat;
      lastStopLon = lon;
      lastStopTimeMin = anc.estimatedArrMin;
      nextStopName = timeline[anchorIdx + 1]?.stopName ?? null;
      nextStopTimeMin = timeline[anchorIdx + 1]?.estimatedArrMin ?? null;
      currentPositionLabel = lastStopName;
      progressRatio = anchorIdx / Math.max(1, timeline.length - 1);
    }
  } else if (runState === 'not_running_today') {
    nextStopName = originStop.name;
    nextStopTimeMin = trip.d[0];
    currentPositionLabel = originStop.name;
  }

  let precomputedTrackCoords: [number, number][] | null = null;
  if (
    runState === 'running' &&
    isOfficialLiveSource &&
    live &&
    live.lat !== null &&
    live.lon !== null
  ) {
    precomputedTrackCoords = buildTrainTrackCoords(bundle, railSegments, trip.s);
    if (passengerGps && precomputedTrackCoords.length >= 2) {
      // Strictly two-mode exclusivity:
      // Mode 1 (Passenger GPS active): track GPS exclusively, smoothly extrapolating along the
      // exact curved OSM rail track if the rider's signal briefly drops or phone locks.
      // - If last ping was moving (> 2 km/h or unknown): coast smoothly at full speed up to 180s.
      // - If last ping was stopped (<= 2 km/h): hold still only up to 45s (an active rider sends
      //   fresh pings every ~28s); after 45s without a ping, hand off to Mode 2 so a gone/locked
      //   rider NEVER freezes a departed train at a station for 3 minutes!
      // Mode 2 (expired): cleanly falls back to secondary HŽPP + timetable prediction (never both at once).
      const pingMs = Date.parse(passengerGps.updatedAt);
      const rawAgeSec = !Number.isNaN(pingMs) ? Math.max(0, (Date.now() - pingMs) / 1000) : 0;
      const reportedSpeed = passengerGps.speedKmh;
      const isStoppedPing = reportedSpeed !== null && reportedSpeed <= 2;
      const maxMode1AgeSec = isStoppedPing ? 45 : 180;
      if (rawAgeSec <= maxMode1AgeSec) {
        // Use reported GPS speed (or segment timetable speed if GPS omitted speed; 0 when train stopped)
        const coastSpeedKmh =
          reportedSpeed === null
            ? (segmentSpeedKmh ?? 55)
            : isStoppedPing
              ? 0
              : reportedSpeed;
        // Precompute polyline cumulative distances & scheduled stop positions so extrapolation
        // automatically decelerates smoothly into scheduled stops and dwells at platforms
        // instead of overshooting ahead of the real train!
        const cumVertexKm: number[] = [0];
        for (let k = 1; k < precomputedTrackCoords.length; k++) {
          cumVertexKm.push(
            cumVertexKm[k - 1] +
              haversineKm(
                precomputedTrackCoords[k - 1][1],
                precomputedTrackCoords[k - 1][0],
                precomputedTrackCoords[k][1],
                precomputedTrackCoords[k][0],
              ),
          );
        }
        const polyTotalKm = cumVertexKm[cumVertexKm.length - 1];
        const totalTrackKm = polyTotalKm > 0.1 ? polyTotalKm : trip.km;

        const stopFracs: number[] = [];
        const stopsAlongKm: ExtrapolationStopMarker[] = [];
        if (polyTotalKm > 0.1 && timeline.length >= 2) {
          let searchFrom = 0;
          for (let sIdx = 0; sIdx < timeline.length; sIdx++) {
            const st = timeline[sIdx];
            let bestV = searchFrom;
            let bestD = Infinity;
            for (let v = searchFrom; v < precomputedTrackCoords.length; v++) {
              const d =
                (precomputedTrackCoords[v][1] - st.lat) ** 2 +
                (precomputedTrackCoords[v][0] - st.lon) ** 2;
              if (d < bestD) {
                bestD = d;
                bestV = v;
              }
            }
            searchFrom = bestV;
            const stKm = cumVertexKm[bestV];
            stopFracs.push(stKm / polyTotalKm);
            stopsAlongKm.push({
              alongKm: stKm,
              schedDwellSec: Math.max(0, (st.scheduledDepMin - st.scheduledArrMin) * 60),
              nextSegSpeedKmh: timeline[sIdx + 1]?.segmentSpeedKmh ?? coastSpeedKmh,
            });
          }
        }

        let targetFrac = passengerGps.alongFrac;
        let effectiveSpeedKmh = coastSpeedKmh;
        if (coastSpeedKmh > 0 && rawAgeSec > 0 && totalTrackKm > 0.1) {
          const ext = extrapolateAlongStopsKm(
            passengerGps.alongFrac * totalTrackKm,
            coastSpeedKmh,
            rawAgeSec,
            stopsAlongKm,
            totalTrackKm,
            7.5,
          );
          targetFrac = Math.max(0, Math.min(1, ext.alongKm / totalTrackKm));
          effectiveSpeedKmh = ext.speedKmh;
        }

        const pt = interpolateAlongPolyline(precomputedTrackCoords, targetFrac);
        lat = pt.lat;
        lon = pt.lon;
        progressRatio = targetFrac;
        if (pt.bearingDeg !== null) bearingDeg = pt.bearingDeg;
        if (reportedSpeed !== null) {
          segmentSpeedKmh = effectiveSpeedKmh;
        }
        // Keep currentPositionLabel and last/next stop synchronized with real GPS position
        // so the card never stays stuck showing a station name while the train is already rolling!
        if (timeline.length >= 2 && stopFracs.length === timeline.length) {
          let nearestStopIdx = 0;
          let nearestStopDistKm = Infinity;
          for (let sIdx = 0; sIdx < timeline.length; sIdx++) {
            const dKm = haversineKm(lat, lon, timeline[sIdx].lat, timeline[sIdx].lon);
            if (dKm < nearestStopDistKm) {
              nearestStopDistKm = dKm;
              nearestStopIdx = sIdx;
            }
          }

          if (effectiveSpeedKmh <= 2 && nearestStopDistKm <= 0.35) {
            const st = timeline[nearestStopIdx];
            const nxt = timeline[nearestStopIdx + 1] ?? null;
            lastStopName = st.stopName;
            lastStopLat = st.lat;
            lastStopLon = st.lon;
            lastStopTimeMin = st.estimatedArrMin;
            nextStopName = nxt?.stopName ?? null;
            nextStopTimeMin = nxt?.estimatedArrMin ?? null;
            currentPositionLabel = st.stopName;
          } else {
            let segIdx = 0;
            for (let sIdx = 0; sIdx < timeline.length - 1; sIdx++) {
              if (targetFrac >= stopFracs[sIdx]) segIdx = sIdx;
            }
            const cur = timeline[segIdx];
            const nxt = timeline[segIdx + 1];
            lastStopName = cur.stopName;
            lastStopLat = cur.lat;
            lastStopLon = cur.lon;
            lastStopTimeMin = cur.estimatedDepMin;
            nextStopName = nxt.stopName;
            nextStopTimeMin = nxt.estimatedArrMin;
            currentPositionLabel = `${cur.stopName} → ${nxt.stopName}`;
          }
        }
      }
    } else {
      const snapped = snapGpsToTrack(live.lat, live.lon, precomputedTrackCoords, 280);
      if (snapped.snapped || snapped.distMeters <= 5000) {
        lat = snapped.lat;
        lon = snapped.lon;
      }
    }
  }

  // Last officially confirmed stop reached/passed by the train.
  // May coincide with `lastStopName` OR sit earlier on the route if the current estimated stop
  // has not been confirmed by the official live feed yet.
  let confirmedLastStopName: string | null = null;
  let confirmedLastStopLat: number | null = null;
  let confirmedLastStopLon: number | null = null;
  let confirmedLastStopTimeMin: number | null = null;
  let confirmedLastStopDelayMin: number | null = null;
  let confirmedLastStopIsPassing = false;
  if (isLiveConfirmed && (runState === 'running' || runState === 'finished')) {
    if (isPassingHzppReport && matchedHzppStop) {
      // Express train's freshest HŽPP report is a passing-through station (e.g. Draganići on ICN 522)
      confirmedLastStopName = matchedHzppStop.stopName;
      confirmedLastStopLat = matchedHzppStop.lat;
      confirmedLastStopLon = matchedHzppStop.lon;
      confirmedLastStopDelayMin = live?.delayMinutes ?? null;
      confirmedLastStopIsPassing = true;
    } else {
      for (let i = timeline.length - 1; i >= 0; i--) {
        const entry = timeline[i];
        const isDirectlyReported = Boolean(
          i === hzppAnchorPos ||
            (live?.confirmedStopId && live.confirmedStopId === entry.stopId) ||
            (live?.finishedAt && i === timeline.length - 1),
        );
        if (
          entry.confirmed &&
          (isDirectlyReported || entry.status === 'passed' || entry.status === 'current')
        ) {
          confirmedLastStopName = entry.stopName;
          confirmedLastStopLat = entry.lat;
          confirmedLastStopLon = entry.lon;
          confirmedLastStopTimeMin =
            entry.status === 'passed' ? entry.estimatedDepMin : entry.estimatedArrMin;
          confirmedLastStopDelayMin = entry.delayMin;
          break;
        }
      }
      if (!confirmedLastStopName && live?.confirmedStopName) {
        // Passing-only dispatcher station not in GTFS (e.g. Medak on the Lika line)
        confirmedLastStopName = live.confirmedStopName;
        confirmedLastStopDelayMin = live?.delayMinutes ?? null;
        confirmedLastStopIsPassing = true;
      }
    }
  }

  const totalDurationMin = Math.max(1, trip.a[trip.a.length - 1] - trip.d[0]);
  const overallAvgSpeedKmh =
    Math.round((trip.km / (totalDurationMin / 60)) * 10) / 10;

  let learnedOverallAvgSpeedKmh: number | null = null;
  if (fullRouteLearned.matchedSpans > 0 && Math.abs(fullRouteLearned.totalAppliedDeltaMin) >= 1) {
    const learnedTotalMin = Math.max(1, totalDurationMin + fullRouteLearned.totalAppliedDeltaMin);
    const candAvg = Math.round((trip.km / (learnedTotalMin / 60)) * 10) / 10;
    if (Math.abs(candAvg - overallAvgSpeedKmh) >= 1.5) {
      learnedOverallAvgSpeedKmh = candAvg;
    }
  }

  const baseAmenities = describeTrainAmenities(trip, category);
  const composition = live?.composition ?? null;
  let amenities: TrainAmenitiesSummary = baseAmenities;
  if (composition && composition.isLowFloor !== null) {
    if (composition.isLowFloor) {
      amenities = {
        ...baseAmenities,
        lowFloorConfirmed: true,
        lowFloorStatus: 1,
        wifiStatus: 'typical_low_floor',
        outletsStatus: 'typical_low_floor',
      };
    } else {
      const isFastCat = category === 'B' || category === 'IC' || category === 'ICN' || category === 'IR';
      amenities = {
        ...baseAmenities,
        lowFloorConfirmed: false,
        lowFloorStatus: 2,
        wifiStatus: isFastCat ? 'varies_fast' : 'unknown',
        outletsStatus: isFastCat ? 'select_compartments' : 'unknown',
      };
    }
  }

  return {
    tripIndex,
    trainNumber: trip.n,
    category,
    routeName,
    originName: originStop.name,
    destinationName: destStop.name,
    runState,
    provenance,
    isLiveConfirmed,
    isGpsLive,
    departureNotConfirmed,
    passengerGps,
    composition,
    delayMinutes,
    progressRatio,
    lat: Math.round(lat * 1e5) / 1e5,
    lon: Math.round(lon * 1e5) / 1e5,
    bearingDeg,
    currentPositionLabel,
    lastStopName,
    lastStopLat,
    lastStopLon,
    lastStopTimeMin,
    confirmedLastStopName,
    confirmedLastStopLat,
    confirmedLastStopLon,
    confirmedLastStopTimeMin,
    confirmedLastStopDelayMin,
    confirmedLastStopIsPassing,
    nextStopName,
    nextStopTimeMin,
    segmentSpeedKmh,
    overallAvgSpeedKmh,
    learnedOverallAvgSpeedKmh,
    totalDistanceKm: trip.km,
    depMin: trip.d[0],
    arrMin: trip.a[trip.a.length - 1],
    amenities,
    alerts: matchedAlerts,
    hasReplacementBus,
    isCurrentlyBus,
    learnedAdjustmentMin:
      Math.round((learnedPriorDelay + learnedEdges.totalAppliedDeltaMin) * 10) / 10,
    learnedSamples: Math.max(learnedPriorSamples, learnedEdges.minSpanSamples),
    timeline,
    trackCoords:
      options?.includeTrackCoords === false
        ? []
        : precomputedTrackCoords ?? buildTrainTrackCoords(bundle, railSegments, trip.s),
    nextActiveDates: activeToday ? [] : getNextActiveDates(trip, dateStr, 14, 3),
  };
}

export interface ActiveMapTrain {
  tripIndex: number;
  trainNumber: string;
  category: TrainCategory;
  originName: string;
  destinationName: string;
  lat: number;
  lon: number;
  bearingDeg?: number | null;
  progressRatio: number;
  currentPositionLabel: string;
  lastStopName: string | null;
  lastStopLat: number | null;
  lastStopLon: number | null;
  lastStopTimeMin: number | null;
  confirmedLastStopName: string | null;
  confirmedLastStopLat: number | null;
  confirmedLastStopLon: number | null;
  confirmedLastStopTimeMin: number | null;
  confirmedLastStopDelayMin?: number | null;
  confirmedLastStopIsPassing?: boolean;
  nextStopName: string | null;
  nextStopTimeMin: number | null;
  delayMinutes: number | null;
  hasReplacementBus: boolean;
  isCurrentlyBus?: boolean;
  hasAlert: boolean;
  avgSpeedKmh: number;
  provenance: DataProvenance;
  isLiveConfirmed: boolean;
  isGpsLive?: boolean;
  departureNotConfirmed?: boolean;
  passengerGps?: PassengerGpsTelemetry | null;
  composition?: TrainComposition | null;
}

export function getAllActiveTrains(
  bundle: ScheduleBundle,
  dateStr: string,
  nowMin: number,
  alerts: ServiceAlert[] = [],
  liveByTrain?: Record<string, LiveTrainTelemetry>,
  railSegments?: RailSegmentsMap | null,
  learned?: LearnedProfilesBundle | null,
): ActiveMapTrain[] {
  // Deduplicate simultaneously active duplicate GTFS entries for the same train number
  // (e.g. HŽPP occasionally publishes both a partial-corridor copy and full trip for the same train),
  // always preferring the fuller route (more stops, then greater distance).
  const bestByTrainNum = new Map<string, { scoreStops: number; scoreKm: number; item: ActiveMapTrain }>();

  const scanServiceDate = (svcDate: string, effNowMin: number, overnightOnly: boolean) => {
    const { dateNum, weekdayBit } = parseDateStr(svcDate);
    for (let i = 0; i < bundle.trips.length; i++) {
      const trip = bundle.trips[i];
      if (!isTripActiveOnDate(trip, dateNum, weekdayBit)) continue;
      if (overnightOnly && trip.a[trip.a.length - 1] < 1440) continue;
      const live = liveByTrain?.[trip.n];
      // Wide coarse window handles early arrivals (-30m) and large delays (+180m);
      // computeTrainSnapshot enforces the exact active window from cumulative per-stop times.
      const start = trip.d[0] - 30;
      const end = trip.a[trip.a.length - 1] + Math.max(0, live?.delayMinutes ?? 0) + 180;
      if (effNowMin < start || effNowMin > end) continue;

      const snap = computeTrainSnapshot(
        bundle,
        i,
        svcDate,
        effNowMin,
        true,
        alerts,
        live,
        railSegments,
        { includeTrackCoords: false, learned },
      );
      if (snap.runState !== 'running') continue;

      const prev = bestByTrainNum.get(snap.trainNumber);
      if (
        prev &&
        (prev.scoreStops > trip.s.length ||
          (prev.scoreStops === trip.s.length && prev.scoreKm >= trip.km))
      ) {
        continue;
      }

      bestByTrainNum.set(snap.trainNumber, {
        scoreStops: trip.s.length,
        scoreKm: trip.km,
        item: {
          tripIndex: i,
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
          confirmedLastStopDelayMin: snap.confirmedLastStopDelayMin,
          confirmedLastStopIsPassing: snap.confirmedLastStopIsPassing,
          nextStopName: snap.nextStopName,
          nextStopTimeMin: snap.nextStopTimeMin,
          delayMinutes: snap.delayMinutes,
          hasReplacementBus: snap.hasReplacementBus,
          isCurrentlyBus: snap.isCurrentlyBus,
          hasAlert: snap.alerts.length > 0,
          avgSpeedKmh: snap.overallAvgSpeedKmh,
          provenance: snap.provenance,
          isLiveConfirmed: snap.isLiveConfirmed,
          isGpsLive: snap.isGpsLive,
          departureNotConfirmed: snap.departureNotConfirmed,
          passengerGps: snap.passengerGps,
          composition: snap.composition,
        },
      });
    }
  };

  if (nowMin < 780) {
    scanServiceDate(addDaysToDateStr(dateStr, -1), nowMin + 1440, true);
  }
  scanServiceDate(dateStr, nowMin, false);
  return Array.from(bestByTrainNum.values(), (entry) => entry.item);
}

export interface NearestStopResult {
  stopIdx: number;
  stop: StopRecord;
  distanceKm: number;
}

export function findNearestStops(
  stops: StopRecord[],
  lat: number,
  lon: number,
  limit = 5,
): NearestStopResult[] {
  return stops
    .map((stop, stopIdx) => ({
      stopIdx,
      stop,
      distanceKm: Math.round(haversineKm(lat, lon, stop.lat, stop.lon) * 10) / 10,
    }))
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, limit);
}

export interface StationBoardRow {
  tripIndex: number;
  trainNumber: string;
  category: TrainCategory;
  timeMin: number;
  estimatedTimeMin: number;
  counterpartStopName: string;
  routeName: string;
  lowFloor: boolean;
  bikesAllowed: boolean;
  hasReplacementBus: boolean;
  hasAlert: boolean;
  delayMinutes: number | null;
  isLiveConfirmed: boolean;
  confirmedStopName: string | null;
  compositionUnit: string | null;
  runState: TrainRunState;
}

export function getStationBoard(
  bundle: ScheduleBundle,
  stopIdx: number,
  dateStr: string,
  nowMin: number,
  alerts: ServiceAlert[] = [],
  liveByTrain?: Record<string, LiveTrainTelemetry>,
): { departures: StationBoardRow[]; arrivals: StationBoardRow[] } {
  const departures: StationBoardRow[] = [];
  const arrivals: StationBoardRow[] = [];

  const collectBoardForDate = (svcDate: string, effNowMin: number, overnightShiftMin: number) => {
    const { dateNum, weekdayBit } = parseDateStr(svcDate);
    for (let i = 0; i < bundle.trips.length; i++) {
      const trip = bundle.trips[i];
      if (!isTripActiveOnDate(trip, dateNum, weekdayBit)) continue;
      if (overnightShiftMin > 0 && trip.a[trip.a.length - 1] < 1440) continue;
      const pos = trip.s.indexOf(stopIdx);
      if (pos === -1) continue;

      const rawDep = trip.d[pos];
      const rawArr = trip.a[pos];
      // Overnight pass from yesterday: only include stops that occur on today's calendar day (>= 1440)
      if (overnightShiftMin > 0 && rawDep < 1440 && rawArr < 1440) continue;

      const category = classifyTrainCategory(trip.n);
      const matchedAlerts = getCachedMatchedAlertsForFullTrip(
        bundle,
        i,
        trip,
        alerts,
        svcDate,
      );
      const hasReplacementBus = matchedAlerts.some((a) =>
        isAlertReplacementBusForTrain(a, trip.n),
      );
      const noticeDelay = matchedAlerts.reduce(
        (max, a) => Math.max(max, getAlertDelayMinutesForTrain(a, trip.n) ?? 0),
        0,
      );

      const live = liveByTrain?.[trip.n] ?? null;
      let depEstMin = rawDep + noticeDelay;
      let arrEstMin = rawArr + noticeDelay;
      let depDelay: number | null = noticeDelay > 0 ? noticeDelay : null;
      let arrDelay: number | null = noticeDelay > 0 ? noticeDelay : null;
      let isLiveConfirmed = false;
      let confirmedStopName: string | null = null;
      let compositionUnit: string | null = live?.composition?.unitCode ?? null;
      let lowFloor = trip.w === 1;
      let runState: TrainRunState;

      if (live) {
        const snap = computeTrainSnapshot(
          bundle,
          i,
          svcDate,
          effNowMin,
          true,
          alerts,
          live,
          null,
          { includeTrackCoords: false },
        );
        const entry = snap.timeline[pos];
        if (entry) {
          depEstMin = Math.round(entry.estimatedDepMin);
          arrEstMin = Math.round(entry.estimatedArrMin);
          const computedDepDelay = Math.round(entry.estimatedDepMin - entry.scheduledDepMin);
          const computedArrDelay = Math.round(entry.estimatedArrMin - entry.scheduledArrMin);
          depDelay = snap.isLiveConfirmed
            ? computedDepDelay
            : noticeDelay > 0
              ? noticeDelay
              : null;
          arrDelay = snap.isLiveConfirmed
            ? computedArrDelay
            : noticeDelay > 0
              ? noticeDelay
              : null;
        }
        isLiveConfirmed = snap.isLiveConfirmed;
        confirmedStopName = snap.confirmedLastStopName;
        compositionUnit = snap.composition?.unitCode ?? compositionUnit;
        lowFloor = snap.amenities.lowFloorConfirmed;
        runState = snap.runState;
      } else {
        const startMin = trip.d[0];
        const endMin = trip.a[trip.a.length - 1] + noticeDelay;
        runState = effNowMin < startMin ? 'upcoming' : effNowMin > endMin ? 'finished' : 'running';
      }

      if (pos < trip.s.length - 1 && (overnightShiftMin === 0 || rawDep >= 1440)) {
        departures.push({
          tripIndex: i,
          trainNumber: trip.n,
          category,
          timeMin: rawDep - overnightShiftMin,
          estimatedTimeMin: depEstMin - overnightShiftMin,
          counterpartStopName: bundle.stops[trip.s[trip.s.length - 1]]?.name ?? '',
          routeName: bundle.routes[trip.r]?.name ?? '',
          lowFloor,
          bikesAllowed: trip.b === 1,
          hasReplacementBus,
          hasAlert: matchedAlerts.length > 0,
          delayMinutes: depDelay,
          isLiveConfirmed,
          confirmedStopName,
          compositionUnit,
          runState,
        });
      }
      if (pos > 0 && (overnightShiftMin === 0 || rawArr >= 1440)) {
        arrivals.push({
          tripIndex: i,
          trainNumber: trip.n,
          category,
          timeMin: rawArr - overnightShiftMin,
          estimatedTimeMin: arrEstMin - overnightShiftMin,
          counterpartStopName: bundle.stops[trip.s[0]]?.name ?? '',
          routeName: bundle.routes[trip.r]?.name ?? '',
          lowFloor,
          bikesAllowed: trip.b === 1,
          hasReplacementBus,
          hasAlert: matchedAlerts.length > 0,
          delayMinutes: arrDelay,
          isLiveConfirmed,
          confirmedStopName,
          compositionUnit,
          runState,
        });
      }
    }
  };

  // Include post-midnight legs of yesterday's overnight trains on today's morning station board
  collectBoardForDate(addDaysToDateStr(dateStr, -1), nowMin + 1440, 1440);
  collectBoardForDate(dateStr, nowMin, 0);

  const dedupeBoardRows = (rows: StationBoardRow[]): StationBoardRow[] => {
    const out: StationBoardRow[] = [];
    for (const row of rows) {
      const candTrip = bundle.trips[row.tripIndex];
      const existingIdx = out.findIndex(
        (r) => r.trainNumber === row.trainNumber && Math.abs(r.timeMin - row.timeMin) <= 30,
      );
      if (existingIdx < 0) {
        out.push(row);
      } else {
        const prevTrip = bundle.trips[out[existingIdx].tripIndex];
        if (
          candTrip &&
          prevTrip &&
          (candTrip.s.length > prevTrip.s.length ||
            (candTrip.s.length === prevTrip.s.length && candTrip.km > prevTrip.km))
        ) {
          out[existingIdx] = row;
        }
      }
    }
    return out;
  };

  const cleanDepartures = dedupeBoardRows(departures).sort((a, b) => a.timeMin - b.timeMin);
  const cleanArrivals = dedupeBoardRows(arrivals).sort((a, b) => a.timeMin - b.timeMin);
  return { departures: cleanDepartures, arrivals: cleanArrivals };
}
