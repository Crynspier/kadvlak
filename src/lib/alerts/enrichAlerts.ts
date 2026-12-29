import { extractDailyBusSubEntries } from './alertMatcher';
import { normalizeCroatianText } from '../transit/calendar';
import type {
  BusBoardingPoint,
  DailyBusSubRoute,
  ScheduleBundle,
  ServiceAlert,
  StopRecord,
} from '../transit/types';

export interface BusRouteCacheEntry {
  coords: [number, number][];
  stopPoints?: BusBoardingPoint[];
  distanceKm: number;
  durationMin: number;
}

export type StopAccessMode = 'forecourt' | 'main_road' | 'skip_detour' | 'auto';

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

function roundCoord5(c: [number, number]): [number, number] {
  return [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5];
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

function shortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function buildBusCorridorCacheKey(
  corridorStopIds: string[],
  busStopLocations?: string[],
): string {
  const notesSig =
    busStopLocations && busStopLocations.length > 0
      ? `|${shortHash(busStopLocations.join('\n'))}`
      : '';
  return `v4:${corridorStopIds.join('>')}${notesSig}`;
}

/**
 * Collapses multi-line HŽPP busStopLocations (e.g. "kolodvor KUKAČA:\n➢ za smjer ...")
 * and matches each corridor stop to its clean published pickup description.
 * Supports dash (" - ", " – "), colon (":"), and comma ("kolodvor VIROVITICA, ispred ...") formats.
 */
export function matchBusStopNotes(
  corridorStops: StopRecord[],
  busStopLocations?: string[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (!busStopLocations || busStopLocations.length === 0) return result;

  // Merge continuation bullet lines ("➢ ...", "• ...", "smjer ...", "– smjer ...") onto their parent stop line
  const mergedEntries: string[] = [];
  for (const raw of busStopLocations) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(?:[➢•▪▸➤]|[-–]\s*smjer\b|smjer\b)/i.test(line) && mergedEntries.length > 0) {
      const cleanedSub = line.replace(/^[➢•▪▸➤\-–]\s*/, '').trim();
      mergedEntries[mergedEntries.length - 1] =
        `${mergedEntries[mergedEntries.length - 1]} ${cleanedSub}`.trim();
    } else {
      mergedEntries.push(line);
    }
  }

  const parsedEntries: Array<{ normPrefix: string; note: string }> = [];
  for (const entry of mergedEntries) {
    // Split at first " - ", " – ", " — ", ":", or comma after a station prefix ("kolodvor VIROVITICA, ...")
    const sepMatch =
      entry.match(/^([^:–—,]+?)(?:\s+[-–—]\s+|:\s*)(.+)$/) ??
      entry.match(/^((?:ž\.?\s*k\.?|željeznički\s+kolodvor|kolodvor|stajalište|stajaliste)\s+[^,–—:]+?),\s*(.+)$/i);
    const rawPrefix = sepMatch ? sepMatch[1].trim() : entry;
    const rawNote = sepMatch ? sepMatch[2].trim().replace(/\.$/, '') : entry;
    const strippedPrefix = rawPrefix
      .replace(/^(?:ž\.?\s*k\.?|željeznički\s+kolodvor|kolodvor|stajalište|stajaliste)\s+/i, '')
      .trim();
    const normPrefix = normalizeCroatianText(strippedPrefix);
    if (normPrefix) {
      parsedEntries.push({ normPrefix, note: rawNote });
    }
  }

  for (const stop of corridorStops) {
    const normStop = normalizeCroatianText(stop.name);
    if (!normStop) continue;
    const exact = parsedEntries.find((e) => e.normPrefix === normStop);
    if (exact) {
      result.set(stop.id, exact.note);
      continue;
    }
    const partial = parsedEntries.find(
      (e) =>
        e.normPrefix.length >= 4 &&
        (normStop.startsWith(e.normPrefix) || e.normPrefix.startsWith(normStop)),
    );
    if (partial) {
      result.set(stop.id, partial.note);
    }
  }

  return result;
}

/**
 * Classifies whether HŽPP's replacement bus actually enters the station forecourt street
 * ('forecourt', e.g. "kod kolodvorske zgrade"), stops on the main highway ('main_road',
 * e.g. "na DC228 kod skretanja prema stajalištu"), or does NOT detour off the main road
 * ('skip_detour', e.g. separate "(kombi)" feeder shuttle or "AUTOBUS SE NE ZAUSTAVLJA").
 */
