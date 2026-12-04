import { normalizeCroatianText } from '../transit/calendar';
import type { ScheduleBundle, ServiceAlert, StopRecord } from '../transit/types';

export interface BusRouteCacheEntry {
  coords: [number, number][];
  distanceKm: number;
  durationMin: number;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function roundCoord(c: [number, number]): [number, number] {
  return [Math.round(c[0] * 1e4) / 1e4, Math.round(c[1] * 1e4) / 1e4];
}

function pointSegDistDeg(
  p: [number, number],
  a: [number, number],
  b: [number, number],
): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function rdpSimplify(pts: [number, number][], eps: number): [number, number][] {
  if (pts.length <= 2) return pts;
  let maxDist = 0;
  let maxIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = pointSegDistDeg(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > eps) {
    const left = rdpSimplify(pts.slice(0, maxIdx + 1), eps);
    const right = rdpSimplify(pts.slice(maxIdx), eps);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

/**
 * Removes tiny dead-end out-and-back U-turn spurs (when a bus turns down a short
 * station forecourt street and exits back onto the same road).
 */
function stripRoadSpurs(pts: [number, number][]): [number, number][] {
  const out = [...pts];
  let changed = true;
  let passes = 0;
  while (changed && passes < 6) {
    changed = false;
    passes++;
    for (let i = 0; i < out.length - 2; i++) {
      const maxLook = Math.min(out.length - 1, i + 24);
      for (let j = maxLook; j >= i + 2; j--) {
        const d = haversineKm(out[i][1], out[i][0], out[j][1], out[j][0]);
        if (d < 0.14) {
          let pathLen = 0;
          for (let k = i + 1; k <= j; k++) {
            pathLen += haversineKm(out[k - 1][1], out[k - 1][0], out[k][1], out[k][0]);
          }
          if (pathLen < 3.5) {
            out.splice(i + 1, j - i);
            changed = true;
            break;
          }
        }
      }
      if (changed) break;
    }
  }
  return out;
}

export function matchStopIndexByName(stops: StopRecord[], rawName: string): number {
  const norm = normalizeCroatianText(rawName);
  if (!norm) return -1;
  const exact = stops.findIndex((s) => normalizeCroatianText(s.name) === norm);
  if (exact >= 0) return exact;
  return stops.findIndex((s) => {
    const sn = normalizeCroatianText(s.name);
    return sn.startsWith(norm) || norm.startsWith(sn);
  });
}

export function buildStopAdjacency(bundle: ScheduleBundle): Map<number, Set<number>> {
  const adj = new Map<number, Set<number>>();
  for (const trip of bundle.trips) {
    for (let i = 1; i < trip.s.length; i++) {
      const a = trip.s[i - 1];
      const b = trip.s[i];
      if (!adj.has(a)) adj.set(a, new Set());
      if (!adj.has(b)) adj.set(b, new Set());
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    }
  }
  return adj;
}

/**
 * Shortest-distance local rail path using superlinear edge weights:
 * prefers direct local stopping lines (all intermediate stops) over long express skips or detours.
 */
export function shortestLocalStopPath(
  stops: StopRecord[],
  adj: Map<number, Set<number>>,
  start: number,
  goal: number,
): number[] {
  const dist = new Map<number, number>([[start, 0]]);
  const prev = new Map<number, number>();
  const visited = new Set<number>();

  while (true) {
    let u = -1;
    let bestD = Infinity;
    for (const [node, d] of dist) {
      if (!visited.has(node) && d < bestD) {
        bestD = d;
        u = node;
      }
    }
    if (u === -1 || u === goal) break;
    visited.add(u);

    const su = stops[u];
    for (const v of adj.get(u) ?? []) {
      if (visited.has(v)) continue;
      const sv = stops[v];
      const km = haversineKm(su.lat, su.lon, sv.lat, sv.lon);
      const weight = km * (1 + km / 10) + 0.05;
      const nd = bestD + weight;
      if (nd < (dist.get(v) ?? Infinity)) {
        dist.set(v, nd);
        prev.set(v, u);
      }
    }
  }

  if (!dist.has(goal)) return [start, goal];
  const out: number[] = [];
  let c: number | undefined = goal;
  while (c !== undefined) {
    out.push(c);
    c = prev.get(c);
  }
  out.reverse();
  return out;
}

/**
 * Snaps a railway station coordinate off the tracks/farm-paths onto the nearest NAMED paved
 * street (e.g. Kolodvorska ulica / Ulica grada Vukovara) using OSRM nearest?number=15.
 * Prevents buses from routing across tracks into 10 km/h unpaved agricultural dirt roads.
 */
async function snapStopToPavedStreet(
  stop: StopRecord,
  snapCache: Map<string, [number, number]>,
): Promise<[number, number]> {
  const cached = snapCache.get(stop.id);
  if (cached) return cached;

  const fallback: [number, number] = [stop.lon, stop.lat];
  try {
    const url = `https://router.project-osrm.org/nearest/v1/driving/${stop.lon},${stop.lat}?number=15`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Kadvlak-Alerts-Builder/1.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      snapCache.set(stop.id, fallback);
      return fallback;
    }
    const data = (await res.json()) as {
      waypoints?: Array<{ name?: string; distance?: number; location?: [number, number] }>;
    };
    const wps = data.waypoints ?? [];
    const named = wps.filter(
      (w) =>
        w.name &&
        w.name.trim().length > 0 &&
        w.location &&
        (w.distance ?? 9999) <= 450,
    );
    if (named.length > 0) {
      // Prefer station-access street (Kolodvorska / Željeznička / Trg) if within 150m of closest named road
      const closestDist = named[0].distance ?? 0;
      const stationRoad = named.find(
        (w) =>
          (w.distance ?? 9999) <= closestDist + 150 &&
          /kolodvor|željezn|zeljezn|postaj|trg|vukovara|ulica/i.test(w.name ?? ''),
      );
      const chosen = stationRoad?.location ?? named[0].location!;
      snapCache.set(stop.id, chosen);
      return chosen;
    }
  } catch {
    // Fallback to raw coordinate
  }
  snapCache.set(stop.id, fallback);
  return fallback;
}

interface OsrmStep {
  name?: string;
  distance?: number;
  duration?: number;
}

interface OsrmRouteResp {
  routes?: Array<{
    distance?: number;
    duration?: number;
    geometry?: { coordinates?: [number, number][] };
    legs?: Array<{ steps?: OsrmStep[] }>;
  }>;
}

function legHasUnpavedTrackDetour(leg: { steps?: OsrmStep[] }): boolean {
  let slowUnnamedDist = 0;
  for (const st of leg.steps ?? []) {
    const dist = st.distance ?? 0;
    const dur = st.duration ?? 0;
    const name = (st.name ?? '').trim();
    // Unnamed road with effective speed < 17 km/h (< 4.8 m/s) over >= 350m indicates an unpaved farm track
    if (!name && dist >= 200 && dur > 0 && dist / dur < 4.8) {
      slowUnnamedDist += dist;
    }
  }
  return slowUnnamedDist >= 350;
}

async function queryOsrmRoute(coords: [number, number][]): Promise<OsrmRouteResp | null> {
  const coordStr = coords.map(([lon, lat]) => `${lon},${lat}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&steps=true&geometries=geojson`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Kadvlak-Alerts-Builder/1.0' },
      signal: AbortSignal.timeout(18000),
    });
    if (!res.ok) return null;
    return (await res.json()) as OsrmRouteResp;
  } catch {
    return null;
  }
}

