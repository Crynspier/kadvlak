import { Hono } from 'hono';
import { isAlertExpiredOnDate } from '../lib/alerts/alertMatcher';
import { parseHzppInfoHtml } from '../lib/alerts/hzppParser';
import { fetchBaguetteHzppTripUpdates } from '../lib/realtime/gtfsRtProtobuf';
import {
  buildActiveHzppTrainQuery,
  fetchHzppLiveDelays,
  matchHzppStationToStop,
  stabilizeSameStationDelay,
} from '../lib/realtime/hzppLive';
import { computeDelayDistributionStats, getDayTypeForDateStr } from '../lib/realtime/learning';
import { createRealtimeProvider } from '../lib/realtime/provider';
import { addDaysToDateStr, getZagrebNow } from '../lib/transit/calendar';
import { validateAndSnapPassengerPing } from '../lib/transit/crowdGps';
import type { RailSegmentsMap } from '../lib/transit/geometry';
import { deserializeBusRouteFromStorage } from '../lib/transit/polyline';
import { findTripForTrainOnDate } from '../lib/transit/position';
import type {
  ConfirmedStopRecord,
  CorridorStat,
  DayTypeBucket,
  LearnedProfilesBundle,
  LiveTrainTelemetry,
  PassengerGpsTelemetry,
  ScheduleBundle,
  ServiceAlert,
  TrainDelayHistory,
} from '../lib/transit/types';
import {
  loadLearnedProfilesFromD1,
  loadTodayConfirmedTrailsFromD1,
  loadTrainCompositionHistoryFromD1,
  recordLiveTransitionsToD1,
} from './learningStore';
import { loadNoticeDiagnosticsFromD1 } from './noticeDiagnosticsStore';
import {
  loadActiveNoticeItemMetaFromD1,
  loadNoticeChangeTimelineFromD1,
} from './noticeItemStore';
import {
  deletePassengerGpsPing,
  hashEphemeralPassengerSession,
  loadActivePassengerGpsByTrain,
  upsertPassengerGpsPing,
} from './passengerGpsStore';
import { resolveSpaRouteMeta, rewriteSpaHtmlMeta } from './seoMeta';
import { runAlertsAndRealtimeSync, type WorkerEnv } from './sync';

const app = new Hono<{ Bindings: WorkerEnv }>();

// Open CORS headers on read-only GET /api/* endpoints so community tools can freely reuse Kadvlak's open API
app.use('/api/*', async (c, next) => {
  if (c.req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    });
  }
  await next();
  if (c.req.method === 'GET') {
    c.header('Access-Control-Allow-Origin', '*');
  }
});

// Shared Cloudflare Edge Cache (caches.default) for public GET /api/* responses.
// Reduces Worker cold-start upstream fetches & D1 reads across concurrent visitors in the same PoP,
// while always bypassing for Kadvlak-Cron sampling and explicit ?force=1 / no-cache requests.
app.use('/api/*', async (c, next) => {
  if (c.req.method !== 'GET') {
    await next();
    return;
  }

  const ua = c.req.header('user-agent') || '';
  const reqCacheControl = c.req.header('cache-control') || '';
  const bypass =
    c.req.query('force') === '1' ||
    c.req.query('refresh') === '1' ||
    reqCacheControl.includes('no-cache') ||
    ua.startsWith('Kadvlak-Cron');

  const edgeCache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  if (bypass || !edgeCache) {
    await next();
    return;
  }

  const cacheKey = new Request(c.req.url, { method: 'GET' });
  try {
    const cached = await edgeCache.match(cacheKey);
    if (cached) {
      const hit = new Response(cached.body, cached);
      hit.headers.set('Access-Control-Allow-Origin', '*');
      hit.headers.set('X-Kadvlak-Cache', 'HIT');
      return hit;
    }
  } catch {
    // Edge cache unavailable in local dev/tests; fall through cleanly
  }

  await next();

  const resCacheControl = c.res.headers.get('cache-control') || '';
  if (
    c.res.status === 200 &&
    resCacheControl.includes('public') &&
    !resCacheControl.includes('no-cache')
  ) {
    try {
      const cloned = c.res.clone();
      const toCache = new Response(cloned.body, cloned);
      toCache.headers.set('Access-Control-Allow-Origin', '*');
      c.executionCtx.waitUntil(edgeCache.put(cacheKey, toCache).catch(() => {}));
    } catch {
      // No ExecutionContext or cache unavailable in test/dev environments
    }
  }
});

const RATE_WINDOW_SEC = 60;
const MAX_REFRESH_PER_WINDOW = 6;
const STALE_REVALIDATE_MS = 15 * 60 * 1000;
const BG_LOCK_MS = 90_000;
const LIVE_CACHE_TTL_MS = 45_000;
const LIVE_MIN_FORCE_MS = 20_000;
const BAGUETTE_CACHE_TTL_MS = 60_000;
const LEARNED_CACHE_TTL_MS = 10 * 60 * 1000;
const PASSENGER_GPS_CACHE_TTL_MS = 20_000;
const MAX_PASSENGER_GPS_PER_MIN = 16;

interface LiveSnapshotCache {
  live: Record<string, LiveTrainTelemetry>;
  /** null when upstream returned nothing: an empty answer is not a fresh one */
  updatedAt: string | null;
  provider: string;
  fetchedAtMs: number;
}

interface BaguetteCache {
  data: Record<string, LiveTrainTelemetry>;
  fetchedAtMs: number;
}

interface LearnedCacheEntry {
  bundle: LearnedProfilesBundle;
  fetchedAtMs: number;
}

interface PassengerGpsCache {
  byTrain: Record<string, PassengerGpsTelemetry>;
  fetchedAtMs: number;
}

let cachedScheduleBundle: ScheduleBundle | null = null;
let cachedRailSegments: RailSegmentsMap | null = null;
let cachedLiveSnapshot: LiveSnapshotCache | null = null;
let cachedBaguette: BaguetteCache | null = null;
let cachedPassengerGps: PassengerGpsCache | null = null;
let cachedTrailsDate: string | null = null;
let cachedTrailsByTrain: Record<string, Record<string, ConfirmedStopRecord>> = {};
const cachedLearnedByDayType = new Map<DayTypeBucket, LearnedCacheEntry>();