export function classifyStopAccessMode(note?: string): StopAccessMode {
  if (!note || !note.trim()) return 'auto';
  const text = note.trim();

  // Separate van feeder ("kombi") or skipped/inaccessible halts must NOT drag the main bus off the highway!
  if (
    /\(\s*kombi\s*\)/i.test(text) ||
    /\bautobus\s+se\s+ne\s+zaustavlja\b/i.test(text) ||
    /\bnije\s+mogu[cć]\s+prilaz\b/i.test(text)
  ) {
    return 'skip_detour';
  }

  // Explicit main-road / highway / turnoff / bus-bay cues take precedence
  if (
    /\bna\s+(?:dc|d|žc|zc|lc)\s*\d+/i.test(text) ||
    /\bna\s+glavnoj\s+(?:cesti|prometnici)\b/i.test(text) ||
    /\bkod\s+skretanja\b/i.test(text) ||
    /\b(?:na|kod)\s+kri[zž]anju\b/i.test(text) ||
    /\bautobusn[ao]\s+(?:ugibali[sš]t|stajali[sš]t)/i.test(text) ||
    /\bugibali[sš]t\w*\s+(?:uz|na)\s+cest/i.test(text) ||
    /\bna\s+cesti\s+(?:kod|pored|ispred|pokraj)\b/i.test(text) ||
    /\bu\s+mjestu\b.*\bautobusn/i.test(text) ||
    /\bsmjer\b.*\bna\s+glavnoj\s+cesti\b/i.test(text)
  ) {
    return 'main_road';
  }

  // Explicit station-building / forecourt / parking cues
  if (
    /\b(?:kod|ispred|pored|iza)\s+(?:kolodvorske\s+zgrade|zgrade\s+(?:kolodvora|stajali[sš]ta)|[zž]eljezni[cč]kog\s+kolodvora|kolodvora|stajali[sš]ta|postavnice)\b/i.test(
      text,
    ) ||
    /\bunutar\s+kruga\s+kolodvora\b/i.test(text) ||
    /\bparkirali[sš]t/i.test(text) ||
    /\bprilaz\s+stajali[sš]tu\b/i.test(text)
  ) {
    return 'forecourt';
  }

  return 'auto';
}

/**
 * Removes accidental dead-end U-turn road artifacts while STRICTLY preserving
 * legitimate station forecourt turn-ins (e.g. Ozalj on Kolodvorska cesta).
 */
