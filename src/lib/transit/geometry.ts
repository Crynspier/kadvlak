import { getAlertSummaryForTrain, isAlertReplacementBusForTrain } from '../alerts/alertMatcher';
import { normalizeCroatianText } from './calendar';
import type { BusBoardingPoint, ScheduleBundle, ServiceAlert } from './types';

export type RailSegmentsMap = Record<string, [number, number][]>;

export function getSegmentCoords(
  bundle: ScheduleBundle,
  segments: RailSegmentsMap | null | undefined,
  fromIdx: number,
  toIdx: number,
): [number, number][] {
  const sA = bundle.stops[fromIdx];
  const sB = bundle.stops[toIdx];
  if (!sA || !sB) return [];

  if (segments) {
    const a = Math.min(fromIdx, toIdx);
    const b = Math.max(fromIdx, toIdx);
    const hit = segments[`${a}-${b}`];
    if (hit && hit.length >= 2) {
      return fromIdx < toIdx ? hit : [...hit].reverse();
    }
  }
  return [
    [sA.lon, sA.lat],
    [sB.lon, sB.lat],
  ];
}

export function buildTrainTrackCoords(
  bundle: ScheduleBundle,
  segments: RailSegmentsMap | null | undefined,
  stopIndices: number[],
): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 1; i < stopIndices.length; i++) {
    const seg = getSegmentCoords(bundle, segments, stopIndices[i - 1], stopIndices[i]);
    for (let j = 0; j < seg.length; j++) {
      if (out.length > 0 && j === 0) {
        const prev = out[out.length - 1];
        if (prev[0] === seg[0][0] && prev[1] === seg[0][1]) continue;
      }
      out.push(seg[j]);
    }
  }
  return out;
}

/**
 * Computes true compass bearing in degrees (0 = North, 90 = East, 180 = South, 270 = West)
 * between two WGS84 points. Returns null when points are virtually identical.
 */
