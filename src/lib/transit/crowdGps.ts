import { matchHzppStationToStop } from '../realtime/hzppLive';
import { addDaysToDateStr } from './calendar';
import {
  buildTrainTrackCoords,
  computeBearingDeg,
  type RailSegmentsMap,
} from './geometry';
import {
  findTripForTrainOnDate,
  type ActiveMapTrain,
} from './position';
import { haversineKm } from './raptor';
import type {
  LiveTrainTelemetry,
  PassengerGpsTelemetry,
  ScheduleBundle,
} from './types';

export const PASSENGER_GPS_MAX_ACCURACY_M = 120;
export const PASSENGER_GPS_MAX_TRACK_DIST_M = 250;
export const PASSENGER_GPS_MAX_SPEED_KMH = 175;
export const PASSENGER_GPS_TTL_SEC = 180; // 3 minutes

export type PassengerGpsRejectReason =
  | 'invalid_coords'
  | 'coarse_accuracy'
  | 'implausible_speed'
  | 'train_not_running'
  | 'off_track'
  | 'wrong_direction'
  | 'out_of_corridor_window';

export interface PolylineProjection {
  lat: number;
  lon: number;
  distMeters: number;
  alongFrac: number;
  alongKm: number;
  totalKm: number;
  segmentBearingDeg: number | null;
}

export interface RawPassengerPing {
  trainNumber: string;
  lat: number;
  lon: number;
  accuracyM?: number | null;
  speedKmh?: number | null;
  headingDeg?: number | null;
}

export interface ValidatedPassengerPing {
  ok: true;
  serviceDate: string;
  trainNumber: string;
  snappedLat: number;
  snappedLon: number;
  alongFrac: number;
  alongKm: number;
  distMeters: number;
  speedKmh: number | null;
  accuracyM: number | null;
}

export interface RejectedPassengerPing {
  ok: false;
  reason: PassengerGpsRejectReason;
  distMeters?: number;
}

export type PassengerPingValidationResult = ValidatedPassengerPing | RejectedPassengerPing;

export interface StoredPassengerPing {
  sessionHash: string;
  snappedLat: number;
  snappedLon: number;
  alongFrac: number;
  speedKmh: number | null;
  updatedAt: string;
}

export interface LikelyOnboardCandidate {
  train: ActiveMapTrain;
  distToTrackM: number;
  distToTrainKm: number;
  headingDiffDeg: number | null;
  headingAligned: boolean | null;
  confidence: 'high' | 'medium';
  score: number;
}

export function angularDiffDeg(a: number, b: number): number {
  const diff = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return diff;
}

/**
 * Projects `(lat, lon)` onto a `[lon, lat][]` rail polyline, returning snapped coordinates,
 * perpendicular distance in meters, cumulative distance along the polyline (`alongKm`, `alongFrac`),
 * and the forward compass bearing of the matched track segment.
 */