export function stripNonStationSpurs(
  pts: [number, number][],
  protectedForecourtCoords: [number, number][],
): [number, number][] {
  const out = [...pts];
  let changed = true;
  let passes = 0;

  while (changed && passes < 6) {
    changed = false;
    passes++;
    for (let i = 0; i < out.length - 2; i++) {
      const maxLook = Math.min(out.length - 1, i + 60);
      for (let j = maxLook; j >= i + 2; j--) {
        const d = haversineKm(out[i][1], out[i][0], out[j][1], out[j][0]);
        // Only strip genuine out-and-back U-turn spurs where the road returns within 45 m of itself;
        // never chop normal curves, intersections, or 90-degree street corners!
        if (d < 0.045) {
          let pathLen = 0;
          let visitsForecourt = false;
          for (let k = i + 1; k <= j; k++) {
            pathLen += haversineKm(out[k - 1][1], out[k - 1][0], out[k][1], out[k][0]);
            if (!visitsForecourt && k < j && protectedForecourtCoords.length > 0) {
              for (const fc of protectedForecourtCoords) {
                if (haversineKm(out[k][1], out[k][0], fc[1], fc[0]) <= 0.22) {
                  visitsForecourt = true;
                  break;
                }
              }
            }
          }
          // Require pathLen >= 4x direct gap (and >= 200 m) to prove a real out-and-back spur,
          // and keep vertex `j` (`j - i - 1` removed) so the road reconnects cleanly at the junction.
          if (pathLen >= Math.max(0.2, d * 4.0) && pathLen < 3.5 && !visitsForecourt) {
            out.splice(i + 1, j - i - 1);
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

interface OsrmNearestWaypoint {
  name?: string;
  distance?: number;
  location?: [number, number];
}

interface NearestLookup {
  waypoints: OsrmNearestWaypoint[];
}

async function fetchOsrmNearest(
  stop: StopRecord,
  nearestCache: Map<string, NearestLookup>,
): Promise<OsrmNearestWaypoint[]> {
  const cached = nearestCache.get(stop.id);
  if (cached) return cached.waypoints;

  try {
    const url = `https://router.project-osrm.org/nearest/v1/driving/${stop.lon},${stop.lat}?number=15`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Kadvlak-Alerts-Builder/2.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const data = (await res.json()) as { waypoints?: OsrmNearestWaypoint[] };
      const wps = (data.waypoints ?? []).filter((w) => Array.isArray(w.location));
      nearestCache.set(stop.id, { waypoints: wps });
      return wps;
    }
  } catch {
    // Fallback to empty
  }
  nearestCache.set(stop.id, { waypoints: [] });
  return [];
}

/**
 * Resolves the best drivable road coordinate for a station based on whether the bus
 * enters the station forecourt ('forecourt') or stays on the main highway ('main_road').
 */
async function resolveStopRoadTarget(
  stop: StopRecord,
  mode: StopAccessMode,
  isEndpoint: boolean,
  nearestCache: Map<string, NearestLookup>,
): Promise<{ coord: [number, number]; resolvedMode: 'forecourt' | 'main_road' }> {
  const fallback: [number, number] = [stop.lon, stop.lat];
  const wps = await fetchOsrmNearest(stop, nearestCache);

  const named = wps.filter((w) => w.name && w.name.trim().length > 0 && w.location);
  const stationNamed = named.find(
    (w) =>
      (w.distance ?? 9999) <= 220 &&
      /kolodvor|[zž]eljezn|postaj|trg/i.test(w.name ?? ''),
  );
  const closeNamed = named.find((w) => (w.distance ?? 9999) <= 180);
  const closestAny = wps[0];

  // Auto classification when HŽPP didn't publish an explicit note for this stop
  let resolvedMode: 'forecourt' | 'main_road';
  if (mode === 'skip_detour') {
    resolvedMode = 'main_road';
  } else if (mode === 'forecourt' || mode === 'main_road') {
    resolvedMode = mode;
  } else if (isEndpoint) {
    resolvedMode = 'forecourt';
  } else if (stationNamed || (closeNamed && (closeNamed.distance ?? 9999) <= 140)) {
    resolvedMode = 'forecourt';
  } else {
    resolvedMode = 'main_road';
  }

  if (resolvedMode === 'forecourt') {
    // Prefer station-access street (e.g. Kolodvorska cesta at Ozalj, 31m)
    if (stationNamed?.location) {
      return { coord: stationNamed.location, resolvedMode };
    }
    // Otherwise prefer closest named paved street if within 180m (and not much further than closest road)
    const closestDist = closestAny?.distance ?? 9999;
    if (closeNamed?.location && (closeNamed.distance ?? 9999) <= closestDist + 130) {
      return { coord: closeNamed.location, resolvedMode };
    }
    // Rural station forecourt on an unnamed paved village lane (e.g. Bubnjarci)
    if (closestAny?.location && (closestAny.distance ?? 9999) <= 280) {
      return { coord: closestAny.location, resolvedMode };
    }
    const mediumNamed = named.find((w) => (w.distance ?? 9999) <= 450);
    if (mediumNamed?.location) {
      return { coord: mediumNamed.location, resolvedMode };
    }
    return { coord: fallback, resolvedMode };
  }

  // main_road target (used only if Pass 2 needs a via-waypoint to stay on the village's paved main road)
  // Rural Croatian village main roads (e.g. Donji Mihaljevec Čakovečka ulica) can sit 1.1-1.6 km from the rail halt!
  const highwayOrNamed = named.find((w) => (w.distance ?? 9999) <= 1800);
  if (highwayOrNamed?.location) {
    return { coord: highwayOrNamed.location, resolvedMode };
  }
  if (closestAny?.location && (closestAny.distance ?? 9999) <= 950) {
    return { coord: closestAny.location, resolvedMode };
  }
  return { coord: fallback, resolvedMode };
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

async function queryOsrmSingle(coords: [number, number][]): Promise<OsrmRouteResp | null> {
  const coordStr = coords.map(([lon, lat]) => `${lon},${lat}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&steps=true&geometries=geojson`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Kadvlak-Alerts-Builder/2.0' },
        signal: AbortSignal.timeout(18000),
      });
      if (res.status === 429 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 900));
        continue;
      }
      if (!res.ok) return null;
      return (await res.json()) as OsrmRouteResp;
    } catch {
      if (attempt === 1) return null;
    }
  }
  return null;
}

interface ChunkedOsrmResult {
  coords: [number, number][];
  distanceMeters: number;
  durationSeconds: number;
  legs: Array<{ steps?: OsrmStep[] }>;
}

/**
 * Routes arbitrarily long stop sequences through OSRM in overlapping chunks of <= 10 waypoints,
 * so corridors with > 10 stops NEVER silently drop intermediate stations!
 */
async function queryOsrmChunked(coords: [number, number][]): Promise<ChunkedOsrmResult | null> {
  if (coords.length < 2) return null;

  const MAX_CHUNK = 10;
  if (coords.length <= MAX_CHUNK) {
    const resp = await queryOsrmSingle(coords);
    const r = resp?.routes?.[0];
    const pts = r?.geometry?.coordinates;
    if (!pts || pts.length < 2) return null;
    return {
      coords: pts,
      distanceMeters: r.distance ?? 0,
      durationSeconds: r.duration ?? 0,
      legs: r.legs ?? [],
    };
  }

  const combinedCoords: [number, number][] = [];
  const combinedLegs: Array<{ steps?: OsrmStep[] }> = [];
  let totalDist = 0;
  let totalDur = 0;

  let start = 0;
  while (start < coords.length - 1) {
    const end = Math.min(coords.length - 1, start + MAX_CHUNK - 1);
    const slice = coords.slice(start, end + 1);
    const resp = await queryOsrmSingle(slice);
    const r = resp?.routes?.[0];
    const pts = r?.geometry?.coordinates;
    if (!pts || pts.length < 2) return null;

    for (let i = 0; i < pts.length; i++) {
      if (combinedCoords.length > 0 && i === 0) continue;
      combinedCoords.push(pts[i]);
    }
    totalDist += r.distance ?? 0;
    totalDur += r.duration ?? 0;
    if (r.legs) combinedLegs.push(...r.legs);
    start = end;
  }

  return combinedCoords.length >= 2
    ? {
        coords: combinedCoords,
        distanceMeters: totalDist,
        durationSeconds: totalDur,
        legs: combinedLegs,
      }
    : null;
}

/**
 * Projects a target [lon, lat] onto the closest point along a polyline starting at `minIdx`,
 * returning both the exact point ON the road segment and the nearest vertex index.
 */
function projectOntoPolyline(
  targetLon: number,
  targetLat: number,
  poly: [number, number][],
  minIdx = 0,
): { lon: number; lat: number; routeIdx: number; distKm: number } {
  const start = Math.max(0, Math.min(poly.length - 1, minIdx));
  let bestDist = Infinity;
  let bestLon = poly[start][0];
  let bestLat = poly[start][1];
  let bestIdx = start;

  for (let i = start; i < poly.length - 1; i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) {
      t = Math.max(0, Math.min(1, ((targetLon - ax) * dx + (targetLat - ay) * dy) / lenSq));
    }
    const px = ax + t * dx;
    const py = ay + t * dy;
    const d = haversineKm(targetLat, targetLon, py, px);
    if (d < bestDist) {
      bestDist = d;
      bestLon = px;
      bestLat = py;
      bestIdx = t >= 0.5 ? i + 1 : i;
    }
  }

  // Also check last vertex directly if poly has 1 point
  if (poly.length === 1) {
    bestDist = haversineKm(targetLat, targetLon, poly[0][1], poly[0][0]);
  }

  const [rLon, rLat] = roundCoord5([bestLon, bestLat]);
  return { lon: rLon, lat: rLat, routeIdx: bestIdx, distKm: bestDist };
}