async function getWorkerScheduleBundle(
  env: WorkerEnv,
  originUrl?: string,
): Promise<ScheduleBundle | null> {
  if (cachedScheduleBundle) return cachedScheduleBundle;
  if (!env.ASSETS) return null;
  try {
    const assetUrl = originUrl
      ? new URL('/data/schedule.json', originUrl).toString()
      : 'https://assets.local/data/schedule.json';
    const res = await env.ASSETS.fetch(new Request(assetUrl));
    if (!res.ok) return null;
    cachedScheduleBundle = (await res.json()) as ScheduleBundle;
    return cachedScheduleBundle;
  } catch {
    return null;
  }
}

async function getWorkerRailSegments(
  env: WorkerEnv,
  originUrl?: string,
): Promise<RailSegmentsMap | null> {
  if (cachedRailSegments) return cachedRailSegments;
  if (!env.ASSETS) return null;
  try {
    const assetUrl = originUrl
      ? new URL('/data/rail-segments.json', originUrl).toString()
      : 'https://assets.local/data/rail-segments.json';
    const res = await env.ASSETS.fetch(new Request(assetUrl));
    if (!res.ok) return null;
    cachedRailSegments = (await res.json()) as RailSegmentsMap;
    return cachedRailSegments;
  } catch {
    return null;
  }
}

async function getActivePassengerGpsCached(
  db: D1Database | undefined,
): Promise<Record<string, PassengerGpsTelemetry>> {
  const nowMs = Date.now();
  if (cachedPassengerGps && nowMs - cachedPassengerGps.fetchedAtMs < PASSENGER_GPS_CACHE_TTL_MS) {
    return cachedPassengerGps.byTrain;
  }
  const byTrain = await loadActivePassengerGpsByTrain(db, nowMs);
  cachedPassengerGps = { byTrain, fetchedAtMs: nowMs };
  return byTrain;
}

function mergePassengerGpsIntoLive(
  baseLive: Record<string, LiveTrainTelemetry>,
  gpsByTrain: Record<string, PassengerGpsTelemetry>,
): { merged: Record<string, LiveTrainTelemetry>; hasPassengerGps: boolean } {
  const entries = Object.entries(gpsByTrain);
  if (entries.length === 0) {
    return { merged: baseLive, hasPassengerGps: false };
  }
  const merged: Record<string, LiveTrainTelemetry> = { ...baseLive };
  for (const [tn, gps] of entries) {
    const existing = merged[tn];
    if (existing) {
      // Preserve official HŽPP delay/confirmed stop/composition; overlay rail-snapped passenger GPS
      const hasOfficialGps = Boolean(existing.isGpsLive && !existing.passengerGps);
      merged[tn] = {
        ...existing,
        passengerGps: gps,
        ...(hasOfficialGps
          ? {}
          : {
              lat: gps.lat,
              lon: gps.lon,
              isGpsLive: true,
              provenance: 'live_gps' as const,
            }),
      };
    } else {
      merged[tn] = {
        trainNumber: tn,
        delayMinutes: null,
        lat: gps.lat,
        lon: gps.lon,
        isGpsLive: true,
        passengerGps: gps,
        provenance: 'live_gps',
        updatedAt: gps.updatedAt,
      };
    }
  }
  return { merged, hasPassengerGps: true };
}