export function computeBearingDeg(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number | null {
  const cosLat = Math.cos((((lat1 + lat2) * 0.5) * Math.PI) / 180);
  const dLon = (lon2 - lon1) * cosLat;
  const dLat = lat2 - lat1;
  if (Math.hypot(dLon, dLat) < 1e-6) return null;
  return Math.round((((Math.atan2(dLon, dLat) * 180) / Math.PI) + 360) % 360);
}

/**
 * Interpolates a [lon, lat] position and compass bearing at fraction `frac` (0..1) along a curved polyline.
 */
export function interpolateAlongPolyline(
  coords: [number, number][],
  frac: number,
): { lon: number; lat: number; bearingDeg: number | null } {
  if (coords.length === 0) return { lon: 16.0, lat: 45.8, bearingDeg: null };
  if (coords.length === 1) return { lon: coords[0][0], lat: coords[0][1], bearingDeg: null };
  if (frac <= 0) {
    const b = computeBearingDeg(coords[0][0], coords[0][1], coords[1][0], coords[1][1]);
    return { lon: coords[0][0], lat: coords[0][1], bearingDeg: b };
  }
  if (frac >= 1) {
    const prev = coords[coords.length - 2];
    const last = coords[coords.length - 1];
    const b = computeBearingDeg(prev[0], prev[1], last[0], last[1]);
    return { lon: last[0], lat: last[1], bearingDeg: b };
  }

  let total = 0;
  const lengths: number[] = [];
  for (let i = 1; i < coords.length; i++) {
    const midLat = (coords[i - 1][1] + coords[i][1]) * 0.5;
    const cosLat = Math.cos((midLat * Math.PI) / 180);
    const d = Math.hypot((coords[i][0] - coords[i - 1][0]) * cosLat, coords[i][1] - coords[i - 1][1]);
    lengths.push(d);
    total += d;
  }
  if (total === 0) return { lon: coords[0][0], lat: coords[0][1], bearingDeg: null };

  const target = total * frac;
  let acc = 0;
  for (let i = 0; i < lengths.length; i++) {
    const segLen = lengths[i];
    if (acc + segLen >= target) {
      const localFrac = segLen > 0 ? (target - acc) / segLen : 0;
      const p1 = coords[i];
      const p2 = coords[i + 1];
      const lon = p1[0] + (p2[0] - p1[0]) * localFrac;
      const lat = p1[1] + (p2[1] - p1[1]) * localFrac;
      const b =
        computeBearingDeg(p1[0], p1[1], p2[0], p2[1]) ??
        computeBearingDeg(
          coords[0][0],
          coords[0][1],
          coords[coords.length - 1][0],
          coords[coords.length - 1][1],
        );
      return { lon, lat, bearingDeg: b };
    }
    acc += segLen;
  }
  const prev = coords[coords.length - 2];
  const last = coords[coords.length - 1];
  return {
    lon: last[0],
    lat: last[1],
    bearingDeg: computeBearingDeg(prev[0], prev[1], last[0], last[1]),
  };
}

/**
 * Projects a raw GPS (lat, lon) onto the nearest point on a `[lon, lat][]` rail polyline.
 * Prevents GPS drift off-track while ignoring wildly out-of-corridor points (> maxSnapMeters).
 */
export function snapGpsToTrack(
  lat: number,
  lon: number,
  polyline: [number, number][],
  maxSnapMeters = 280,
): { lat: number; lon: number; distMeters: number; snapped: boolean } {
  if (polyline.length === 0) {
    return { lat, lon, distMeters: Infinity, snapped: false };
  }
  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos((lat * Math.PI) / 180);

  if (polyline.length === 1) {
    const [pLon, pLat] = polyline[0];
    const dist = Math.hypot((pLon - lon) * mPerDegLon, (pLat - lat) * mPerDegLat);
    return dist <= maxSnapMeters
      ? { lat: pLat, lon: pLon, distMeters: Math.round(dist), snapped: true }
      : { lat, lon, distMeters: Math.round(dist), snapped: false };
  }

  let bestDist = Infinity;
  let bestLat = lat;
  let bestLon = lon;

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
    }
  }

  if (bestDist <= maxSnapMeters) {
    return { lat: bestLat, lon: bestLon, distMeters: Math.round(bestDist), snapped: true };
  }
  return { lat, lon, distMeters: Math.round(bestDist), snapped: false };
}

/**
 * Slices a curved `[lon, lat][]` polyline forward from the nearest projection of `(lat, lon)`
 * to the end of the polyline. Used so an approaching connecting train visually "eats" its
 * remaining approach track all the way into the transfer station.
 * Returns `[]` once the point is within `arriveToleranceMeters` of the destination vertex.
 */
export function slicePolylineFromPoint(
  polyline: [number, number][],
  lat: number,
  lon: number,
  arriveToleranceMeters = 50,
): [number, number][] {
  if (polyline.length < 2) return [];

  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos((lat * Math.PI) / 180);

  let bestDist = Infinity;
  let bestSegEndIdx = 1;
  let bestLon = polyline[0][0];
  let bestLat = polyline[0][1];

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
    const dist = Math.hypot(ax + t * dx, ay + t * dy);
    if (dist < bestDist) {
      bestDist = dist;
      bestSegEndIdx = i;
      bestLon = aLon + (bLon - aLon) * t;
      bestLat = aLat + (bLat - aLat) * t;
    }
  }

  const [endLon, endLat] = polyline[polyline.length - 1];
  const distToEnd = Math.hypot((endLon - bestLon) * mPerDegLon, (endLat - bestLat) * mPerDegLat);
  if (distToEnd <= arriveToleranceMeters) return [];

  const tail: [number, number][] = [[bestLon, bestLat]];
  for (let i = bestSegEndIdx; i < polyline.length; i++) {
    const pt = polyline[i];
    const prev = tail[tail.length - 1];
    if (Math.abs(pt[0] - prev[0]) > 1e-7 || Math.abs(pt[1] - prev[1]) > 1e-7) {
      tail.push(pt);
    }
  }
  return tail.length >= 2 ? tail : [];
}