export async function fetchOsrmPavedBusRoute(
  waypoints: StopRecord[],
  snapCache: Map<string, [number, number]> = new Map(),
): Promise<BusRouteCacheEntry | null> {
  if (waypoints.length < 2) return null;

  let sampled = waypoints;
  if (waypoints.length > 10) {
    const step = (waypoints.length - 1) / 9;
    sampled = [];
    for (let i = 0; i < 10; i++) {
      sampled.push(waypoints[Math.round(i * step)]);
    }
  }

  // Snap every station off railway tracks onto its nearest named paved street
  const snappedCoords: [number, number][] = [];
  for (const s of sampled) {
    snappedCoords.push(await snapStopToPavedStreet(s, snapCache));
  }

  let data = await queryOsrmRoute(snappedCoords);
  let route = data?.routes?.[0];

  // Safeguard: if any intermediate rural halt forced an unpaved farm-track detour (< 17 km/h unnamed),
  // drop those rural off-road halts so the bus stays on the main paved highway!
  if (route?.legs && snappedCoords.length > 2) {
    const badIntermediateIndices = new Set<number>();
    for (let i = 0; i < route.legs.length; i++) {
      if (legHasUnpavedTrackDetour(route.legs[i])) {
        if (i > 0) badIntermediateIndices.add(i);
        if (i + 1 < snappedCoords.length - 1) badIntermediateIndices.add(i + 1);
      }
    }
    if (badIntermediateIndices.size > 0) {
      const pruned = snappedCoords.filter((_, idx) => !badIntermediateIndices.has(idx));
      if (pruned.length >= 2) {
        const retry = await queryOsrmRoute(pruned);
        if (retry?.routes?.[0]?.geometry?.coordinates?.length) {
          route = retry.routes[0];
        }
      }
    }
  }

  const rawCoords = route?.geometry?.coordinates;
  if (!rawCoords || rawCoords.length < 2) return null;

  const cleaned = rdpSimplify(stripRoadSpurs(rawCoords), 0.00018).map(roundCoord);
  return {
    coords: cleaned.length >= 2 ? cleaned : rawCoords.map(roundCoord),
    distanceKm: Math.round(((route!.distance ?? 0) / 1000) * 10) / 10,
    durationMin: Math.round((route!.duration ?? 0) / 60),
  };
}

