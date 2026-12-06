import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import type { RailNetworkGeoJSON, ScheduleBundle } from '../src/lib/transit/types.ts';

const SCHEDULE_PATH = path.resolve(process.cwd(), 'public/data/schedule.json');
const OUT_NETWORK_PATH = path.resolve(process.cwd(), 'public/data/rail-network.json');
const OUT_SEGMENTS_PATH = path.resolve(process.cwd(), 'public/data/rail-segments.json');

const HOTOSM_CROATIA_RAIL_URL =
  'https://production-raw-data-api.s3.amazonaws.com/ISO3/HRV/railways/hotosm_hrv_railways_osm_geojson.zip';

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
  return [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5];
}

function perpDist(pt: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
  return Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy));
}

/** Ramer-Douglas-Peucker simplification preserves real rail curves while stripping tiny yard jitter */
function rdpSimplify(coords: [number, number][], epsilon: number): [number, number][] {
  if (coords.length <= 2) return coords;
  let maxDist = 0;
  let splitIdx = 0;
  const first = coords[0];
  const last = coords[coords.length - 1];
  for (let i = 1; i < coords.length - 1; i++) {
    const d = perpDist(coords[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }
  if (maxDist > epsilon) {
    const left = rdpSimplify(coords.slice(0, splitIdx + 1), epsilon);
    const right = rdpSimplify(coords.slice(splitIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

/** Remove acute station-yard reversal spikes (> 133 deg turn over short segments) */
function stripYardSpikes(coords: [number, number][]): [number, number][] {
  if (coords.length <= 3) return coords;
  const out: [number, number][] = [coords[0]];
  for (let i = 1; i < coords.length - 1; i++) {
    const prev = out[out.length - 1];
    const cur = coords[i];
    const next = coords[i + 1];
    const v1x = cur[0] - prev[0];
    const v1y = cur[1] - prev[1];
    const v2x = next[0] - cur[0];
    const v2y = next[1] - cur[1];
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-6 || l2 < 1e-6) continue;
    const cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
    // Drop sharp hairpins inside multi-track station yards without touching real curves
    if (cos < -0.68 && Math.min(l1, l2) < 0.004) continue;
    out.push(cur);
  }
  out.push(coords[coords.length - 1]);
  return out;
}

interface RawLineFeature {
  name?: string;
  usage?: string;
  service?: string;
  coords: [number, number][];
}

async function fetchHotOsmCroatiaRailways(): Promise<RawLineFeature[]> {
  console.log(`[rail] Downloading ${HOTOSM_CROATIA_RAIL_URL}...`);
  const res = await fetch(HOTOSM_CROATIA_RAIL_URL, {
    headers: { 'User-Agent': 'Kadvlak-Rail-Builder/1.0' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const zipBytes = new Uint8Array(await res.arrayBuffer());
  const files = unzipSync(zipBytes);

  const linesKey =
    Object.keys(files).find((k) => k.endsWith('.geojson') && k.includes('lines')) ??
    Object.keys(files).find((k) => k.endsWith('.geojson'));

  if (!linesKey) throw new Error('No .geojson found in HOT OSM zip');
  const parsed = JSON.parse(strFromU8(files[linesKey])) as {
    features?: Array<{
      properties?: Record<string, string | null | undefined>;
      geometry?: { type: string; coordinates: unknown };
    }>;
  };

  const lines: RawLineFeature[] = [];
  for (const f of parsed.features ?? []) {
    const props = f.properties ?? {};
    const rType = String(props.railway ?? '').toLowerCase();
    const service = String(props.service ?? '').toLowerCase();
    // Exclude trams, abandoned lines, and freight yard/spur/siding tracks so routes stay on clean mainlines!
    if (rType && rType !== 'rail') continue;
    if (service === 'yard' || service === 'spur' || service === 'siding') continue;

    const geom = f.geometry;
    if (!geom) continue;
    if (geom.type === 'LineString') {
      const coords = geom.coordinates as [number, number][];
      if (coords.length >= 2) {
        lines.push({
          name: props.name || undefined,
          usage: props.usage || 'main',
          service,
          coords,
        });
      }
    } else if (geom.type === 'MultiLineString') {
      for (const part of geom.coordinates as [number, number][][]) {
        if (part.length >= 2) {
          lines.push({
            name: props.name || undefined,
            usage: props.usage || 'main',
            service,
            coords: part,
          });
        }
      }
    }
  }

  console.log(`[rail] Extracted ${lines.length} clean mainline/branch OSM railway LineStrings.`);
  return lines;
}

function buildSnappedSegments(
  bundle: ScheduleBundle,
  lines: RawLineFeature[],
): { segments: Record<string, [number, number][]>; snappedStops: Array<[number, number] | null> } {
  // Exact 1e5 (~1.1 m) OSM vertex keys preserve true railway curvature pixel-for-pixel against basemap tiles
  const keyOf = (lon: number, lat: number) =>
    `${Math.round(lon * 1e5)},${Math.round(lat * 1e5)}`;

  const nodeCoords: [number, number][] = [];
  const keyToNode = new Map<string, number>();
  const adj: Array<Array<{ to: number; dist: number; weight: number }>> = [];

  const getOrAddNode = (lon: number, lat: number): number => {
    const k = keyOf(lon, lat);
    let idx = keyToNode.get(k);
    if (idx === undefined) {
      idx = nodeCoords.length;
      keyToNode.set(k, idx);
      nodeCoords.push([lon, lat]);
      adj.push([]);
    }
    return idx;
  };

  for (const line of lines) {
    // Slightly prefer main/branch tracks over unlabeled crossover tracks
    const penaltyFactor = line.usage === 'main' ? 1.0 : line.usage === 'branch' ? 1.03 : 1.12;
    let prev = getOrAddNode(line.coords[0][0], line.coords[0][1]);
    for (let i = 1; i < line.coords.length; i++) {
      const [lonA, latA] = line.coords[i - 1];
      const [lonB, latB] = line.coords[i];
      const segKm = haversineKm(latA, lonA, latB, lonB);
      // Subdivide long straight OSM edges (> 60 m) so stations on straight tracks snap
      // perpendicularly at their exact position rather than sliding to distant OSM vertices.
      // Collinear intermediate nodes collapse cleanly during RDP simplification.
      const subSteps = segKm > 0.06 ? Math.min(200, Math.ceil(segKm / 0.06)) : 1;
      for (let step = 1; step <= subSteps; step++) {
        const t = step / subSteps;
        const lon = lonA + (lonB - lonA) * t;
        const lat = latA + (latB - latA) * t;
        const cur = getOrAddNode(lon, lat);
        if (cur !== prev) {
          const d = haversineKm(
            nodeCoords[prev][1],
            nodeCoords[prev][0],
            nodeCoords[cur][1],
            nodeCoords[cur][0],
          );
          const w = d * penaltyFactor;
          adj[prev].push({ to: cur, dist: d, weight: w });
          adj[cur].push({ to: prev, dist: d, weight: w });
        }
        prev = cur;
      }
    }
  }

  // Add lightweight proximity bridge edges so parallel station tracks (<= 22 m) and OSM way-endpoint gaps
  // (<= 45 m for degree-1 endpoints) connect cleanly without quantizing interior curve vertices!
  const degree = adj.map((edges) => edges.length);
  const bridgeBuckets = new Map<string, number[]>();
  const bridgeCell = (lon: number, lat: number) =>
    `${Math.floor(lon * 1500)},${Math.floor(lat * 1500)}`;
  for (let i = 0; i < nodeCoords.length; i++) {
    const [lon, lat] = nodeCoords[i];
    const bk = bridgeCell(lon, lat);
    let list = bridgeBuckets.get(bk);
    if (!list) {
      list = [];
      bridgeBuckets.set(bk, list);
    }
    list.push(i);
  }
  let bridgeCount = 0;
  for (let i = 0; i < nodeCoords.length; i++) {
    const [lon, lat] = nodeCoords[i];
    const bx = Math.floor(lon * 1500);
    const by = Math.floor(lat * 1500);
    const existingNeighbors = new Set(adj[i].map((e) => e.to));
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = bridgeBuckets.get(`${bx + dx},${by + dy}`);
        if (!list) continue;
        for (const j of list) {
          if (j <= i || existingNeighbors.has(j)) continue;
          const maxBridgeKm = degree[i] <= 1 || degree[j] <= 1 ? 0.045 : 0.022;
          const d = haversineKm(lat, lon, nodeCoords[j][1], nodeCoords[j][0]);
          if (d <= maxBridgeKm) {
            const w = d + 0.02;
            adj[i].push({ to: j, dist: d, weight: w });
            adj[j].push({ to: i, dist: d, weight: w });
            existingNeighbors.add(j);
            bridgeCount++;
          }
        }
      }
    }
  }
  console.log(`[rail] Built exact 1e5 graph (${nodeCoords.length} nodes, ${bridgeCount} station-track bridges).`);

  const buckets = new Map<string, number[]>();
  const bucketKey = (lon: number, lat: number) =>
    `${Math.floor(lon * 20)},${Math.floor(lat * 20)}`;

  for (let i = 0; i < nodeCoords.length; i++) {
    const [lon, lat] = nodeCoords[i];
    const bk = bucketKey(lon, lat);
    let list = buckets.get(bk);
    if (!list) {
      list = [];
      buckets.set(bk, list);
    }
    list.push(i);
  }

  const findNearestNodes = (lon: number, lat: number, maxKm = 2.5, limit = 8): number[] => {
    const bx = Math.floor(lon * 20);
    const by = Math.floor(lat * 20);
    const cands: Array<{ id: number; d: number }> = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = buckets.get(`${bx + dx},${by + dy}`);
        if (!list) continue;
        for (const id of list) {
          const [nLon, nLat] = nodeCoords[id];
          const d = haversineKm(lat, lon, nLat, nLon);
          if (d <= maxKm) cands.push({ id, d });
        }
      }
    }
    cands.sort((a, b) => a.d - b.d);
    return cands.slice(0, limit).map((c) => c.id);
  };

  const stopRailNodes: number[][] = bundle.stops.map((s) => findNearestNodes(s.lon, s.lat, 2.5, 8));
  const snappedStops: Array<[number, number] | null> = stopRailNodes.map((nodes) =>
    nodes.length > 0 ? roundCoord(nodeCoords[nodes[0]]) : null,
  );

  const pairs = new Map<string, [number, number]>();
  for (const trip of bundle.trips) {
    for (let i = 1; i < trip.s.length; i++) {
      const a = Math.min(trip.s[i - 1], trip.s[i]);
      const b = Math.max(trip.s[i - 1], trip.s[i]);
      const k = `${a}-${b}`;
      if (!pairs.has(k)) pairs.set(k, [a, b]);
    }
  }

  function shortestPath(
    startNodes: number[],
    targetNodes: Set<number>,
    maxDistKm: number,
  ): [number, number][] | null {
    if (startNodes.length === 0 || targetNodes.size === 0) return null;
    const dist = new Map<number, number>();
    const prev = new Map<number, number>();
    const heap: Array<{ node: number; d: number }> = [];

    const push = (item: { node: number; d: number }) => {
      heap.push(item);
      let idx = heap.length - 1;
      while (idx > 0) {
        const p = (idx - 1) >> 1;
        if (heap[p].d <= heap[idx].d) break;
        [heap[p], heap[idx]] = [heap[idx], heap[p]];
        idx = p;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length > 0) {
        heap[0] = last;
        let idx = 0;
        while (true) {
          let s = idx;
          const l = idx * 2 + 1;
          const r = idx * 2 + 2;
          if (l < heap.length && heap[l].d < heap[s].d) s = l;
          if (r < heap.length && heap[r].d < heap[s].d) s = r;
          if (s === idx) break;
          [heap[idx], heap[s]] = [heap[s], heap[idx]];
          idx = s;
        }
      }
      return top;
    };

    for (const s of startNodes) {
      dist.set(s, 0);
      push({ node: s, d: 0 });
    }

    let found: number | null = null;
    let expansions = 0;
    while (heap.length > 0 && expansions < 120000) {
      const { node, d } = pop();
      if (d > (dist.get(node) ?? Infinity)) continue;
      if (d > maxDistKm) break;
      if (targetNodes.has(node)) {
        found = node;
        break;
      }
      expansions++;
      const pNode = prev.get(node);
      for (const edge of adj[node]) {
        // Penalize sharp switchbacks (> 115 deg) inside station yards so tracks stay silk-smooth!
        let turnPenalty = 0;
        if (pNode !== undefined) {
          const [px, py] = nodeCoords[pNode];
          const [cx, cy] = nodeCoords[node];
          const [nx, ny] = nodeCoords[edge.to];
          const v1x = cx - px;
          const v1y = cy - py;
          const v2x = nx - cx;
          const v2y = ny - cy;
          const l1 = Math.hypot(v1x, v1y);
          const l2 = Math.hypot(v2x, v2y);
          if (l1 > 1e-6 && l2 > 1e-6) {
            const cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
            if (cos < -0.42) turnPenalty = 0.35;
          }
        }
        const nd = d + edge.weight + turnPenalty;
        if (nd <= maxDistKm && nd < (dist.get(edge.to) ?? Infinity)) {
          dist.set(edge.to, nd);
          prev.set(edge.to, node);
          push({ node: edge.to, d: nd });
        }
      }
    }

    if (found === null) return null;
    const coords: [number, number][] = [];
    let cur: number | undefined = found;
    while (cur !== undefined) {
      coords.push(nodeCoords[cur]);
      cur = prev.get(cur);
    }
    coords.reverse();
    return coords;
  }

  const segments: Record<string, [number, number][]> = {};
  let snapped = 0;

  for (const [key, [a, b]] of pairs.entries()) {
    const sA = bundle.stops[a];
    const sB = bundle.stops[b];
    const directKm = haversineKm(sA.lat, sA.lon, sB.lat, sB.lon);
    const maxAllowedKm = Math.max(8, directKm * 2.5);

    // First route strictly between the canonical snapped station nodes [0] so incoming/outgoing
    // tracks meet with 0 m gap right under every station dot; fall back to nearby track nodes only if disconnected.
    let pathCoords =
      stopRailNodes[a].length > 0 && stopRailNodes[b].length > 0
        ? shortestPath([stopRailNodes[a][0]], new Set([stopRailNodes[b][0]]), maxAllowedKm)
        : null;
    if (!pathCoords || pathCoords.length < 2) {
      pathCoords = shortestPath(stopRailNodes[a], new Set(stopRailNodes[b]), maxAllowedKm);
    }
    if (pathCoords && pathCoords.length >= 2) {
      // Preserve exact OSM railway curves (~3m tolerance, zero Chaikin inward corner-cutting!)
      const cleaned = stripYardSpikes(pathCoords);
      segments[key] = rdpSimplify(cleaned, 0.000028).map(roundCoord);
      snapped++;
    }
  }

  console.log(`[rail] Snapped & smoothed ${snapped}/${pairs.size} stop-to-stop pairs onto clean OSM tracks!`);
  return { segments, snappedStops };
}

async function main() {
  const raw = await fs.readFile(SCHEDULE_PATH, 'utf8');
  const bundle = JSON.parse(raw) as ScheduleBundle;

  const osmLines = await fetchHotOsmCroatiaRailways();
  const { segments, snappedStops } = buildSnappedSegments(bundle, osmLines);

  // Snap GTFS station coordinates cleanly onto the railway centerline (only when within 250m)
  // so stop dots sit smoothly ON the tracks rather than floating off in station parking lots!
  let updatedStops = 0;
  for (let i = 0; i < bundle.stops.length; i++) {
    const snap = snappedStops[i];
    if (!snap) continue;
    const dKm = haversineKm(bundle.stops[i].lat, bundle.stops[i].lon, snap[1], snap[0]);
    if (dKm <= 0.35) {
      bundle.stops[i].lon = snap[0];
      bundle.stops[i].lat = snap[1];
      updatedStops++;
    }
  }
  await fs.writeFile(SCHEDULE_PATH, JSON.stringify(bundle), 'utf8');
  console.log(`[rail] Aligned ${updatedStops}/${bundle.stops.length} stop markers onto track centerline.`);

  const segFeatures: RailNetworkGeoJSON['features'] = Object.entries(segments).map(
    ([key, coords]) => ({
      type: 'Feature',
      properties: { ref: key, usage: 'main' },
      geometry: { type: 'LineString', coordinates: coords },
    }),
  );

  const network: RailNetworkGeoJSON = {
    type: 'FeatureCollection',
    generatedAt: new Date().toISOString(),
    source: 'osm',
    features: segFeatures,
  };

  await fs.mkdir(path.dirname(OUT_NETWORK_PATH), { recursive: true });
  const netJson = JSON.stringify(network);
  const segJson = JSON.stringify(segments);
  await fs.writeFile(OUT_NETWORK_PATH, netJson, 'utf8');
  await fs.writeFile(OUT_SEGMENTS_PATH, segJson, 'utf8');
  console.log(
    `[rail] Wrote smooth rail-network.json (${network.features.length} segments, ${(netJson.length / 1024).toFixed(1)} KB) and rail-segments.json (${(segJson.length / 1024).toFixed(1)} KB).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