async function getCachedLiveTelemetry(
  env: WorkerEnv,
  forceRefresh = false,
  originUrl?: string,
  executionCtx?: { waitUntil: (promise: Promise<unknown>) => void },
): Promise<LiveSnapshotCache> {
  const nowMs = Date.now();
  const minTtl = forceRefresh ? LIVE_MIN_FORCE_MS : LIVE_CACHE_TTL_MS;
  if (cachedLiveSnapshot && nowMs - cachedLiveSnapshot.fetchedAtMs < minTtl) {
    return cachedLiveSnapshot;
  }

  // Note: NEVER share an in-flight Promise across requests in Cloudflare Workers —
  // awaiting another request's fetch/D1 I/O throws "Cannot perform I/O on behalf of a different request"
  // and can permanently poison the isolate if the originating request disconnects.
  try {
    const npt = createRealtimeProvider(env);
    let live: Record<string, LiveTrainTelemetry> = {};
    let providerName = 'hzpp';
    let bundleForLearning: ScheduleBundle | null = null;
    const clock = getZagrebNow();

    if (npt.enabled) {
      bundleForLearning = await getWorkerScheduleBundle(env, originUrl);
      live = await npt.fetchAll(bundleForLearning);
      providerName = npt.name;
    }

    if (Object.keys(live).length === 0) {
      bundleForLearning = bundleForLearning ?? (await getWorkerScheduleBundle(env, originUrl));
      if (bundleForLearning) {
        const queryTrains = buildActiveHzppTrainQuery(
          bundleForLearning,
          clock.dateStr,
          clock.minutesOfDay,
        );
        const baguettePromise =
          cachedBaguette && nowMs - cachedBaguette.fetchedAtMs < BAGUETTE_CACHE_TTL_MS
            ? Promise.resolve(cachedBaguette.data)
            : fetchBaguetteHzppTripUpdates(bundleForLearning).then((res) => {
                if (Object.keys(res).length > 0) {
                  cachedBaguette = { data: res, fetchedAtMs: Date.now() };
                }
                return res;
              });

        const [hzppLive, baguetteLive] = await Promise.all([
          queryTrains.length > 0 ? fetchHzppLiveDelays(queryTrains) : Promise.resolve({}),
          baguettePromise,
        ]);

        const hzppCount = Object.keys(hzppLive).length;
        const bagCount = Object.keys(baguetteLive).length;

        if (hzppCount > 0) {
          // Primary = direct official HŽPP feed; enrich with live rolling stock (composition)
          // from Baguette GTFS-RT without ever overwriting HŽPP delays or station confirmations.
          live = { ...hzppLive };
          for (const [tn, bag] of Object.entries(baguetteLive)) {
            if (live[tn]) {
              if (bag.composition) {
                live[tn] = {
                  ...live[tn],
                  composition: bag.composition,
                };
              }
              if (bag.isGpsLive && bag.lat !== null && bag.lon !== null) {
                live[tn] = {
                  ...live[tn],
                  lat: bag.lat,
                  lon: bag.lon,
                  isGpsLive: true,
                  provenance: 'live_gps',
                };
              }
            } else {
              // Graceful fill for active trains present in GTFS-RT but omitted from HŽPP batch
              live[tn] = bag;
            }
          }
          providerName = 'hzpp';
        } else if (bagCount > 0) {
          // Graceful fallback if prodaja.hzpp.hr is temporarily unreachable
          live = baguetteLive;
          providerName = 'gtfs-rt';
        }
      }
    }

    // If upstream temporarily returned empty but we have a recent (<5 min) snapshot, keep serving it
    if (
      Object.keys(live).length === 0 &&
      cachedLiveSnapshot &&
      nowMs - cachedLiveSnapshot.fetchedAtMs < 5 * 60_000
    ) {
      return cachedLiveSnapshot;
    }

    const updatedAt = new Date().toISOString();

    // Sync today's (and overnight yesterday's) confirmed-station trails from D1 on every 45s refresh
    if (Object.keys(live).length > 0) {
      const prevDateStr = addDaysToDateStr(clock.dateStr, -1);
      if (cachedTrailsDate !== clock.dateStr) {
        // Keep yesterday's overnight trail keys alive past 00:00; prune anything older
        const keepPrefix1 = `${clock.dateStr}|`;
        const keepPrefix2 = `${prevDateStr}|`;
        for (const k of Object.keys(cachedTrailsByTrain)) {
          if (!k.startsWith(keepPrefix1) && !k.startsWith(keepPrefix2)) {
            delete cachedTrailsByTrain[k];
          }
        }
        cachedTrailsDate = clock.dateStr;
      }
      const dbTrails = env.DB
        ? await loadTodayConfirmedTrailsFromD1(
            env.DB,
            clock.dateStr,
            clock.minutesOfDay < 780 ? prevDateStr : undefined,
          )
        : { today: {}, prev: {} };
      const b = bundleForLearning ?? (await getWorkerScheduleBundle(env, originUrl));
      for (const [tn, item] of Object.entries(live)) {
        let m = b ? findTripForTrainOnDate(b, tn, clock.dateStr) : null;
        let effNowMin = clock.minutesOfDay;
        let isOvernight = false;
        if (b && clock.minutesOfDay < 780) {
          const prevM = findTripForTrainOnDate(b, tn, prevDateStr);
          if (
            prevM &&
            prevM.activeToday &&
            prevM.trip.a[prevM.trip.a.length - 1] >= 1440 &&
            clock.minutesOfDay + 1440 <= prevM.trip.a[prevM.trip.a.length - 1] + 180
          ) {
            const todayStart = m && m.activeToday ? m.trip.d[0] : Infinity;
            if (clock.minutesOfDay < todayStart - 30) {
              m = prevM;
              effNowMin = clock.minutesOfDay + 1440;
              isOvernight = true;
            }
          }
        }
        const effServiceDate = isOvernight ? prevDateStr : clock.dateStr;
        const cacheKey = `${effServiceDate}|${tn}`;
        const dbTrailForTrain = isOvernight ? dbTrails.prev[tn] : dbTrails.today[tn];
        const existingTrail: Record<string, ConfirmedStopRecord> = {
          ...(dbTrailForTrain ?? {}),
          ...(cachedTrailsByTrain[cacheKey] ?? {}),
        };
        if (b && item.confirmedStopName && item.delayMinutes !== null && m && m.activeToday) {
          const matched = matchHzppStationToStop(item.confirmedStopName, b, m.trip.s);
          if (matched && matched.tripPos >= 0) {
            const prevRec = existingTrail[matched.stopId];
            const stabilizedDelay = stabilizeSameStationDelay(
              prevRec?.delayMin,
              item.delayMinutes,
              m.trip.d[matched.tripPos],
              effNowMin,
            );
            if (stabilizedDelay !== null) {
              item.delayMinutes = stabilizedDelay;
              existingTrail[matched.stopId] = {
                delayMin: stabilizedDelay,
                observedMin: prevRec?.observedMin ?? effNowMin,
              };
            }
          }
        }
        if (Object.keys(existingTrail).length > 0) {
          cachedTrailsByTrain[cacheKey] = existingTrail;
          item.confirmedStops = existingTrail;
        }
      }
    }

    const snap: LiveSnapshotCache = {
      live,
      updatedAt: Object.keys(live).length > 0 ? updatedAt : null,
      provider: providerName,
      fetchedAtMs: Date.now(),
    };
    if (Object.keys(live).length > 0) {
      cachedLiveSnapshot = snap;
    }

    // Record station transitions & daily delay profiles asynchronously without adding latency to /api/live
    if (env.DB && Object.keys(live).length > 0 && executionCtx) {
      const recordTask = (async () => {
        try {
          const b = bundleForLearning ?? (await getWorkerScheduleBundle(env, originUrl));
          await recordLiveTransitionsToD1(env.DB, b, live, clock.dateStr, updatedAt);
        } catch {
          // Non-fatal background D1 logging error
        }
      })();
      try {
        executionCtx.waitUntil(recordTask);
      } catch {
        // Non-Worker environment fallback
      }
    }

    return snap;
  } catch {
    if (cachedLiveSnapshot) return cachedLiveSnapshot;
    return {
      live: {},
      updatedAt: null,
      provider: 'hzpp',
      fetchedAtMs: Date.now(),
    };
  }
}

async function checkRateLimit(
  db: D1Database | undefined,
  bucket: string,
  limit: number,
  windowSec: number,
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  if (!db) return { allowed: true, retryAfterSec: 0 };
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    const existing = await db
      .prepare('SELECT count, window_start FROM rate_limits WHERE bucket = ?')
      .bind(bucket)
      .first<{ count: number; window_start: number }>();

    if (!existing || nowSec - existing.window_start >= windowSec) {
      await db
        .prepare(
          `INSERT INTO rate_limits (bucket, count, window_start)
           VALUES (?, 1, ?)
           ON CONFLICT(bucket) DO UPDATE SET count = 1, window_start = excluded.window_start`,
        )
        .bind(bucket, nowSec)
        .run();
      return { allowed: true, retryAfterSec: 0 };
    }

    if (existing.count >= limit) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, windowSec - (nowSec - existing.window_start)),
      };
    }

    await db
      .prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket = ?')
      .bind(bucket)
      .run();
    return { allowed: true, retryAfterSec: 0 };
  } catch {
    return { allowed: true, retryAfterSec: 0 };
  }
}