export function projectPointOntoPolyline(
  lat: number,
  lon: number,
  polyline: [number, number][],
): PolylineProjection {
  if (polyline.length === 0) {
    return {
      lat,
      lon,
      distMeters: Infinity,
      alongFrac: 0,
      alongKm: 0,
      totalKm: 0,
      segmentBearingDeg: null,
    };
  }

  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos((lat * Math.PI) / 180);

  if (polyline.length === 1) {
    const [pLon, pLat] = polyline[0];
    const dist = Math.hypot((pLon - lon) * mPerDegLon, (pLat - lat) * mPerDegLat);
    return {
      lat: pLat,
      lon: pLon,
      distMeters: Math.round(dist),
      alongFrac: 0,
      alongKm: 0,
      totalKm: 0,
      segmentBearingDeg: null,
    };
  }

  // Precompute cumulative distance in km along the polyline
  const cumKm: number[] = [0];
  for (let i = 1; i < polyline.length; i++) {
    const [lonA, latA] = polyline[i - 1];
    const [lonB, latB] = polyline[i];
    cumKm.push(cumKm[i - 1] + haversineKm(latA, lonA, latB, lonB));
  }
  const totalKm = cumKm[cumKm.length - 1];

  let bestDist = Infinity;
  let bestLat = lat;
  let bestLon = lon;
  let bestAlongKm = 0;
  let bestBearing: number | null = null;

  for (let i = 1; i < polyline.length; i++) {
    const [aLon, aLat] = polyline[i - 1];
    const [bLon, bLat] = polyline[i];
    const ax = (aLon - lon) * mPerDegLon;
    const ay = (aLat - lat) * mPerDegLat;
    const bx = (bLon - lon) * mPerDegLon;
    const by = (bLat - lat) * mPerDegLat;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq)) : 0;
    const projX = ax + t * dx;
    const projY = ay + t * dy;
    const dist = Math.hypot(projX, projY);
    if (dist < bestDist) {
      bestDist = dist;
      bestLon = aLon + (bLon - aLon) * t;
      bestLat = aLat + (bLat - aLat) * t;
      const segKm = cumKm[i] - cumKm[i - 1];
      bestAlongKm = cumKm[i - 1] + segKm * t;
      bestBearing = computeBearingDeg(aLon, aLat, bLon, bLat);
    }
  }

  return {
    lat: Number(bestLat.toFixed(6)),
    lon: Number(bestLon.toFixed(6)),
    distMeters: Math.round(bestDist),
    alongFrac: totalKm > 1e-6 ? Math.max(0, Math.min(1, bestAlongKm / totalKm)) : 0,
    alongKm: Number(bestAlongKm.toFixed(3)),
    totalKm: Number(totalKm.toFixed(3)),
    segmentBearingDeg: bestBearing,
  };
}

function resolveActiveTripForPing(
  bundle: ScheduleBundle,
  trainNumber: string,
  dateStr: string,
  nowMin: number,
): { serviceDate: string; tripIndex: number; effNowMin: number } | null {
  const prevDateStr = addDaysToDateStr(dateStr, -1);
  if (nowMin < 780) {
    const prevM = findTripForTrainOnDate(bundle, trainNumber, prevDateStr);
    if (
      prevM &&
      prevM.activeToday &&
      prevM.trip.a[prevM.trip.a.length - 1] >= 1440 &&
      nowMin + 1440 <= prevM.trip.a[prevM.trip.a.length - 1] + 240
    ) {
      const todayM = findTripForTrainOnDate(bundle, trainNumber, dateStr);
      const todayStart = todayM?.activeToday ? todayM.trip.d[0] : Infinity;
      if (nowMin < todayStart - 20) {
        return { serviceDate: prevDateStr, tripIndex: prevM.tripIndex, effNowMin: nowMin + 1440 };
      }
    }
  }

  const m = findTripForTrainOnDate(bundle, trainNumber, dateStr);
  if (!m || !m.activeToday) return null;
  const startMin = m.trip.d[0];
  const endMin = m.trip.a[m.trip.a.length - 1];
  if (nowMin < startMin - 20 || nowMin > endMin + 240) return null;
  return { serviceDate: dateStr, tripIndex: m.tripIndex, effNowMin: nowMin };
}

/**
 * Validates an anonymous passenger GPS ping against the train's actual rail corridor,
 * heading direction, GPS accuracy, and official HŽPP / timetable window.
 *
 * Designed as the strict anti-spoof / anti-teleport boundary (runs server-side in the Worker
 * before any coordinate is stored or shown to other passengers).
 */