export async function fetchOsrmPavedBusRoute(
  waypoints: StopRecord[],
  nearestCache: Map<string, NearestLookup> = new Map(),
  busStopLocations?: string[],
): Promise<BusRouteCacheEntry | null> {
  if (waypoints.length < 2) return null;

  const stopNotes = matchBusStopNotes(waypoints, busStopLocations);

  interface PlannedStop {
    index: number;
    stop: StopRecord;
    note?: string;
    explicitMode: StopAccessMode;
    resolvedMode: 'forecourt' | 'main_road';
    roadCoord: [number, number];
  }

  const planned: PlannedStop[] = [];
  for (let i = 0; i < waypoints.length; i++) {
    const stop = waypoints[i];
    const note = stopNotes.get(stop.id);
    const explicitMode = classifyStopAccessMode(note);
    const isEndpoint = i === 0 || i === waypoints.length - 1;
    const { coord, resolvedMode } = await resolveStopRoadTarget(
      stop,
      explicitMode,
      isEndpoint,
      nearestCache,
    );
    planned.push({
      index: i,
      stop,
      note,
      explicitMode,
      resolvedMode,
      roadCoord: coord,
    });
  }

  // Pass 1: Always route through start, end, and every forecourt station (never skip Ozalj, Duga Resa, etc.)
  const includedIndices = new Set<number>([0, planned.length - 1]);
  for (const p of planned) {
    if (p.resolvedMode === 'forecourt') {
      includedIndices.add(p.index);
    }
  }

  const buildOrderedIncluded = () =>
    planned.filter((p) => includedIndices.has(p.index));

  let activePlan = buildOrderedIncluded();
  let routed = await queryOsrmChunked(activePlan.map((p) => p.roadCoord));
  if (!routed) return null;

  // Safeguard on Pass 1: drop ONLY auto-classified intermediate stops if they caused an unpaved track detour
  if (routed.legs.length > 0 && activePlan.length > 2) {
    const badAutoStopIndices = new Set<number>();
    for (let i = 0; i < routed.legs.length; i++) {
      if (legHasUnpavedTrackDetour(routed.legs[i])) {
        const left = activePlan[i];
        const right = activePlan[i + 1];
        if (left && left.index > 0 && left.explicitMode === 'auto') {
          badAutoStopIndices.add(left.index);
        }
        if (right && right.index < planned.length - 1 && right.explicitMode === 'auto') {
          badAutoStopIndices.add(right.index);
        }
      }
    }
    if (badAutoStopIndices.size > 0) {
      for (const idx of badAutoStopIndices) {
        includedIndices.delete(idx);
        planned[idx].resolvedMode = 'main_road';
      }
      activePlan = buildOrderedIncluded();
      const retry = await queryOsrmChunked(activePlan.map((p) => p.roadCoord));
      if (retry) routed = retry;
    }
  }

  // Pass 2: Check if Pass 1 highway bypassed any normal main_road stop by > 0.85 km (e.g. Zorkovac, Donji Mihaljevec).
  // Never drag the main bus into 'skip_detour' halts (separate kombi shuttle like Gornje Dubrave, or skipped halts like Bijela/Nugla).
  const bypassedMainRoad: number[] = [];
  for (const p of planned) {
    if (includedIndices.has(p.index) || p.explicitMode === 'skip_detour') continue;
    const proj = projectOntoPolyline(p.stop.lon, p.stop.lat, routed.coords, 0);
    if (proj.distKm > 0.85) {
      bypassedMainRoad.push(p.index);
    }
  }

  if (bypassedMainRoad.length > 0) {
    const pass2Set = new Set(includedIndices);
    for (const idx of bypassedMainRoad) pass2Set.add(idx);
    const pass2Plan = planned.filter((p) => pass2Set.has(p.index));
    const pass2Routed = await queryOsrmChunked(pass2Plan.map((p) => p.roadCoord));
    if (pass2Routed) {
      // Only accept Pass 2 waypoints that don't introduce unpaved farm-track detours
      const badPass2 = new Set<number>();
      for (let i = 0; i < pass2Routed.legs.length; i++) {
        if (legHasUnpavedTrackDetour(pass2Routed.legs[i])) {
          const left = pass2Plan[i];
          const right = pass2Plan[i + 1];
          if (left && bypassedMainRoad.includes(left.index)) badPass2.add(left.index);
          if (right && bypassedMainRoad.includes(right.index)) badPass2.add(right.index);
        }
      }
      if (badPass2.size === 0) {
        routed = pass2Routed;
        activePlan = pass2Plan;
      } else {
        for (const idx of badPass2) pass2Set.delete(idx);
        const cleanPass2Plan = planned.filter((p) => pass2Set.has(p.index));
        if (cleanPass2Plan.length > activePlan.length) {
          const retry2 = await queryOsrmChunked(cleanPass2Plan.map((p) => p.roadCoord));
          if (retry2) {
            routed = retry2;
            activePlan = cleanPass2Plan;
          }
        }
      }
    }
  }

  // Protected forecourt coordinates: stripNonStationSpurs will NEVER delete turn-ins to these stations!
  const protectedForecourts = activePlan
    .filter((p) => p.resolvedMode === 'forecourt')
    .map((p) => p.roadCoord);

  const spurCleaned = stripNonStationSpurs(routed.coords, protectedForecourts);
  // High-resolution curve fidelity (~3.8 m RDP tolerance, 1e5 ≈ 1.1 m coordinates)
  const finalCoords = rdpSimplify(spurCleaned, 0.000035).map(roundCoord5);
  const coords = finalCoords.length >= 2 ? finalCoords : routed.coords.map(roundCoord5);

  // Extract monotonic per-stop boarding points along the final road geometry
  const stopPoints: BusBoardingPoint[] = [];
  let cursorIdx = 0;
  for (const p of planned) {
    // Do NOT emit a bus boarding pin for halts explicitly marked as NOT served / inaccessible by bus
    // (e.g. "stajalište Bijela, AUTOBUS SE NE ZAUSTAVLJA", "stajalište Nugla – nije moguć prilaz minibusom").
    if (
      p.explicitMode === 'skip_detour' &&
      /\bautobus\s+se\s+ne\s+zaustavlja\b|\bnije\s+mogu[cć]\s+prilaz\b/i.test(p.note ?? '')
    ) {
      continue;
    }

    const targetLon = p.resolvedMode === 'forecourt' ? p.roadCoord[0] : p.stop.lon;
    const targetLat = p.resolvedMode === 'forecourt' ? p.roadCoord[1] : p.stop.lat;

    // Search forward from cursorIdx; fall back to full polyline if a winding road bends slightly back
    let proj = projectOntoPolyline(targetLon, targetLat, coords, cursorIdx);
    if (proj.distKm > 1.5 && cursorIdx > 0) {
      const fullProj = projectOntoPolyline(targetLon, targetLat, coords, 0);
      if (fullProj.distKm + 0.3 < proj.distKm) {
        proj = fullProj;
      }
    }
    if (proj.routeIdx >= cursorIdx) {
      cursorIdx = proj.routeIdx;
    }

    stopPoints.push({
      stopId: p.stop.id,
      stopName: p.stop.name,
      lat: proj.lat,
      lon: proj.lon,
      mode: p.resolvedMode,
      routeIdx: proj.routeIdx,
      ...(p.note ? { note: p.note } : {}),
    });
  }

  return {
    coords,
    stopPoints,
    distanceKm: Math.round((routed.distanceMeters / 1000) * 10) / 10,
    durationMin: Math.round(routed.durationSeconds / 60),
  };
}