function safeJsonArray<T>(raw: unknown): T[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as T[]) : undefined;
  } catch {
    return undefined;
  }
}

function rowToAlert(row: Record<string, unknown>): ServiceAlert {
  const changes = safeJsonArray<string>(row.changes_json);
  const corridorStopIds = safeJsonArray<string>(row.corridor_stop_ids_json);
  const corridorStopNames = safeJsonArray<string>(row.corridor_stop_names_json);
  const busStopLocations = safeJsonArray<string>(row.bus_stop_locations_json);
  const decodedBus = deserializeBusRouteFromStorage(row.bus_route_coords_json);
  const busRouteCoords = decodedBus.coords;
  const busStopPoints = decodedBus.stopPoints;
  const dailyBusRoutes = decodedBus.subRoutes;

  return {
    id: String(row.id),
    category: (row.category as ServiceAlert['category']) || 'daily',
    title: String(row.title),
    summary: String(row.summary),
    ...(changes ? { changes } : {}),
    ...(row.time_window ? { timeWindow: String(row.time_window) } : {}),
    ...(row.impact_type ? { impactType: String(row.impact_type) as ServiceAlert['impactType'] } : {}),
    corridor: row.corridor ? String(row.corridor) : null,
    isReplacementBus: Number(row.is_replacement_bus) === 1,
    trainNumbers: safeJsonArray<string>(row.train_numbers_json) ?? [],
    stopNames: safeJsonArray<string>(row.stop_names_json) ?? [],
    ...(corridorStopIds ? { corridorStopIds } : {}),
    ...(corridorStopNames ? { corridorStopNames } : {}),
    ...(busStopLocations ? { busStopLocations } : {}),
    ...(busRouteCoords ? { busRouteCoords } : {}),
    ...(busStopPoints ? { busStopPoints } : {}),
    ...(dailyBusRoutes ? { dailyBusRoutes } : {}),
    ...(row.bus_distance_km !== null && row.bus_distance_km !== undefined
      ? { busDistanceKm: Number(row.bus_distance_km) }
      : {}),
    ...(row.bus_duration_min !== null && row.bus_duration_min !== undefined
      ? { busDurationMin: Number(row.bus_duration_min) }
      : {}),
    delayMinutes:
      row.delay_minutes === null || row.delay_minutes === undefined ? null : Number(row.delay_minutes),
    validFrom: row.valid_from ? String(row.valid_from) : null,
    validTo: row.valid_to ? String(row.valid_to) : null,
    sourceUrl: String(row.source_url || 'https://www.hzpp.hr/hr/informacije?type=info'),
    lastSeenAt: String(row.last_seen_at),
  };
}

app.get('/api', (c) => {
  return c.json(
    {
      service: 'kadvlak',
      license: 'MIT',
      repository: 'https://github.com/Crynspier/kadvlak',
      disclaimer: 'Independent open-source passenger tool; not affiliated with HŽ Putnički prijevoz.',
      docs: '/llms.txt',
      endpoints: {
        status: { path: '/api/status', cacheSec: 30, description: 'Service health & active alert count' },
        live: {
          path: '/api/live',
          cacheSec: 45,
          description: 'Live train delays, confirmed stations, today trails, and rolling-stock compositions',
        },
        trainLive: {
          path: '/api/train/{trainNumber}/live',
          cacheSec: 30,
          description: 'Live telemetry for a single train number',
        },
        alerts: {
          path: '/api/alerts',
          cacheSec: 60,
          description: 'Active HŽPP service alerts, track works, and replacement bus corridors',
        },
        learned: {
          path: '/api/learned?date=YYYY-MM-DD',
          cacheSec: 1800,
          description: 'EWMA learned segment travel drift and train delay profiles',
        },
        corridorStats: {
          path: '/api/stats/corridors',
          cacheSec: 120,
          description: '30-day corridor disruption & bus replacement summary',
        },
        trainStats: {
          path: '/api/stats/train/{trainNumber}',
          cacheSec: 120,
          description: '30-day delay history and observed rolling-stock compositions for a train',
        },
      },
      staticData: {
        schedule: '/data/schedule.json',
        railSegments: '/data/rail-segments.json',
      },
    },
    200,
    {
      'Cache-Control': 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
    },
  );
});

app.get('/api/status', async (c) => {
  const provider = createRealtimeProvider(c.env);
  let lastSync: string | null = null;
  let activeAlerts = 0;

  if (c.env.DB) {
    try {
      const meta = await c.env.DB.prepare(
        "SELECT updated_at FROM sync_meta WHERE key = 'alerts_last_sync'",
      ).first<{ updated_at: string }>();
      lastSync = meta?.updated_at ?? null;
      const cnt = await c.env.DB.prepare(
        'SELECT COUNT(*) as total FROM service_alerts WHERE active = 1',
      ).first<{ total: number }>();
      activeAlerts = Number(cnt?.total ?? 0);
    } catch {
      // D1 may not be migrated yet in local dev
    }
  }

  return c.json(
    {
      service: 'kadvlak',
      alertsLastSync: lastSync,
      activeAlerts,
      realtimeProvider: provider.enabled ? provider.name : 'hzpp',
      realtimeEnabled: true,
    },
    200,
    { 'Cache-Control': 'public, max-age=30' },
  );
});

