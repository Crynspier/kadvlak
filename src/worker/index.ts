import { Hono } from 'hono';
import { parseHzppInfoHtml } from '../lib/alerts/hzppParser';
import { createRealtimeProvider } from '../lib/realtime/provider';
import { deserializeBusRouteFromStorage } from '../lib/transit/polyline';
import type { CorridorStat, ServiceAlert, TrainDelayHistory } from '../lib/transit/types';
import { runAlertsAndRealtimeSync, type WorkerEnv } from './sync';

const app = new Hono<{ Bindings: WorkerEnv }>();

const RATE_WINDOW_SEC = 60;
const MAX_REFRESH_PER_WINDOW = 6;
const STALE_REVALIDATE_MS = 15 * 60 * 1000;
const BG_LOCK_MS = 90_000;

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
    trainNumbers: JSON.parse(String(row.train_numbers_json || '[]')) as string[],
    stopNames: JSON.parse(String(row.stop_names_json || '[]')) as string[],
    ...(corridorStopIds ? { corridorStopIds } : {}),
    ...(corridorStopNames ? { corridorStopNames } : {}),
    ...(busStopLocations ? { busStopLocations } : {}),
    ...(busRouteCoords ? { busRouteCoords } : {}),
    ...(busStopPoints ? { busStopPoints } : {}),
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
      realtimeProvider: provider.name,
      realtimeEnabled: provider.enabled,
    },
    200,
    { 'Cache-Control': 'public, max-age=30' },
  );
});

app.get('/api/alerts', async (c) => {
  let alerts: ServiceAlert[] = [];
  let updatedAt: string | null = null;

  if (c.env.DB) {
    try {
      const res = await c.env.DB.prepare(
        `SELECT * FROM service_alerts WHERE active = 1
         ORDER BY CASE category WHEN 'disruption' THEN 0 WHEN 'daily' THEN 1 ELSE 2 END, last_seen_at DESC`,
      ).all();
      alerts = (res.results ?? []).map((r) => rowToAlert(r as Record<string, unknown>));
      const meta = await c.env.DB.prepare(
        "SELECT updated_at FROM sync_meta WHERE key = 'alerts_last_sync'",
      ).first<{ updated_at: string }>();
      updatedAt = meta?.updated_at ?? null;

      // Non-blocking stale-while-revalidate: if D1 data is >15 min old, refresh in background
      // (protects against GitHub Actions free-tier cron delays without slowing down visitors!)
      const ageMs = updatedAt ? Date.now() - new Date(updatedAt).getTime() : Infinity;
      if (ageMs > STALE_REVALIDATE_MS) {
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
            c.executionCtx.waitUntil(runAlertsAndRealtimeSync(c.env));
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
        alerts = parseHzppInfoHtml(await res.text(), url, updatedAt);
      }
    } catch {
      // Return empty cleanly when upstream is unreachable
    }
  }

  return c.json(
    { alerts, updatedAt },
    200,
    { 'Cache-Control': 'public, max-age=60' },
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
            'SELECT * FROM service_alerts WHERE active = 1 ORDER BY last_seen_at DESC',
          ).all();
          const alerts = (res.results ?? []).map((r) => rowToAlert(r as Record<string, unknown>));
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

  const sync = await runAlertsAndRealtimeSync(c.env);
  let alerts: ServiceAlert[] = [];
  if (c.env.DB) {
    try {
      const res = await c.env.DB.prepare(
        'SELECT * FROM service_alerts WHERE active = 1 ORDER BY last_seen_at DESC',
      ).all();
      alerts = (res.results ?? []).map((r) => rowToAlert(r as Record<string, unknown>));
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
  const provider = createRealtimeProvider(c.env);
  const telemetry = await provider.fetchTrain(trainNumber);
  return c.json(
    {
      trainNumber,
      telemetry,
      provider: provider.name,
      realtimeEnabled: provider.enabled,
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
          SUM(is_replacement_bus) AS bus_days,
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
    } catch {
      // Return empty history cleanly
    }
  }

  return c.json(history, 200, { 'Cache-Control': 'public, max-age=120' });
});

app.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Not found', 404);
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: WorkerEnv, ctx: ExecutionContext) {
    ctx.waitUntil(runAlertsAndRealtimeSync(env));
  },
};
