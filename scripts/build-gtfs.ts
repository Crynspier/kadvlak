import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import type {
  CalendarWindow,
  CompactTrip,
  GtfsTriState,
  RouteRecord,
  ScheduleBundle,
  StopRecord,
} from '../src/lib/transit/types.ts';

const GTFS_URL = process.env.HZPP_GTFS_URL || 'https://www.hzpp.hr/GTFS_files.zip';
const OUT_PATH = path.resolve(process.cwd(), 'public/data/schedule.json');
const RAIL_TORTUOSITY_FACTOR = 1.18;

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseCsv(text: string): { headers: string[]; rows: string[][] } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const headers = parseCsvLine(lines[0] || '').map((h) => h.trim());
  const rows: string[][] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    rows.push(parseCsvLine(line));
  }
  return { headers, rows };
}

function parseTimeToMin(raw: string): number {
  const parts = raw.trim().split(':');
  if (parts.length < 2) return 0;
  const h = Number.parseInt(parts[0], 10);
  const m = Number.parseInt(parts[1], 10);
  return h * 60 + m;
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

function dateNumToEpochDays(yyyymmdd: number): number {
  const y = Math.floor(yyyymmdd / 10000);
  const m = Math.floor((yyyymmdd % 10000) / 100) - 1;
  const d = yyyymmdd % 100;
  return Math.floor(Date.UTC(y, m, d) / 86400000);
}

function parseGtfsTriState(raw: string | undefined): GtfsTriState {
  const v = raw?.trim();
  if (v === '1') return 1;
  if (v === '2') return 2;
  return 0;
}

/**
 * Checks whether shorter trip `sub` is a true ordered, time-compatible partial-corridor duplicate
 * of longer trip `sup` (strictly increasing stop positions + matching stop times within ±10 min).
 */
function isOrderedTimeCompatibleSubTrip(sub: CompactTrip, sup: CompactTrip): boolean {
  let cursor = 0;
  for (let i = 0; i < sub.s.length; i++) {
    const targetStop = sub.s[i];
    let found = -1;
    for (let j = cursor; j < sup.s.length; j++) {
      if (sup.s[j] === targetStop) {
        found = j;
        break;
      }
    }
    if (found < 0) return false;
    if (Math.abs(sub.a[i] - sup.a[found]) > 10 || Math.abs(sub.d[i] - sup.d[found]) > 10) {
      return false;
    }
    cursor = found + 1;
  }
  return true;
}

function validateScheduleBundle(bundle: ScheduleBundle): void {
  if (bundle.stops.length < 300) {
    throw new Error(`[gtfs] Refusing to overwrite schedule: too few stops (${bundle.stops.length} < 300)`);
  }
  if (bundle.routes.length < 20) {
    throw new Error(`[gtfs] Refusing to overwrite schedule: too few routes (${bundle.routes.length} < 20)`);
  }
  if (bundle.trips.length < 500) {
    throw new Error(`[gtfs] Refusing to overwrite schedule: too few trips (${bundle.trips.length} < 500)`);
  }
  const maxStop = bundle.stops.length;
  for (const t of bundle.trips) {
    if (t.s.length < 2 || t.s.length !== t.a.length || t.s.length !== t.d.length) {
      throw new Error(`[gtfs] Invalid stop/time array lengths on train ${t.n}`);
    }
    for (let i = 0; i < t.s.length; i++) {
      if (t.s[i] < 0 || t.s[i] >= maxStop) {
        throw new Error(`[gtfs] Out-of-range stop index ${t.s[i]} on train ${t.n}`);
      }
      if (t.d[i] < t.a[i] || (i > 0 && t.a[i] < t.d[i - 1])) {
        throw new Error(`[gtfs] Non-monotonic times on train ${t.n} at stop pos ${i}`);
      }
    }
  }
}

function mergeCalendarWindows(windows: CalendarWindow[]): CalendarWindow[] {
  if (windows.length <= 1) return windows;
  const sorted = [...windows].sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const merged: CalendarWindow[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    const prevEndDays = dateNumToEpochDays(prev[1]);
    const curStartDays = dateNumToEpochDays(cur[0]);
    if (prev[2] === cur[2] && curStartDays <= prevEndDays + 1) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else if (prev[0] === cur[0] && prev[1] === cur[1]) {
      prev[2] = prev[2] | cur[2];
    } else {
      merged.push([...cur]);
    }
  }
  return merged;
}

async function main() {
  console.log(`[gtfs] Downloading ${GTFS_URL}...`);
  const res = await fetch(GTFS_URL, {
    headers: { 'User-Agent': 'Kadvlak-GTFS-Builder/1.0 (+https://github.com/kadvlak)' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch GTFS zip: ${res.status} ${res.statusText}`);
  }
  const sourceLastModified = res.headers.get('last-modified');
  const buf = new Uint8Array(await res.arrayBuffer());
  console.log(`[gtfs] Downloaded ${(buf.byteLength / 1024 / 1024).toFixed(2)} MB (Last-Modified: ${sourceLastModified ?? 'unknown'})`);

  const files = unzipSync(buf);
  const readTxt = (name: string) => {
    const raw = files[name];
    if (!raw) throw new Error(`Missing ${name} inside GTFS_files.zip`);
    return strFromU8(raw);
  };

  // 1. Stops
  const stopsCsv = parseCsv(readTxt('stops.txt'));
  const sIdxId = stopsCsv.headers.indexOf('stop_id');
  const sIdxName = stopsCsv.headers.indexOf('stop_name');
  const sIdxLat = stopsCsv.headers.indexOf('stop_lat');
  const sIdxLon = stopsCsv.headers.indexOf('stop_lon');

  const stops: StopRecord[] = [];
  const stopIdToIndex = new Map<string, number>();
  for (const row of stopsCsv.rows) {
    const id = row[sIdxId]?.trim();
    const name = row[sIdxName]?.trim();
    const lat = Number.parseFloat(row[sIdxLat]);
    const lon = Number.parseFloat(row[sIdxLon]);
    if (!id || !name || Number.isNaN(lat) || Number.isNaN(lon)) continue;
    stopIdToIndex.set(id, stops.length);
    stops.push({
      id,
      name,
      lat: Math.round(lat * 1e5) / 1e5,
      lon: Math.round(lon * 1e5) / 1e5,
    });
  }

  // 2. Routes
  const routesCsv = parseCsv(readTxt('routes.txt'));
  const rIdxId = routesCsv.headers.indexOf('route_id');
  const rIdxLong = routesCsv.headers.indexOf('route_long_name');
  const rIdxShort = routesCsv.headers.indexOf('route_short_name');

  const routes: RouteRecord[] = [];
  const routeIdToIndex = new Map<string, number>();
  for (const row of routesCsv.rows) {
    const id = row[rIdxId]?.trim();
    const name = (row[rIdxLong] || row[rIdxShort] || id || '').trim();
    if (!id) continue;
    routeIdToIndex.set(id, routes.length);
    routes.push({ id, name });
  }

  // 3. Calendar
  const calCsv = parseCsv(readTxt('calendar.txt'));
  const cIdxSvc = calCsv.headers.indexOf('service_id');
  const cIdxStart = calCsv.headers.indexOf('start_date');
  const cIdxEnd = calCsv.headers.indexOf('end_date');
  const dayCols = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(
    (d) => calCsv.headers.indexOf(d),
  );

  const serviceCal = new Map<string, CalendarWindow>();
  for (const row of calCsv.rows) {
    const svc = row[cIdxSvc]?.trim();
    if (!svc) continue;
    const start = Number.parseInt(row[cIdxStart], 10);
    const end = Number.parseInt(row[cIdxEnd], 10);
    let mask = 0;
    for (let b = 0; b < 7; b++) {
      if (row[dayCols[b]]?.trim() === '1') mask |= 1 << b;
    }
    if (mask > 0 && !Number.isNaN(start) && !Number.isNaN(end)) {
      serviceCal.set(svc, [start, end, mask]);
    }
  }

  // 4. Trips
  const tripsCsv = parseCsv(readTxt('trips.txt'));
  const tIdxRoute = tripsCsv.headers.indexOf('route_id');
  const tIdxSvc = tripsCsv.headers.indexOf('service_id');
  const tIdxId = tripsCsv.headers.indexOf('trip_id');
  const tIdxShort = tripsCsv.headers.indexOf('trip_short_name');
  const tIdxBikes = tripsCsv.headers.indexOf('bikes_allowed');
  const tIdxWc = tripsCsv.headers.indexOf('wheelchair_accessible');

  interface RawTripMeta {
    routeIdx: number;
    trainNum: string;
    bikes: GtfsTriState;
    wheelchair: GtfsTriState;
    cal: CalendarWindow;
  }
  const rawTrips = new Map<string, RawTripMeta>();
  for (const row of tripsCsv.rows) {
    const tripId = row[tIdxId]?.trim();
    const svcId = row[tIdxSvc]?.trim();
    const routeIdx = routeIdToIndex.get(row[tIdxRoute]?.trim() ?? '');
    const cal = serviceCal.get(svcId ?? '');
    if (!tripId || routeIdx === undefined || !cal) continue;
    const trainNum = (row[tIdxShort] || tripId).trim();
    const bikes = parseGtfsTriState(row[tIdxBikes]);
    const wheelchair = parseGtfsTriState(row[tIdxWc]);
    rawTrips.set(tripId, { routeIdx, trainNum, bikes, wheelchair, cal });
  }

  // 5. Stop times (stream line by line to keep memory tight)
  const stText = readTxt('stop_times.txt').replace(/^\uFEFF/, '');
  const stLines = stText.split(/\r?\n/);
  const stHdr = parseCsvLine(stLines[0] || '').map((h) => h.trim());
  const stIdxTrip = stHdr.indexOf('trip_id');
  const stIdxArr = stHdr.indexOf('arrival_time');
  const stIdxDep = stHdr.indexOf('departure_time');
  const stIdxStop = stHdr.indexOf('stop_id');
  const stIdxSeq = stHdr.indexOf('stop_sequence');

  interface StopTimeEntry {
    seq: number;
    stopIdx: number;
    arr: number;
    dep: number;
  }
  const tripStopsMap = new Map<string, StopTimeEntry[]>();
  for (let i = 1; i < stLines.length; i++) {
    const line = stLines[i];
    if (!line) continue;
    const cols = line.split(',');
    const tripId = cols[stIdxTrip];
    if (!rawTrips.has(tripId)) continue;
    const stopIdx = stopIdToIndex.get(cols[stIdxStop]);
    if (stopIdx === undefined) continue;
    const arr = parseTimeToMin(cols[stIdxArr]);
    const dep = parseTimeToMin(cols[stIdxDep]);
    const seq = Number.parseInt(cols[stIdxSeq], 10);
    let list = tripStopsMap.get(tripId);
    if (!list) {
      list = [];
      tripStopsMap.set(tripId, list);
    }
    list.push({ seq, stopIdx, arr, dep });
  }

  // 6. Deduplicate weekly-repeated trips into canonical CompactTrip records
  const dedupMap = new Map<string, CompactTrip>();
  for (const [tripId, meta] of rawTrips.entries()) {
    const list = tripStopsMap.get(tripId);
    if (!list || list.length < 2) continue;
    list.sort((a, b) => a.seq - b.seq);

    const s: number[] = [];
    const a: number[] = [];
    const d: number[] = [];
    for (const item of list) {
      let arr = item.arr;
      let dep = Math.max(arr, item.dep);
      if (d.length > 0) {
        const prevDep = d[d.length - 1];
        if (arr < prevDep) {
          arr = prevDep;
          if (dep < arr) dep = arr;
        }
      }
      s.push(item.stopIdx);
      a.push(arr);
      d.push(dep);
    }

    const sig = `${meta.trainNum}|${meta.routeIdx}|${meta.bikes}|${meta.wheelchair}|${s.join(',')}|${a.join(',')}|${d.join(',')}`;
    const existing = dedupMap.get(sig);
    if (existing) {
      existing.c.push(meta.cal);
    } else {
      let km = 0;
      for (let k = 1; k < s.length; k++) {
        const p1 = stops[s[k - 1]];
        const p2 = stops[s[k]];
        km += haversineKm(p1.lat, p1.lon, p2.lat, p2.lon) * RAIL_TORTUOSITY_FACTOR;
      }
      const tripStem = tripId.replace(/_\d+$/, '');
      dedupMap.set(sig, {
        n: meta.trainNum,
        id: tripStem,
        r: meta.routeIdx,
        b: meta.bikes,
        w: meta.wheelchair,
        s,
        a,
        d,
        c: [meta.cal],
        km: Math.round(km * 10) / 10,
      });
    }
  }

  const rawDedupTrips: CompactTrip[] = [];
  for (const trip of dedupMap.values()) {
    trip.c = mergeCalendarWindows(trip.c);
    rawDedupTrips.push(trip);
  }

  // Prune redundant partial-corridor GTFS duplicates that share the exact same train number,
  // active calendar coverage, and overlapping time window with a fuller trip (e.g. HŽPP train 2214
  // having both Koprivnica->Križevci 16:24 and Koprivnica->Zagreb GK 16:25 active simultaneously).
  const byTrainNum = new Map<string, CompactTrip[]>();
  for (const t of rawDedupTrips) {
    const list = byTrainNum.get(t.n);
    if (list) list.push(t);
    else byTrainNum.set(t.n, [t]);
  }
  const calendarSubsetOf = (sub: CalendarWindow[], sup: CalendarWindow[]): boolean =>
    sub.every(([s1, e1, m1]) =>
      sup.some(([s2, e2, m2]) => s2 <= s1 && e2 >= e1 && (m1 & m2) === m1),
    );
  const trips: CompactTrip[] = [];
  let prunedPartialDups = 0;
  for (const t of rawDedupTrips) {
    const peers = byTrainNum.get(t.n) ?? [];
    const dominated = peers.some((other) => {
      if (other === t || other.s.length <= t.s.length) return false;
      if (!calendarSubsetOf(t.c, other.c)) return false;
      return isOrderedTimeCompatibleSubTrip(t, other);
    });
    if (dominated) {
      prunedPartialDups++;
      continue;
    }
    trips.push(t);
  }
  if (prunedPartialDups > 0) {
    console.log(`[gtfs] Pruned ${prunedPartialDups} redundant partial-corridor duplicate trip(s).`);
  }
  trips.sort((x, y) => x.n.localeCompare(y.n, 'hr', { numeric: true }) || x.d[0] - y.d[0]);

  const bundle: ScheduleBundle = {
    version: new Date().toISOString().slice(0, 10),
    generatedAt: new Date().toISOString(),
    sourceLastModified,
    stops,
    routes,
    trips,
  };

  validateScheduleBundle(bundle);

  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  const json = JSON.stringify(bundle);
  await fs.writeFile(OUT_PATH, json, 'utf8');

  console.log(
    `[gtfs] Built ${OUT_PATH}: ${stops.length} stops, ${routes.length} routes, ${rawTrips.size} raw trips -> ${trips.length} deduplicated trips (${(json.length / 1024).toFixed(1)} KB uncompressed).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