app.get('/api/live', async (c) => {
  let force = c.req.query('force') === '1';
  if (force) {
    // ?force=1 skips the edge cache and reaches HŽPP, so it gets the same limit as POST /api/refresh
    const ip = c.req.header('cf-connecting-ip') || 'local';
    const rl = await checkRateLimit(c.env.DB, `live:${ip}`, MAX_REFRESH_PER_WINDOW, RATE_WINDOW_SEC);
    force = rl.allowed;
  }
  let ctx: { waitUntil: (promise: Promise<unknown>) => void } | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  const [snap, gpsByTrain] = await Promise.all([
    getCachedLiveTelemetry(c.env, force, c.req.url, ctx),
    getActivePassengerGpsCached(c.env.DB),
  ]);
  const { merged, hasPassengerGps } = mergePassengerGpsIntoLive(snap.live, gpsByTrain);
  const liveCount = Object.keys(merged).length;
  return c.json(
    {
      provider: snap.provider,
      realtimeEnabled: true,
      updatedAt: snap.updatedAt ?? (hasPassengerGps ? new Date().toISOString() : null),
      count: liveCount,
      live: merged,
    },
    200,
    {
      'Cache-Control': force || liveCount === 0 ? 'no-store' : 'public, max-age=45, s-maxage=45',
    },
  );
});

app.post('/api/passenger-gps', async (c) => {
  const ip = c.req.header('cf-connecting-ip') || 'local';
  const rl = await checkRateLimit(
    c.env.DB,
    `pgps:${ip}`,
    MAX_PASSENGER_GPS_PER_MIN,
    RATE_WINDOW_SEC,
  );
  if (!rl.allowed) {
    return c.json(
      { accepted: false, reason: 'rate_limited', retryAfterSec: rl.retryAfterSec },
      429,
      { 'Cache-Control': 'no-store', 'Retry-After': String(rl.retryAfterSec) },
    );
  }

  let body: {
    trainNumber?: unknown;
    sessionId?: unknown;
    lat?: unknown;
    lon?: unknown;
    accuracyM?: unknown;
    speedKmh?: unknown;
    headingDeg?: unknown;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ accepted: false, reason: 'invalid_json' }, 400, { 'Cache-Control': 'no-store' });
  }

  const trainNumber = typeof body.trainNumber === 'string' ? body.trainNumber.trim() : '';
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!trainNumber || !sessionId) {
    return c.json({ accepted: false, reason: 'missing_fields' }, 400, { 'Cache-Control': 'no-store' });
  }

  const [bundle, railSegments, liveSnap] = await Promise.all([
    getWorkerScheduleBundle(c.env, c.req.url),
    getWorkerRailSegments(c.env, c.req.url),
    getCachedLiveTelemetry(c.env, false, c.req.url),
  ]);
  if (!bundle) {
    return c.json({ accepted: false, reason: 'schedule_unavailable' }, 503, {
      'Cache-Control': 'no-store',
    });
  }

  const clock = getZagrebNow();
  const officialLive = liveSnap.live[trainNumber] ?? null;
  const validated = validateAndSnapPassengerPing(
    bundle,
    railSegments,
    {
      trainNumber,
      lat: Number(body.lat),
      lon: Number(body.lon),
      accuracyM:
        body.accuracyM === null || body.accuracyM === undefined ? null : Number(body.accuracyM),
      speedKmh:
        body.speedKmh === null || body.speedKmh === undefined ? null : Number(body.speedKmh),
      headingDeg:
        body.headingDeg === null || body.headingDeg === undefined ? null : Number(body.headingDeg),
    },
    clock.dateStr,
    clock.minutesOfDay,
    officialLive,
  );

  if (!validated.ok) {
    // If a previously sharing rider just walked off the track (>250 m), switched onto an opposing
    // train, or fell out of the corridor window, immediately evict their stale ping from D1!
    if (
      validated.reason === 'off_track' ||
      validated.reason === 'wrong_direction' ||
      validated.reason === 'out_of_corridor_window' ||
      validated.reason === 'train_not_running'
    ) {
      const prevDateStr = addDaysToDateStr(clock.dateStr, -1);
      await Promise.all([
        deletePassengerGpsPing(
          c.env.DB,
          hashEphemeralPassengerSession(sessionId, clock.dateStr),
          trainNumber,
        ),
        deletePassengerGpsPing(
          c.env.DB,
          hashEphemeralPassengerSession(sessionId, prevDateStr),
          trainNumber,
        ),
      ]);
      cachedPassengerGps = null;
    }
    return c.json(
      {
        accepted: false,
        reason: validated.reason,
        ...(validated.distMeters !== undefined ? { distMeters: validated.distMeters } : {}),
      },
      200,
      { 'Cache-Control': 'no-store' },
    );
  }

  const sessionHash = hashEphemeralPassengerSession(sessionId, validated.serviceDate);
  await upsertPassengerGpsPing(c.env.DB, validated, sessionHash);
  cachedPassengerGps = null;
  const freshAgg = await getActivePassengerGpsCached(c.env.DB);
  const contributorCount = freshAgg[validated.trainNumber]?.contributorCount ?? 1;

  // Purge PoP edge cache for /api/live and this train's live endpoint so others see the snapped GPS immediately
  const edgeCache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  if (edgeCache) {
    try {
      const origin = new URL(c.req.url).origin;
      const purge = Promise.all([
        edgeCache.delete(new Request(`${origin}/api/live`, { method: 'GET' })),
        edgeCache.delete(
          new Request(`${origin}/api/train/${encodeURIComponent(trainNumber)}/live`, {
            method: 'GET',
          }),
        ),
      ]).catch(() => {});
      c.executionCtx.waitUntil(purge);
    } catch {
      // Non-Worker environment fallback
    }
  }

  return c.json(
    {
      accepted: true,
      trainNumber: validated.trainNumber,
      snappedLat: validated.snappedLat,
      snappedLon: validated.snappedLon,
      distMeters: validated.distMeters,
      contributorCount,
      passengerGps: freshAgg[validated.trainNumber] ?? null,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

app.delete('/api/passenger-gps', async (c) => {
  let body: { trainNumber?: unknown; sessionId?: unknown } = {};
  try {
    body = await c.req.json();
  } catch {
    // Allow query params fallback
  }
  const trainNumber =
    typeof body.trainNumber === 'string'
      ? body.trainNumber.trim()
      : (c.req.query('trainNumber') ?? '').trim();
  const sessionId =
    typeof body.sessionId === 'string'
      ? body.sessionId.trim()
      : (c.req.query('sessionId') ?? '').trim();

  if (sessionId) {
    const clock = getZagrebNow();
    const prevDateStr = addDaysToDateStr(clock.dateStr, -1);
    await Promise.all([
      deletePassengerGpsPing(
        c.env.DB,
        hashEphemeralPassengerSession(sessionId, clock.dateStr),
        trainNumber || undefined,
      ),
      deletePassengerGpsPing(
        c.env.DB,
        hashEphemeralPassengerSession(sessionId, prevDateStr),
        trainNumber || undefined,
      ),
    ]);
    cachedPassengerGps = null;
    if (trainNumber) {
      const edgeCache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
      if (edgeCache) {
        try {
          const origin = new URL(c.req.url).origin;
          const purge = Promise.all([
            edgeCache.delete(new Request(`${origin}/api/live`, { method: 'GET' })),
            edgeCache.delete(
              new Request(`${origin}/api/train/${encodeURIComponent(trainNumber)}/live`, {
                method: 'GET',
              }),
            ),
          ]).catch(() => {});
          c.executionCtx.waitUntil(purge);
        } catch {
          // Non-Worker environment fallback
        }
      }
    }
  }

  return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' });
});

app.get('/api/learned', async (c) => {
  const dateParam = c.req.query('date');
  const dayType: DayTypeBucket =
    dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)
      ? getDayTypeForDateStr(dateParam)
      : getDayTypeForDateStr(getZagrebNow().dateStr);

  const nowMs = Date.now();
  const hit = cachedLearnedByDayType.get(dayType);
  if (hit && nowMs - hit.fetchedAtMs < LEARNED_CACHE_TTL_MS) {
    return c.json(hit.bundle, 200, { 'Cache-Control': 'public, max-age=1800, s-maxage=1800' });
  }

  const bundle = await loadLearnedProfilesFromD1(c.env.DB, dayType);
  const hasData =
    bundle.updatedAt !== null ||
    Object.keys(bundle.segments).length > 0 ||
    Object.keys(bundle.trains).length > 0;
  if (hasData) {
    cachedLearnedByDayType.set(dayType, { bundle, fetchedAtMs: nowMs });
  }
  return c.json(bundle, 200, {
    'Cache-Control': hasData ? 'public, max-age=1800, s-maxage=1800' : 'no-store',
  });
});

app.get('/api/alerts', async (c) => {
  let alerts: ServiceAlert[] = [];
  let updatedAt: string | null = null;
  let revalidating = false;

  if (c.env.DB) {
    try {
      const res = await c.env.DB.prepare(
        `SELECT * FROM service_alerts WHERE active = 1
         ORDER BY CASE category WHEN 'disruption' THEN 0 WHEN 'daily' THEN 1 ELSE 2 END, last_seen_at DESC`,
      ).all();
      const todayStr = getZagrebNow().dateStr;
      const itemMetaByAlert = await loadActiveNoticeItemMetaFromD1(c.env.DB, todayStr);
      alerts = (res.results ?? [])
        .map((r) => {
          const alert = rowToAlert(r as Record<string, unknown>);
          const metaMap = itemMetaByAlert[alert.id];
          return metaMap ? { ...alert, itemMeta: metaMap } : alert;
        })
        .filter((a) => !isAlertExpiredOnDate(a, todayStr));
      const meta = await c.env.DB.prepare(
        "SELECT updated_at FROM sync_meta WHERE key = 'alerts_last_sync'",
      ).first<{ updated_at: string }>();
      updatedAt = meta?.updated_at ?? null;

      // Non-blocking stale-while-revalidate: if D1 data is >15 min old, refresh in background
      // (protects against GitHub Actions free-tier cron delays without slowing down visitors!)
      const ageMs = updatedAt ? Date.now() - new Date(updatedAt).getTime() : Infinity;
      if (ageMs > STALE_REVALIDATE_MS) {
        revalidating = true;
        const lock = await c.env.DB.prepare(
          "SELECT updated_at FROM sync_meta WHERE key = 'alerts_bg_lock'",
        ).first<{ updated_at: string }>();
        const lockAge = lock?.updated_at ? Date.now() - new Date(lock.updated_at).getTime() : Infinity;
        if (lockAge > BG_LOCK_MS) {
          const nowIso = new Date().toISOString();
          await c.env.DB.prepare(
            `INSERT INTO sync_meta (key, value, updated_at)
             VALUES ('alerts_bg_lock', '1', ?)
             ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at`,
          )
            .bind(nowIso)
            .run();
          try {
            c.executionCtx.waitUntil(runAlertsAndRealtimeSync(c.env, c.req.url));
          } catch {
            // No ExecutionContext in non-Worker test environments
          }
        }
      }
    } catch {
      // Fallback to direct live fetch below
    }
  }

  // Cold-start fallback if D1 has no records yet
  if (alerts.length === 0) {
    const url = c.env.HZPP_ALERTS_URL || 'https://www.hzpp.hr/hr/informacije?type=info';
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Kadvlak-Worker/1.0' },
      });
      if (res.ok) {
        updatedAt = new Date().toISOString();
        const todayStr = getZagrebNow().dateStr;
        alerts = parseHzppInfoHtml(await res.text(), url, updatedAt).filter(
          (a) => !isAlertExpiredOnDate(a, todayStr),
        );
        revalidating = false;
      }
    } catch {
      // Return empty cleanly when upstream is unreachable
    }
  }

  return c.json(
    { alerts, updatedAt, ...(revalidating ? { revalidating: true } : {}) },
    200,
    { 'Cache-Control': revalidating || updatedAt === null ? 'no-store' : 'public, max-age=60' },
  );
});