function reverseBusGeom(geom: BusRouteCacheEntry): BusRouteCacheEntry {
  const len = geom.coords.length;
  const coords = [...geom.coords].reverse();
  const stopPoints = geom.stopPoints
    ? [...geom.stopPoints]
        .reverse()
        .map((bp) => ({ ...bp, routeIdx: Math.max(0, len - 1 - bp.routeIdx) }))
    : undefined;
  return {
    coords,
    ...(stopPoints ? { stopPoints } : {}),
    distanceKm: geom.distanceKm,
    durationMin: geom.durationMin,
  };
}

/**
 * Extracts corridor endpoint stop indices from a single daily-digest bus bullet, e.g.:
 * - "Zamjenski autobus: između kolodvora Čakovec i Macinec umjesto vlakova 3900, 3902..."
 * - "Zamjenski autobus: umjesto vlaka 2251 Križevci 5.15 – Koprivnica 5.51"
 * - "U dane ... putnici vlaka 5201 Sunja 15.15- Novska 16.05 bit će prevezeni zamjenskim autobusom."
 */
function extractDailyBulletEndpoints(
  bullet: string,
  trainNumbers: string[],
  bundle: ScheduleBundle,
): [number, number] | null {
  const betweenMatch = bullet.match(
    /izme[dđ]u\s+(?:kolodvora|stajali[sš]ta)\s+([^.,:;]+?)\s+i\s+([^.,:;]+?)(?:\s+umjesto\b|\s+od\b|\s+u\b|\.|,|$)/i,
  );
  if (betweenMatch) {
    const idxA = matchStopIndexByName(bundle.stops, betweenMatch[1].trim());
    const idxB = matchStopIndexByName(bundle.stops, betweenMatch[2].trim());
    if (idxA >= 0 && idxB >= 0 && idxA !== idxB) return [idxA, idxB];
  }

  // Match "Perković 13.26 – Šibenik 13.56", "Sunja 15.15- Novska 16.05", "Križevci 5.15 – Koprivnica 5.51"
  const timedMatch = bullet.match(
    /([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\- ]{1,30}?)\s+\d{1,2}[.:]\d{2}\s*[–—-]\s*([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\- ]{1,30}?)(?:\s+\d{1,2}[.:]\d{2}|[.,;]|$)/,
  );
  if (timedMatch) {
    const idxA = matchStopIndexByName(bundle.stops, timedMatch[1].trim());
    const idxB = matchStopIndexByName(bundle.stops, timedMatch[2].trim());
    if (idxA >= 0 && idxB >= 0 && idxA !== idxB) return [idxA, idxB];
  }

  // Fallback: inspect GTFS trip endpoints for the first mentioned train number
  for (const tn of trainNumbers) {
    const trip = bundle.trips.find((t) => t.n === tn);
    if (trip && trip.s.length >= 2) {
      return [trip.s[0], trip.s[trip.s.length - 1]];
    }
  }
  return null;
}