/**
 * Slices an OSRM main-road bus polyline strictly between the first and last overlapping stops
 * of a specific train or journey leg, using exact precomputed stop anchors when available.
 */
export function sliceBusRoadToStops(
  bundle: ScheduleBundle,
  busCoords: [number, number][],
  overlapStopIndices: number[],
  busStopPoints?: BusBoardingPoint[],
): [number, number][] {
  if (overlapStopIndices.length < 2 || busCoords.length < 2) return [];
  const first = bundle.stops[overlapStopIndices[0]];
  const last = bundle.stops[overlapStopIndices[overlapStopIndices.length - 1]];
  if (!first || !last) return [];

  let bestA: number | null = null;
  let bestB: number | null = null;

  if (busStopPoints && busStopPoints.length > 0) {
    const anchorA = busStopPoints.find((p) => p.stopId === first.id);
    const anchorB = busStopPoints.find((p) => p.stopId === last.id);
    if (
      anchorA &&
      anchorB &&
      anchorA.routeIdx >= 0 &&
      anchorA.routeIdx < busCoords.length &&
      anchorB.routeIdx >= 0 &&
      anchorB.routeIdx < busCoords.length &&
      anchorA.routeIdx !== anchorB.routeIdx
    ) {
      bestA = anchorA.routeIdx;
      bestB = anchorB.routeIdx;
    }
  }

  if (bestA === null || bestB === null) {
    let minA = Infinity;
    let minB = Infinity;
    bestA = 0;
    bestB = busCoords.length - 1;
    for (let k = 0; k < busCoords.length; k++) {
      const [lon, lat] = busCoords[k];
      const dA = (lat - first.lat) ** 2 + (lon - first.lon) ** 2;
      if (dA < minA) {
        minA = dA;
        bestA = k;
      }
      const dB = (lat - last.lat) ** 2 + (lon - last.lon) ** 2;
      if (dB < minB) {
        minB = dB;
        bestB = k;
      }
    }
  }

  if (bestA === bestB) return [];
  return bestA < bestB
    ? busCoords.slice(bestA, bestB + 1)
    : busCoords.slice(bestB, bestA + 1).reverse();
}

/**
 * Splits a stop slice into:
 * - highlightLines: unaffected rail sections (Railway Blue), or muted when forceMuted=true
 * - busLines: main-road OSRM bus routes clipped strictly to this slice's overlap (Amber), or muted when forceMuted=true
 * - contextLines: closed railway sections under buses, or any out-of-scope approach/continuation
 * - busStopIds: set of stop IDs inside this slice served by replacement bus
 * - busBoardingPoints: exact per-stop bus boarding locations & HŽPP pickup notes for overlapping stops
 */