app.post('/api/refresh', async (c) => {
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'local';
  const rl = await checkRateLimit(c.env.DB, `refresh:${ip}`, MAX_REFRESH_PER_WINDOW, RATE_WINDOW_SEC);
  if (!rl.allowed) {
    return c.json(
      { error: 'rate_limited', retryAfterSec: rl.retryAfterSec },
      429,
      { 'Retry-After': String(rl.retryAfterSec) },
    );
  }

  // Enforce a global 90-second freshness gate so manual refreshes never hammer HŽPP
  if (c.env.DB) {
    try {
      const meta = await c.env.DB.prepare(
        "SELECT updated_at FROM sync_meta WHERE key = 'alerts_last_sync'",
      ).first<{ updated_at: string }>();
      if (meta?.updated_at) {
        const ageMs = Date.now() - new Date(meta.updated_at).getTime();
        if (ageMs < 90_000) {
          const res = await c.env.DB.prepare(
            `SELECT * FROM service_alerts WHERE active = 1
             ORDER BY CASE category WHEN 'disruption' THEN 0 WHEN 'daily' THEN 1 ELSE 2 END, last_seen_at DESC`,
          ).all();
          const todayStr = getZagrebNow().dateStr;
          const itemMetaByAlert = await loadActiveNoticeItemMetaFromD1(c.env.DB, todayStr);
          const alerts = (res.results ?? [])
            .map((r) => {
              const alert = rowToAlert(r as Record<string, unknown>);
              const metaMap = itemMetaByAlert[alert.id];
              return metaMap ? { ...alert, itemMeta: metaMap } : alert;
            })
            .filter((a) => !isAlertExpiredOnDate(a, todayStr));
          return c.json({
            refreshedFromUpstream: false,
            updatedAt: meta.updated_at,
            alerts,
          });
        }
      }
    } catch {
      // Proceed to fresh sync
    }
  }

  const sync = await runAlertsAndRealtimeSync(c.env, c.req.url);

  // Purge edge-cached /api/alerts and /api/status in this PoP so subsequent GETs see the fresh sync immediately
  const edgeCache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  if (edgeCache) {
    try {
      const origin = new URL(c.req.url).origin;
      const purge = Promise.all([
        edgeCache.delete(new Request(`${origin}/api/alerts`, { method: 'GET' })),
        edgeCache.delete(new Request(`${origin}/api/status`, { method: 'GET' })),
      ]).catch(() => {});
      c.executionCtx.waitUntil(purge);
    } catch {
      // Non-Worker environment fallback
    }
  }
  let alerts: ServiceAlert[] = [];
  if (c.env.DB) {
    try {
      const res = await c.env.DB.prepare(
        `SELECT * FROM service_alerts WHERE active = 1
         ORDER BY CASE category WHEN 'disruption' THEN 0 WHEN 'daily' THEN 1 ELSE 2 END, last_seen_at DESC`,
      ).all();
      const todayStr = getZagrebNow().dateStr;
      const itemMetaByAlert = await loadActiveNoticeItemMetaFromD1(c.env.DB, todayStr);
      alerts = (res.results ?? [])
        .map((r) => {
          const alert = rowToAlert(r as Record<string, unknown>);
          const metaMap = itemMetaByAlert[alert.id];
          return metaMap ? { ...alert, itemMeta: metaMap } : alert;
        })
        .filter((a) => !isAlertExpiredOnDate(a, todayStr));
    } catch {
      alerts = [];
    }
  }

  return c.json({
    refreshedFromUpstream: true,
    updatedAt: sync.updatedAt,
    alerts,
  });
});