/**
 * Resolves full ordered corridor stops + paved OSRM main-road bus geometry for a list of alerts.
 * Used identically by nightly GitHub Actions (`build-alerts.ts`) AND live 15-min Worker Cron (`sync.ts`).
 */
export async function enrichAlertsWithCorridorsAndRoads(
  alerts: ServiceAlert[],
  bundle: ScheduleBundle,
  existingBusCache: Map<string, BusRouteCacheEntry | null> = new Map(),
  maxFreshOsrmCalls = 25,
): Promise<{ busRoutesResolved: number; newCacheEntries: Map<string, BusRouteCacheEntry> }> {
  const stopAdj = buildStopAdjacency(bundle);
  const snapCache = new Map<string, [number, number]>();
  const newCacheEntries = new Map<string, BusRouteCacheEntry>();
  let busRoutesResolved = 0;
  let freshCalls = 0;

  for (const alert of alerts) {
    if (alert.stopNames.length < 2) continue;

    const keyIndices: number[] = [];
    for (const sn of alert.stopNames) {
      const idx = matchStopIndexByName(bundle.stops, sn);
      if (idx >= 0 && !keyIndices.includes(idx)) {
        keyIndices.push(idx);
      }
    }
    if (keyIndices.length < 2) continue;

    const fullStopIndices: number[] = [];
    for (let i = 1; i < keyIndices.length; i++) {
      const seg = shortestLocalStopPath(bundle.stops, stopAdj, keyIndices[i - 1], keyIndices[i]);
      for (let j = 0; j < seg.length; j++) {
        if (
          fullStopIndices.length > 0 &&
          j === 0 &&
          fullStopIndices[fullStopIndices.length - 1] === seg[0]
        ) {
          continue;
        }
        fullStopIndices.push(seg[j]);
      }
    }

    alert.corridorStopIds = fullStopIndices.map((idx) => bundle.stops[idx].id);
    alert.corridorStopNames = fullStopIndices.map((idx) => bundle.stops[idx].name);

    if (!alert.isReplacementBus) continue;

    const cacheKey = alert.corridorStopIds.join('>');
    let busGeom = existingBusCache.get(cacheKey);
    if (busGeom === undefined && freshCalls < maxFreshOsrmCalls) {
      freshCalls++;
      const busWaypoints = fullStopIndices.map((idx) => bundle.stops[idx]);
      busGeom = await fetchOsrmPavedBusRoute(busWaypoints, snapCache);
      if (!busGeom) {
        busGeom = await fetchOsrmPavedBusRoute(
          keyIndices.map((idx) => bundle.stops[idx]),
          snapCache,
        );
      }
      existingBusCache.set(cacheKey, busGeom);
      if (busGeom) newCacheEntries.set(cacheKey, busGeom);
    }

    if (busGeom) {
      alert.busRouteCoords = busGeom.coords;
      alert.busDistanceKm = busGeom.distanceKm;
      alert.busDurationMin = busGeom.durationMin;
      busRoutesResolved++;
    }
  }

  return { busRoutesResolved, newCacheEntries };
}