export function splitRailAndBusForSlice(
  bundle: ScheduleBundle,
  railSegments: RailSegmentsMap | null | undefined,
  stopSlice: number[],
  matchedAlerts: ServiceAlert[],
  forceMuted = false,
  trainNumber?: string | null,
): {
  highlightLines: [number, number][][];
  busLines: [number, number][][];
  contextLines: [number, number][][];
  busStopIds: Set<string>;
  busBoardingPoints: BusBoardingPoint[];
} {
  const highlightLines: [number, number][][] = [];
  const busLines: [number, number][][] = [];
  const contextLines: [number, number][][] = [];
  const busStopIds = new Set<string>();
  const busBoardingPoints: BusBoardingPoint[] = [];
  const seenBoardingStopIds = new Set<string>();

  if (stopSlice.length < 2) {
    return { highlightLines, busLines, contextLines, busStopIds, busBoardingPoints };
  }

  const sliceStopIdList = stopSlice.map((idx) => bundle.stops[idx]?.id ?? '');
  const coveredBusEdges = new Set<string>();

  const cleanTrainNum = trainNumber?.trim() || '';
  const handledInPass1 = new Set<string>();

  const applyPrecomputedBusRoute = (
    corridorStopIds: string[],
    busRouteCoords: [number, number][],
    busStopPoints?: BusBoardingPoint[],
  ) => {
    const alertSet = new Set(corridorStopIds);
    const overlapPositions: number[] = [];
    const overlapIndices: number[] = [];
    for (let i = 0; i < stopSlice.length; i++) {
      const sid = sliceStopIdList[i];
      if (alertSet.has(sid)) {
        overlapPositions.push(i);
        overlapIndices.push(stopSlice[i]);
      }
    }
    if (overlapIndices.length < 2) return;

    // Collect edges inside this slice covered by THIS route
    const alertEdges: string[] = [];
    for (let k = 1; k < overlapPositions.length; k++) {
      const pPrev = overlapPositions[k - 1];
      const pCurr = overlapPositions[k];
      if (pCurr === pPrev + 1) {
        alertEdges.push(`${sliceStopIdList[pPrev]}|${sliceStopIdList[pCurr]}`);
      }
    }
    // Skip if all overlapping edges are already covered by a more specific bus route
    if (alertEdges.length > 0 && alertEdges.every((ek) => coveredBusEdges.has(ek))) {
      return;
    }
    for (const ek of alertEdges) coveredBusEdges.add(ek);

    const overlapIdSet = new Set<string>();
    for (const idx of overlapIndices) {
      const sid = bundle.stops[idx]?.id ?? '';
      busStopIds.add(sid);
      overlapIdSet.add(sid);
    }

    if (!forceMuted && busStopPoints && busStopPoints.length > 0) {
      for (const bp of busStopPoints) {
        if (overlapIdSet.has(bp.stopId) && !seenBoardingStopIds.has(bp.stopId)) {
          seenBoardingStopIds.add(bp.stopId);
          busBoardingPoints.push(bp);
        }
      }
    }

    const clippedBus = sliceBusRoadToStops(
      bundle,
      busRouteCoords,
      overlapIndices,
      busStopPoints,
    );
    if (clippedBus.length >= 2) {
      if (forceMuted) contextLines.push(clippedBus);
      else busLines.push(clippedBus);
    }
  };

  // Pass 1: Replacement-bus alerts with precomputed OSRM road geometry & corridorStopIds
  // (both single-corridor works alerts AND multi-corridor dailyBusRoutes inside daily digests!)
  for (const a of matchedAlerts) {
    if (!isAlertReplacementBusForTrain(a, trainNumber)) continue;

    if (a.busRouteCoords && a.busRouteCoords.length >= 2 && a.corridorStopIds && a.corridorStopIds.length >= 2) {
      applyPrecomputedBusRoute(a.corridorStopIds, a.busRouteCoords, a.busStopPoints);
      handledInPass1.add(a.id);
    }

    if (a.dailyBusRoutes && a.dailyBusRoutes.length > 0) {
      for (const sub of a.dailyBusRoutes) {
        if (sub.busRouteCoords.length < 2 || sub.corridorStopIds.length < 2) continue;
        if (
          cleanTrainNum &&
          sub.trainNumbers.length > 0 &&
          !sub.trainNumbers.includes(cleanTrainNum)
        ) {
          continue;
        }
        applyPrecomputedBusRoute(sub.corridorStopIds, sub.busRouteCoords, sub.busStopPoints);
        handledInPass1.add(a.id);
      }
    }
  }

  // Pass 2: Replacement-bus alerts WITHOUT precomputed OSRM road geometry (e.g. HŽPP daily
  // digest bullets like "Zamjenski autobus: između kolodvora Čakovec i Macinec umjesto vlakova 3906...")
  // so bus-replaced services render in Amber instead of Railway Blue.
  for (const a of matchedAlerts) {
    if (!isAlertReplacementBusForTrain(a, trainNumber)) continue;
    if (handledInPass1.has(a.id)) continue;
    if (a.busRouteCoords && a.busRouteCoords.length >= 2 && a.corridorStopIds && a.corridorStopIds.length >= 2) {
      continue;
    }

    let startPos = 0;
    let endPos = stopSlice.length - 1;

    if (a.corridorStopIds && a.corridorStopIds.length >= 2) {
      const alertSet = new Set(a.corridorStopIds);
      const hits: number[] = [];
      for (let i = 0; i < stopSlice.length; i++) {
        if (alertSet.has(sliceStopIdList[i])) hits.push(i);
      }
      if (hits.length < 2) continue;
      startPos = hits[0];
      endPos = hits[hits.length - 1];
    } else {
      const relevantText = trainNumber ? getAlertSummaryForTrain(a, trainNumber) : a.summary;
      const textNorm = ` ${normalizeCroatianText(relevantText)} `;
      const mentionedPositions: number[] = [];
      for (let i = 0; i < stopSlice.length; i++) {
        const stName = bundle.stops[stopSlice[i]]?.name ?? '';
        const normName = normalizeCroatianText(stName);
        if (normName.length >= 3 && textNorm.includes(` ${normName} `)) {
          mentionedPositions.push(i);
        }
      }
      if (mentionedPositions.length >= 2) {
        startPos = mentionedPositions[0];
        endPos = mentionedPositions[mentionedPositions.length - 1];
      }
    }

    const spanEdges: string[] = [];
    for (let i = startPos + 1; i <= endPos; i++) {
      spanEdges.push(`${sliceStopIdList[i - 1]}|${sliceStopIdList[i]}`);
    }
    if (spanEdges.length === 0 || spanEdges.every((ek) => coveredBusEdges.has(ek))) {
      continue;
    }

    for (const ek of spanEdges) coveredBusEdges.add(ek);
    for (let i = startPos; i <= endPos; i++) {
      busStopIds.add(sliceStopIdList[i]);
    }

    const spanSlice = stopSlice.slice(startPos, endPos + 1);
    const fallbackBusCoords = buildTrainTrackCoords(bundle, railSegments, spanSlice);
    if (fallbackBusCoords.length >= 2) {
      if (forceMuted) contextLines.push(fallbackBusCoords);
      else busLines.push(fallbackBusCoords);
    }
  }

  // Split rail edges: bus-replaced edges go to muted contextLines, unaffected rail goes to highlightLines (unless forceMuted)
  if (forceMuted || coveredBusEdges.size === 0) {
    const coords = buildTrainTrackCoords(bundle, railSegments, stopSlice);
    if (coords.length >= 2) {
      if (forceMuted) contextLines.push(coords);
      else highlightLines.push(coords);
    }
    return { highlightLines, busLines, contextLines, busStopIds, busBoardingPoints };
  }

  let curRun: number[] = [stopSlice[0]];
  let curIsBus = coveredBusEdges.has(`${sliceStopIdList[0]}|${sliceStopIdList[1]}`);

  for (let i = 1; i < stopSlice.length; i++) {
    const edgeIsBus = coveredBusEdges.has(`${sliceStopIdList[i - 1]}|${sliceStopIdList[i]}`);
    if (edgeIsBus === curIsBus) {
      curRun.push(stopSlice[i]);
    } else {
      const coords = buildTrainTrackCoords(bundle, railSegments, curRun);
      if (coords.length >= 2) {
        if (curIsBus) contextLines.push(coords);
        else highlightLines.push(coords);
      }
      curRun = [stopSlice[i - 1], stopSlice[i]];
      curIsBus = edgeIsBus;
    }
  }
  const tailCoords = buildTrainTrackCoords(bundle, railSegments, curRun);
  if (tailCoords.length >= 2) {
    if (curIsBus) contextLines.push(tailCoords);
    else highlightLines.push(tailCoords);
  }

  return { highlightLines, busLines, contextLines, busStopIds, busBoardingPoints };
}