app.get('/api/train/:trainNumber/live', async (c) => {
  const trainNumber = c.req.param('trainNumber').trim();
  let ctx: { waitUntil: (promise: Promise<unknown>) => void } | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  const [snap, gpsByTrain] = await Promise.all([
    getCachedLiveTelemetry(c.env, false, c.req.url, ctx),
    getActivePassengerGpsCached(c.env.DB),
  ]);
  const { merged } = mergePassengerGpsIntoLive(snap.live, gpsByTrain);
  const telemetry = merged[trainNumber] ?? null;
  return c.json(
    {
      trainNumber,
      telemetry,
      provider: snap.provider,
      realtimeEnabled: true,
      updatedAt: snap.updatedAt,
    },
    200,
    { 'Cache-Control': 'public, max-age=30' },
  );
});

app.get('/api/stats/corridors', async (c) => {
  const stats: CorridorStat[] = [];
  if (c.env.DB) {
    try {
      const res = await c.env.DB.prepare(
        `SELECT
          corridor,
          COUNT(DISTINCT service_date) AS alert_days,
          SUM(is_replacement_bus) AS bus_count,
          COUNT(*) AS observations,
          MAX(delay_minutes) AS max_delay,
          ROUND(AVG(CASE WHEN delay_minutes > 0 THEN delay_minutes END), 1) AS avg_delay,
          MAX(observed_at) AS last_incident_at
        FROM delay_observations
        WHERE corridor IS NOT NULL
          AND service_date >= date('now', '-30 days')
        GROUP BY corridor
        ORDER BY alert_days DESC, bus_count DESC, max_delay DESC
        LIMIT 25`,
      ).all();

      for (const r of res.results ?? []) {
        const row = r as Record<string, unknown>;
        stats.push({
          corridor: String(row.corridor),
          alertDays: Number(row.alert_days ?? 0),
          busReplacementCount: Number(row.bus_count ?? 0),
          observations: Number(row.observations ?? 0),
          maxDelayMinutes: Number(row.max_delay ?? 0),
          avgDelayMinutes: Number(row.avg_delay ?? 0),
          lastIncidentAt: String(row.last_incident_at ?? ''),
        });
      }
    } catch {
      // Empty stats when D1 is uninitialized
    }
  }

  return c.json(
    { daysWindow: 30, corridors: stats },
    200,
    { 'Cache-Control': 'public, max-age=120' },
  );
});