export function validateAndSnapPassengerPing(
  bundle: ScheduleBundle,
  railSegments: RailSegmentsMap | null,
  ping: RawPassengerPing,
  dateStr: string,
  nowMin: number,
  officialLive?: LiveTrainTelemetry | null,
): PassengerPingValidationResult {
  const trainNumber = ping.trainNumber.trim();
  if (
    !trainNumber ||
    !Number.isFinite(ping.lat) ||
    !Number.isFinite(ping.lon) ||
    ping.lat < 42.0 ||
    ping.lat > 47.0 ||
    ping.lon < 13.0 ||
    ping.lon > 19.8
  ) {
    return { ok: false, reason: 'invalid_coords' };
  }

  if (
    typeof ping.accuracyM === 'number' &&
    Number.isFinite(ping.accuracyM) &&
    ping.accuracyM > PASSENGER_GPS_MAX_ACCURACY_M
  ) {
    return { ok: false, reason: 'coarse_accuracy' };
  }

  const cleanSpeed =
    typeof ping.speedKmh === 'number' && Number.isFinite(ping.speedKmh)
      ? Math.round(ping.speedKmh)
      : null;
  if (cleanSpeed !== null && (cleanSpeed < 0 || cleanSpeed > PASSENGER_GPS_MAX_SPEED_KMH)) {
    return { ok: false, reason: 'implausible_speed' };
  }

  const active = resolveActiveTripForPing(bundle, trainNumber, dateStr, nowMin);
  if (!active) {
    return { ok: false, reason: 'train_not_running' };
  }

  const trip = bundle.trips[active.tripIndex];
  const polyline = buildTrainTrackCoords(bundle, railSegments, trip.s);
  const proj = projectPointOntoPolyline(ping.lat, ping.lon, polyline);

  if (proj.distMeters > PASSENGER_GPS_MAX_TRACK_DIST_M) {
    return { ok: false, reason: 'off_track', distMeters: proj.distMeters };
  }

  // Heading sanity check when clearly moving (>= 15 km/h): reject passengers moving in the
  // opposite direction on the same single/double track (e.g. opposing train at a crossing).
  if (
    cleanSpeed !== null &&
    cleanSpeed >= 15 &&
    typeof ping.headingDeg === 'number' &&
    Number.isFinite(ping.headingDeg) &&
    proj.segmentBearingDeg !== null
  ) {
    const diff = angularDiffDeg(ping.headingDeg, proj.segmentBearingDeg);
    if (diff > 75) {
      return { ok: false, reason: 'wrong_direction', distMeters: proj.distMeters };
    }
  }

  // Corridor consistency check against official HŽPP confirmation (or timetable progress)
  // so no ping can ever teleport a train backwards behind a confirmed station or 50 km ahead.
  if (proj.totalKm > 2) {
    let anchorAlongKm: number | null = null;
    let maxBehindKm = 3.0;
    let maxAheadKm = 40.0;

    if (officialLive?.confirmedStopName) {
      const matched = matchHzppStationToStop(officialLive.confirmedStopName, bundle, trip.s);
      if (matched) {
        const stopProj = projectPointOntoPolyline(matched.lat, matched.lon, polyline);
        anchorAlongKm = stopProj.alongKm;
        // Allow up to 3 km behind station center (yard/approach) and up to 35 km ahead (e.g. express
        // spans or delayed HŽPP station polling).
        maxBehindKm = 3.0;
        maxAheadKm = 35.0;
      }
    }

    if (anchorAlongKm === null) {
      const delayMin = typeof officialLive?.delayMinutes === 'number' ? officialLive.delayMinutes : 0;
      const startMin = trip.d[0] + delayMin;
      const endMin = trip.a[trip.a.length - 1] + delayMin;
      const frac = Math.max(
        0,
        Math.min(1, (active.effNowMin - startMin) / Math.max(1, endMin - startMin)),
      );
      anchorAlongKm = frac * proj.totalKm;
      maxBehindKm = 35.0;
      maxAheadKm = 35.0;
    }

    const deltaKm = proj.alongKm - anchorAlongKm;
    if (deltaKm < -maxBehindKm || deltaKm > maxAheadKm) {
      return { ok: false, reason: 'out_of_corridor_window', distMeters: proj.distMeters };
    }
  }

  return {
    ok: true,
    serviceDate: active.serviceDate,
    trainNumber,
    snappedLat: proj.lat,
    snappedLon: proj.lon,
    alongFrac: Number(proj.alongFrac.toFixed(5)),
    alongKm: proj.alongKm,
    distMeters: proj.distMeters,
    speedKmh: cleanSpeed,
    accuracyM:
      typeof ping.accuracyM === 'number' && Number.isFinite(ping.accuracyM)
        ? Math.round(ping.accuracyM)
        : null,
  };
}