/**
 * Resolves full ordered corridor stops + high-res station-aware OSRM bus geometry for a list of alerts,
 * including per-corridor OSRM road routes for bus-replaced trains inside `category === 'daily'` digests.
 * Used identically by nightly GitHub Actions (`build-alerts.ts`) AND live Worker sync (`sync.ts`).
 */
export async function enrichAlertsWithCorridorsAndRoads(
  alerts: ServiceAlert[],
  bundle: ScheduleBundle,
  existingBusCache: Map<string, BusRouteCacheEntry | null> = new Map(),
  maxFreshOsrmCalls = 25,
): Promise<{ busRoutesResolved: number; newCacheEntries: Map<string, BusRouteCacheEntry> }> {
  const stopAdj = buildStopAdjacency(bundle);
  const nearestCache = new Map<string, NearestLookup>();
  const newCacheEntries = new Map<string, BusRouteCacheEntry>();
  // Reuse already-computed works OSRM routes for identical daily-digest corridors (in either direction)
  const byEndpointPair = new Map<
    string,
    { forwardFirstId: string; stopIds: string[]; geom: BusRouteCacheEntry }
  >();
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

    let effectiveStopIndices = fullStopIndices;

    // Narrow overly broad heading corridors to the actual published bus-stop span when
    // HŽPP publishes a wider affected-trains heading (e.g. "Križevci - Koprivnica - Kloštar - Virovitica")
    // while the actual closed track ("između kolodvora Kloštar i Koprivnica") & published bus stops
    // only cover a narrower replacement-bus section ("Koprivnica <-> Kloštar")!
    if (
      alert.isReplacementBus &&
      alert.busStopLocations &&
      alert.busStopLocations.length >= 2 &&
      fullStopIndices.length >= 4
    ) {
      const corridorStopRecords = fullStopIndices.map((idx) => bundle.stops[idx]);
      const matchedNotes = matchBusStopNotes(corridorStopRecords, alert.busStopLocations);
      let locLo = fullStopIndices.length;
      let locHi = -1;
      for (let i = 0; i < corridorStopRecords.length; i++) {
        if (matchedNotes.has(corridorStopRecords[i].id)) {
          if (i < locLo) locLo = i;
          if (i > locHi) locHi = i;
        }
      }
      if (
        locHi - locLo >= 1 &&
        (locLo > 0 || locHi < fullStopIndices.length - 1) &&
        matchedNotes.size >= 2
      ) {
        // Confirm narrowing does not drop either endpoint of an explicitly stated "između kolodvora A i B" closure
        let coversClosedSection = true;
        const closedMatch = alert.summary.match(
          /između\s+kolodvora\s+([^.,]+?)\s+i\s+([^.,]+?)(?:\s+od\b|\s+do\b|\.|,|$)/i,
        );
        if (closedMatch) {
          const normA = normalizeCroatianText(closedMatch[1]);
          const normB = normalizeCroatianText(closedMatch[2]);
          const findPos = (target: string) =>
            corridorStopRecords.findIndex((s) => {
              const n = normalizeCroatianText(s.name);
              return n === target || n.startsWith(target) || target.startsWith(n);
            });
          const pA = findPos(normA);
          const pB = findPos(normB);
          if (pA >= 0 && (pA < locLo || pA > locHi)) coversClosedSection = false;
          if (pB >= 0 && (pB < locLo || pB > locHi)) coversClosedSection = false;
        }
        if (coversClosedSection) {
          effectiveStopIndices = fullStopIndices.slice(locLo, locHi + 1);
        }
      }
    }

    alert.corridorStopIds = effectiveStopIndices.map((idx) => bundle.stops[idx].id);
    alert.corridorStopNames = effectiveStopIndices.map((idx) => bundle.stops[idx].name);

    if (!alert.isReplacementBus) continue;

    const cacheKey = buildBusCorridorCacheKey(alert.corridorStopIds, alert.busStopLocations);
    let busGeom = existingBusCache.get(cacheKey);
    if (busGeom === undefined && freshCalls < maxFreshOsrmCalls) {
      freshCalls++;
      const busWaypoints = effectiveStopIndices.map((idx) => bundle.stops[idx]);
      busGeom = await fetchOsrmPavedBusRoute(busWaypoints, nearestCache, alert.busStopLocations);
      if (!busGeom) {
        busGeom = await fetchOsrmPavedBusRoute(
          keyIndices.map((idx) => bundle.stops[idx]),
          nearestCache,
          alert.busStopLocations,
        );
      }
      existingBusCache.set(cacheKey, busGeom);
      if (busGeom) newCacheEntries.set(cacheKey, busGeom);
    }

    if (busGeom) {
      alert.busRouteCoords = busGeom.coords;
      if (busGeom.stopPoints && busGeom.stopPoints.length > 0) {
        alert.busStopPoints = busGeom.stopPoints;
      }
      alert.busDistanceKm = busGeom.distanceKm;
      alert.busDurationMin = busGeom.durationMin;
      busRoutesResolved++;

      const firstId = alert.corridorStopIds[0];
      const lastId = alert.corridorStopIds[alert.corridorStopIds.length - 1];
      const pairKey = firstId < lastId ? `${firstId}|${lastId}` : `${lastId}|${firstId}`;
      if (!byEndpointPair.has(pairKey)) {
        byEndpointPair.set(pairKey, {
          forwardFirstId: firstId,
          stopIds: alert.corridorStopIds,
          geom: busGeom,
        });
      }
    }
  }

  // Pass 2: Enrich replacement-bus bullets inside daily digests (`category === 'daily'`)
  // so buses like 3604 (Koprivnica-Varaždin), 3900-3907 (Čakovec-Macinec), 5201, 5829, 6702/6703,
  // 2380-2385, 2251 follow paved roads instead of falling back onto railway tracks.
  const validTrainSet = new Set(bundle.trips.map((t) => t.n));
  for (const alert of alerts) {
    if (alert.category !== 'daily' || !alert.isReplacementBus) continue;
    const items = alert.changes && alert.changes.length > 0 ? alert.changes : [alert.summary];
    const subRoutes: DailyBusSubRoute[] = [];
    const subRouteByPairKey = new Map<string, DailyBusSubRoute>();

    for (const item of items) {
      const busSubEntries = extractDailyBusSubEntries(item, validTrainSet);
      for (const sub of busSubEntries) {
        const foundTrains = sub.trainNumbers;
        const endpoints = extractDailyBulletEndpoints(sub.text, foundTrains, bundle);
        if (!endpoints) continue;

        const [idxA, idxB] = endpoints;
        const stopIndices = shortestLocalStopPath(bundle.stops, stopAdj, idxA, idxB);
        if (stopIndices.length < 2) continue;

        const stopIds = stopIndices.map((idx) => bundle.stops[idx].id);
        const stopNames = stopIndices.map((idx) => bundle.stops[idx].name);
        const firstId = stopIds[0];
        const lastId = stopIds[stopIds.length - 1];
        const pairKey = firstId < lastId ? `${firstId}|${lastId}` : `${lastId}|${firstId}`;

        // Merge trains sharing the exact same daily bus corridor (e.g. 4802-4807 Rijeka <-> Permani)
        // into one clean corridor entry instead of 6 duplicate buttons on the map picker!
        const existingSub = subRouteByPairKey.get(pairKey);
        if (existingSub) {
          for (const tn of foundTrains) {
            if (!existingSub.trainNumbers.includes(tn)) {
              existingSub.trainNumbers.push(tn);
            }
          }
          continue;
        }

        let busGeom: BusRouteCacheEntry | null | undefined;
        const reused = byEndpointPair.get(pairKey);
        if (reused) {
          busGeom = reused.forwardFirstId === firstId ? reused.geom : reverseBusGeom(reused.geom);
        } else {
          const cacheKey = buildBusCorridorCacheKey(stopIds);
          busGeom = existingBusCache.get(cacheKey);
          if (busGeom === undefined && freshCalls < maxFreshOsrmCalls) {
            freshCalls++;
            busGeom = await fetchOsrmPavedBusRoute(
              stopIndices.map((idx) => bundle.stops[idx]),
              nearestCache,
            );
            existingBusCache.set(cacheKey, busGeom);
            if (busGeom) newCacheEntries.set(cacheKey, busGeom);
          }
          if (busGeom) {
            byEndpointPair.set(pairKey, { forwardFirstId: firstId, stopIds, geom: busGeom });
          }
        }

        if (busGeom && busGeom.coords.length >= 2) {
          const created: DailyBusSubRoute = {
            trainNumbers: [...foundTrains],
            corridorStopIds: stopIds,
            corridorStopNames: stopNames,
            busRouteCoords: busGeom.coords,
            ...(busGeom.stopPoints && busGeom.stopPoints.length > 0
              ? { busStopPoints: busGeom.stopPoints }
              : {}),
            busDistanceKm: busGeom.distanceKm,
            busDurationMin: busGeom.durationMin,
          };
          subRoutes.push(created);
          subRouteByPairKey.set(pairKey, created);
          busRoutesResolved++;
        }
      }
    }

    if (subRoutes.length > 0) {
      alert.dailyBusRoutes = subRoutes;
    }
  }

  return { busRoutesResolved, newCacheEntries };
}