app.get('/api/stats/train/:trainNumber', async (c) => {
  const trainNumber = c.req.param('trainNumber').trim();
  const history: TrainDelayHistory = {
    trainNumber,
    daysWindow: 30,
    observations: 0,
    busReplacementDays: 0,
    avgDelayMinutes: 0,
    maxDelayMinutes: 0,
    recent: [],
  };

  if (c.env.DB) {
    try {
      const summary = await c.env.DB.prepare(
        `SELECT
          COUNT(*) AS observations,
          COUNT(DISTINCT CASE WHEN is_replacement_bus = 1 THEN service_date END) AS bus_days,
          ROUND(AVG(CASE WHEN delay_minutes > 0 THEN delay_minutes END), 1) AS avg_delay,
          MAX(delay_minutes) AS max_delay
        FROM delay_observations
        WHERE train_number = ?
          AND service_date >= date('now', '-30 days')`,
      )
        .bind(trainNumber)
        .first<Record<string, unknown>>();

      const recent = await c.env.DB.prepare(
        `SELECT service_date, delay_minutes, is_replacement_bus, source, note
         FROM delay_observations
         WHERE train_number = ?
           AND service_date >= date('now', '-30 days')
         ORDER BY service_date DESC, id DESC
         LIMIT 20`,
      )
        .bind(trainNumber)
        .all();

      if (summary) {
        history.observations = Number(summary.observations ?? 0);
        history.busReplacementDays = Number(summary.bus_days ?? 0);
        history.avgDelayMinutes = Number(summary.avg_delay ?? 0);
        history.maxDelayMinutes = Number(summary.max_delay ?? 0);
      }
      history.recent = (recent.results ?? []).map((r) => {
        const row = r as Record<string, unknown>;
        return {
          serviceDate: String(row.service_date),
          delayMinutes: Number(row.delay_minutes ?? 0),
          isReplacementBus: Number(row.is_replacement_bus) === 1,
          source: String(row.source),
          note: row.note ? String(row.note) : null,
        };
      });

      const dailyMaxRes = await c.env.DB.prepare(
        `SELECT service_date, MAX(delay_minutes) AS max_delay
         FROM delay_observations
         WHERE train_number = ?
           AND is_replacement_bus = 0
           AND service_date >= date('now', '-30 days')
         GROUP BY service_date
         ORDER BY service_date DESC`,
      )
        .bind(trainNumber)
        .all();

      const learnedSummary = await c.env.DB.prepare(
        `SELECT
          SUM(on_time_count + early_count) AS on_time_runs,
          SUM(late_count) AS late_runs,
          SUM(sample_count) AS total_runs
         FROM learned_train_profiles
         WHERE train_number = ?`,
      )
        .bind(trainNumber)
        .first<Record<string, unknown>>()
        .catch(() => null);

      const todayStr = getZagrebNow().dateStr;
      const cutoff7d = addDaysToDateStr(todayStr, -6);
      const dailyRows = (dailyMaxRes.results ?? []).map((r) => {
        const row = r as Record<string, unknown>;
        return {
          serviceDate: String(row.service_date),
          maxDelay: Number(row.max_delay ?? 0),
        };
      });

      const delays30d = dailyRows.map((r) => r.maxDelay);
      const delays7d = dailyRows
        .filter((r) => r.serviceDate >= cutoff7d)
        .map((r) => r.maxDelay);

      // Fold confirmed on-time/early runs from learned_train_profiles (since delay_observations only logs >= 3m)
      const onTimeRuns = Number(learnedSummary?.on_time_runs ?? 0);
      const existingZero30 = delays30d.filter((d) => d <= 0).length;
      const extraOnTime30 = Math.max(0, Math.min(30 - delays30d.length, onTimeRuns - existingZero30));
      for (let k = 0; k < extraOnTime30; k++) delays30d.push(0);

      if (delays7d.length > 0 || extraOnTime30 > 0) {
        const onTimeShare =
          delays30d.length > 0 ? delays30d.filter((d) => d <= 0).length / delays30d.length : 0;
        const estOnTime7 = Math.max(
          0,
          Math.min(
            7 - delays7d.length,
            Math.round((Math.min(7, delays30d.length) - delays7d.length) * onTimeShare),
          ),
        );
        for (let k = 0; k < estOnTime7; k++) delays7d.push(0);
      }

      history.stats30d = computeDelayDistributionStats(delays30d);
      history.stats7d = computeDelayDistributionStats(delays7d);

      const compHistory = await loadTrainCompositionHistoryFromD1(c.env.DB, trainNumber);
      if (compHistory.typicalComposition) {
        history.typicalComposition = compHistory.typicalComposition;
      }
      if (compHistory.recentCompositions.length > 0) {
        history.recentCompositions = compHistory.recentCompositions;
      }
    } catch {
      // Return empty history cleanly
    }
  }

  return c.json(history, 200, { 'Cache-Control': 'public, max-age=120' });
});

// Unlisted parser-diagnostics export (no UI links, no caching, noindex) for reviewing
// unusual/unparsed HŽPP notices collected over the past days.
app.get('/api/_diagnostics/notices', async (c) => {
  const daysParam = Number.parseInt(c.req.query('days') || '14', 10);
  const days = Number.isFinite(daysParam) ? daysParam : 14;
  const wantDownload = c.req.query('download') === '1' || c.req.query('download') === 'true';
  const todayStr = getZagrebNow().dateStr;

  const [data, dailyTimeline] = c.env.DB
    ? await Promise.all([
        loadNoticeDiagnosticsFromD1(c.env.DB, days),
        loadNoticeChangeTimelineFromD1(c.env.DB, days),
      ])
    : [
        { daysWindow: days, countsByKind: {}, anomalies: [], dailyArchive: [] },
        [],
      ];

  const body = JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      serviceDate: todayStr,
      ...data,
      dailyTimeline,
    },
    null,
    2,
  );

  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
  };
  if (wantDownload) {
    headers['Content-Disposition'] =
      `attachment; filename="kadvlak-notice-diagnostics-${todayStr}.json"`;
  }
  return new Response(body, { status: 200, headers });
});

// Never answer an unknown API path with the app's HTML and a 200
app.all('/api/*', (c) => c.json({ error: 'not_found', docs: '/api' }, 404));

app.all('*', async (c) => {
  if (c.env.ASSETS) {
    const reqUrl = new URL(c.req.url);
    const res = await c.env.ASSETS.fetch(c.req.raw);
    const ct = res.headers.get('content-type') || '';
    if (
      (reqUrl.pathname.startsWith('/assets/') ||
        reqUrl.pathname.startsWith('/data/') ||
        reqUrl.pathname.startsWith('/fonts/')) &&
      res.ok &&
      ct.includes('text/html')
    ) {
      return new Response('Asset not found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }
    if (c.req.method === 'GET' && res.ok && ct.includes('text/html')) {
      if (reqUrl.pathname !== '/' && resolveSpaRouteMeta(reqUrl)) {
        const html = await res.text();
        const rewritten = rewriteSpaHtmlMeta(html, reqUrl);
        const headers = new Headers(res.headers);
        headers.delete('content-length');
        return new Response(rewritten, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }
    }
    return res;
  }
  return c.text('Not found', 404);
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: WorkerEnv, ctx: ExecutionContext) {
    ctx.waitUntil(runAlertsAndRealtimeSync(env));
  },
};