/**
 * Aggregates one or more active anonymous passenger pings for the same train using spatial
 * cluster-consensus along the rail track:
 * - Pings within 2.5 km (or <= 3.5% track progress) form a rider cluster.
 * - Majority cluster wins (e.g. 2 riders staying on the train beat 1 rider who alighted at a
 *   station or 1 outlier/troll — and excluded outliers are NOT counted in `contributorCount`).
 * - On a 1-vs-1 split (1 stayed on the moving train, 1 alighted and is standing at a station),
 *   a moving cluster (>= 10 km/h) beats a stationary cluster (<= 2 km/h); if tied on motion,
 *   the further-forward / fresher cluster along the route wins.
 */
export function aggregatePassengerPings(
  pings: StoredPassengerPing[],
  nowMs = Date.now(),
): PassengerGpsTelemetry | null {
  const maxAgeMs = PASSENGER_GPS_TTL_SEC * 1000;
  const fresh = pings.filter((p) => {
    const ts = Date.parse(p.updatedAt);
    return !Number.isNaN(ts) && nowMs - ts <= maxAgeMs && nowMs - ts >= -60_000;
  });
  if (fresh.length === 0) return null;

  const sortedByAlong = [...fresh].sort((a, b) => a.alongFrac - b.alongFrac);

  // Build spatial clusters along the rail corridor
  const clusters: StoredPassengerPing[][] = [];
  for (const p of sortedByAlong) {
    let placed = false;
    for (const cluster of clusters) {
      const anchor = cluster[cluster.length - 1];
      const fracGap = Math.abs(p.alongFrac - anchor.alongFrac);
      const kmGap = haversineKm(p.snappedLat, p.snappedLon, anchor.snappedLat, anchor.snappedLon);
      if (kmGap <= 2.5 || fracGap <= 0.035) {
        cluster.push(p);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push([p]);
  }

  // Rank clusters:
  // 1) Strictly larger cluster (majority consensus) wins
  // 2) Tie-breaker: moving (>= 10 km/h) beats stationary (<= 2 km/h) — resolves alighted rider
  // 3) Tie-breaker: further forward along the route (`medianAlongFrac`)
  // 4) Tie-breaker: freshest timestamp
  const scoredClusters = clusters.map((cluster) => {
    const medianItem = cluster[Math.floor(cluster.length / 2)];
    const maxSpeed = cluster.reduce(
      (mx, p) => (typeof p.speedKmh === 'number' && Number.isFinite(p.speedKmh) ? Math.max(mx, p.speedKmh) : mx),
      -1,
    );
    const isMoving = maxSpeed >= 10 ? 1 : maxSpeed >= 0 && maxSpeed <= 2 ? -1 : 0;
    const freshestMs = cluster.reduce((mx, p) => Math.max(mx, Date.parse(p.updatedAt) || 0), 0);
    return { cluster, medianItem, isMoving, freshestMs };
  });

  scoredClusters.sort((a, b) => {
    if (b.cluster.length !== a.cluster.length) return b.cluster.length - a.cluster.length;
    if (b.isMoving !== a.isMoving) return b.isMoving - a.isMoving;
    if (Math.abs(b.medianItem.alongFrac - a.medianItem.alongFrac) > 0.005) {
      return b.medianItem.alongFrac - a.medianItem.alongFrac;
    }
    return b.freshestMs - a.freshestMs;
  });

  const winning = scoredClusters[0].cluster;
  const chosen = winning[Math.floor(winning.length / 2)];

  const speeds = winning
    .map((p) => p.speedKmh)
    .filter((s): s is number => typeof s === 'number' && Number.isFinite(s) && s >= 0)
    .sort((a, b) => a - b);
  const medianSpeed = speeds.length > 0 ? Math.round(speeds[Math.floor(speeds.length / 2)]) : null;

  let freshestIso = chosen.updatedAt;
  let freshestMs = Date.parse(chosen.updatedAt);
  for (const p of winning) {
    const ts = Date.parse(p.updatedAt);
    if (ts > freshestMs) {
      freshestMs = ts;
      freshestIso = p.updatedAt;
    }
  }

  return {
    lat: chosen.snappedLat,
    lon: chosen.snappedLon,
    alongFrac: chosen.alongFrac,
    speedKmh: medianSpeed,
    updatedAt: freshestIso,
    contributorCount: winning.length,
  };
}

/**
 * Pure client-side onboard detector: given the user's current GPS position (and optional heading/speed),
 * ranks the active trains the user can physically be aboard right now — strictly requiring proximity
 * to BOTH the train's actual rail corridor AND its current live/estimated position so distant or
 * wrong-route trains are never suggested.
 */
export function detectLikelyOnboardTrains(
  bundle: ScheduleBundle | null,
  railSegments: RailSegmentsMap | null,
  activeTrains: ActiveMapTrain[],
  userLat: number,
  userLon: number,
  options?: {
    accuracyM?: number | null;
    headingDeg?: number | null;
    speedKmh?: number | null;
    maxResults?: number;
  },
): LikelyOnboardCandidate[] {
  if (!bundle || activeTrains.length === 0) return [];
  if (!Number.isFinite(userLat) || !Number.isFinite(userLon)) return [];

  const accuracyM = options?.accuracyM ?? null;
  const maxTrackM = accuracyM !== null && accuracyM > 200 ? 2500 : 1200;
  const maxTrainDistKm = 22;
  const headingDeg =
    typeof options?.headingDeg === 'number' && Number.isFinite(options.headingDeg)
      ? options.headingDeg
      : null;
  const movingFast = typeof options?.speedKmh === 'number' && options.speedKmh >= 15;

  const candidates: LikelyOnboardCandidate[] = [];

  for (const train of activeTrains) {
    // Cheap bounding filter first: skip any train > 22 km from user
    const distToTrainKm = haversineKm(userLat, userLon, train.lat, train.lon);
    if (distToTrainKm > maxTrainDistKm) continue;

    const trip = bundle.trips[train.tripIndex];
    if (!trip) continue;
    const polyline = buildTrainTrackCoords(bundle, railSegments, trip.s);
    const proj = projectPointOntoPolyline(userLat, userLon, polyline);
    if (proj.distMeters > maxTrackM) continue;

    let headingDiffDeg: number | null = null;
    let headingAligned: boolean | null = null;
    if (headingDeg !== null && proj.segmentBearingDeg !== null) {
      headingDiffDeg = Math.round(angularDiffDeg(headingDeg, proj.segmentBearingDeg));
      headingAligned = headingDiffDeg <= 75;
      // If user is clearly moving fast in the OPPOSITE direction (> 115 deg), skip opposing train
      if (movingFast && headingDiffDeg > 115) continue;
    }

    // Score: lower distance to track & train position is better; strong bonus for matching heading
    const trackScore = Math.max(0, 100 - proj.distMeters / 10);
    const trainDistScore = Math.max(0, 80 - distToTrainKm * 4);
    const headingBonus = headingAligned === true ? 45 : headingAligned === false ? -45 : 0;
    const liveBonus = train.isLiveConfirmed ? 10 : 0;
    const score = trackScore + trainDistScore + headingBonus + liveBonus;

    const confidence: 'high' | 'medium' =
      proj.distMeters <= 350 && distToTrainKm <= 8 && headingAligned !== false
        ? 'high'
        : 'medium';

    candidates.push({
      train,
      distToTrackM: proj.distMeters,
      distToTrainKm: Number(distToTrainKm.toFixed(1)),
      headingDiffDeg,
      headingAligned,
      confidence,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, options?.maxResults ?? 3);
}
