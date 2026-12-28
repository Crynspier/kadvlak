import {
  getAlertDelayMinutesForTrain,
  isAlertActiveOnDateAndTime,
  isAlertExpiredOnDate,
  isAlertReplacementBusForTrain,
} from '../lib/alerts/alertMatcher';
import {
  buildBusCorridorCacheKey,
  enrichAlertsWithCorridorsAndRoads,
  type BusRouteCacheEntry,
} from '../lib/alerts/enrichAlerts';
import { parseHzppInfoHtmlWithAudit, type HzppAlertParseAudit } from '../lib/alerts/hzppParser';
import {
  buildActiveHzppTrainQuery,
  fetchHzppLiveDelays,
} from '../lib/realtime/hzppLive';
import { createRealtimeProvider } from '../lib/realtime/provider';
import { getZagrebNow } from '../lib/transit/calendar';
import {
  deserializeBusRouteFromStorage,
  serializeBusRouteForStorage,
} from '../lib/transit/polyline';
import type { LiveTrainTelemetry, ScheduleBundle, ServiceAlert } from '../lib/transit/types';
import {
  inspectAlertParseDiagnostics,
  type NoticeFetchDiagMeta,
} from '../lib/alerts/diagnostics';
import { recordLiveTransitionsToD1 } from './learningStore';
import { recordNoticeDiagnosticsToD1 } from './noticeDiagnosticsStore';
import { syncNoticeItemsAndChangeLog } from './noticeItemStore';

export interface WorkerEnv {
  ASSETS: Fetcher;
  DB: D1Database;
  HZPP_ALERTS_URL?: string;
  NPT_PROVIDER_ENABLED?: string;
  NPT_FEED_URL?: string;
  NPT_API_KEY?: string;
}

export interface SyncResult {
  alertsCount: number;
  liveCount: number;
  updatedAt: string;
}

export async function runAlertsAndRealtimeSync(
  env: WorkerEnv,
  originUrl?: string,
): Promise<SyncResult> {
  const alertsUrl = env.HZPP_ALERTS_URL || 'https://www.hzpp.hr/hr/informacije?type=info';
  const nowIso = new Date().toISOString();
  const zagrebNow = getZagrebNow();
  const serviceDate = zagrebNow.dateStr;
  let loadedScheduleBundle: ScheduleBundle | null = null;

  let alerts: ServiceAlert[] = [];
  let parseAudits: HzppAlertParseAudit[] = [];
  const fetchDiagMeta: NoticeFetchDiagMeta = {};
  try {
    const res = await fetch(alertsUrl, {
      headers: { 'User-Agent': 'Kadvlak-Worker/1.0 (+https://github.com/kadvlak)' },
    });
    fetchDiagMeta.httpStatus = res.status;
    if (res.ok) {
      const html = await res.text();
      fetchDiagMeta.htmlSnippet = html.slice(0, 2000);
      const parsed = parseHzppInfoHtmlWithAudit(html, alertsUrl, nowIso);
      alerts = parsed.alerts;
      parseAudits = parsed.audits;
    } else {
      fetchDiagMeta.fetchError = `HTTP ${res.status} ${res.statusText}`.trim();
    }
  } catch (err) {
    fetchDiagMeta.fetchError = err instanceof Error ? err.message : String(err);
    // Keep previously stored alerts active if upstream fetch temporarily fails
  }

  if (alerts.length > 0 && env.DB) {
    // Auto-enrich brand-new HŽPP notices with full corridor stops & paved OSRM bus routes on the fly!
    let newBusCacheEntries = new Map<string, BusRouteCacheEntry>();
    if (env.ASSETS) {
      try {
        const schedUrl = originUrl
          ? new URL('/data/schedule.json', originUrl).toString()
          : 'https://assets.local/data/schedule.json';
        const schedRes = await env.ASSETS.fetch(new Request(schedUrl));
        if (schedRes.ok) {
          const bundle = (await schedRes.json()) as ScheduleBundle;
          loadedScheduleBundle = bundle;
          const existingCache = new Map<string, BusRouteCacheEntry | null>();
          // Seed cache from static build-time alerts-snapshot.json (0 external OSRM calls!)
          try {
            const snapUrl = originUrl
              ? new URL('/data/alerts-snapshot.json', originUrl).toString()
              : 'https://assets.local/data/alerts-snapshot.json';
            const snapRes = await env.ASSETS.fetch(new Request(snapUrl));
            if (snapRes.ok) {
              const snapData = (await snapRes.json()) as { alerts?: ServiceAlert[] };
              for (const sa of snapData.alerts ?? []) {
                if (
                  sa.isReplacementBus &&
                  sa.corridorStopIds &&
                  sa.corridorStopIds.length >= 2 &&
                  sa.busRouteCoords &&
                  sa.busRouteCoords.length >= 2
                ) {
                  const key = buildBusCorridorCacheKey(sa.corridorStopIds, sa.busStopLocations);
                  existingCache.set(key, {
                    coords: sa.busRouteCoords,
                    ...(sa.busStopPoints ? { stopPoints: sa.busStopPoints } : {}),
                    distanceKm: sa.busDistanceKm ?? 0,
                    durationMin: sa.busDurationMin ?? 0,
                  });
                }
                for (const sub of sa.dailyBusRoutes ?? []) {
                  if (sub.corridorStopIds.length >= 2 && sub.busRouteCoords.length >= 2) {
                    const key = buildBusCorridorCacheKey(sub.corridorStopIds);
                    existingCache.set(key, {
                      coords: sub.busRouteCoords,
                      ...(sub.busStopPoints ? { stopPoints: sub.busStopPoints } : {}),
                      distanceKm: sub.busDistanceKm ?? 0,
                      durationMin: sub.busDurationMin ?? 0,
                    });
                  }
                }
              }
            }
          } catch {
            // Optional static seed
          }
          try {
            const cachedRows = await env.DB.prepare(
              `SELECT corridor_key, bus_route_coords_json, bus_distance_km, bus_duration_min
               FROM corridor_bus_cache`,
            ).all();
            for (const row of cachedRows.results ?? []) {
              const r = row as Record<string, unknown>;
              const k = String(r.corridor_key);
              if (existingCache.has(k)) continue;
              const decoded = deserializeBusRouteFromStorage(r.bus_route_coords_json);
              if (decoded.coords && decoded.coords.length >= 2) {
                existingCache.set(k, {
                  coords: decoded.coords,
                  ...(decoded.stopPoints ? { stopPoints: decoded.stopPoints } : {}),
                  distanceKm: Number(r.bus_distance_km ?? 0),
                  durationMin: Number(r.bus_duration_min ?? 0),
                });
              }
            }
          } catch {
            // corridor_bus_cache may not exist yet before migration 0002
          }
          // Cap fresh OSRM calls to 4 per 15-min Cron invocation to stay well inside Worker subrequest budget
          const enriched = await enrichAlertsWithCorridorsAndRoads(alerts, bundle, existingCache, 4);
          newBusCacheEntries = enriched.newCacheEntries;
        }
      } catch {
        // Proceed even if static schedule asset is unavailable
      }
    }

    const runBatch = async (useRichColumns: boolean) => {
      const batch: D1PreparedStatement[] = [];
      batch.push(env.DB.prepare('UPDATE service_alerts SET active = 0 WHERE active = 1'));

      // One-time cleanup of historical bogus delay_observations BEFORE re-inserting today's clean rows
      // (future Jan-2027 works logged early, >8h overnight rollover spikes, old daily-digest bus rows,
      // and duplicate hzpp_live rows). Never touches learned EWMA tables!
      const cleanupDone = await env.DB.prepare(
        "SELECT value FROM sync_meta WHERE key = 'cleanup_delay_obs_2026_12_24'",
      )
        .first<{ value: string }>()
        .catch(() => null);
      if (!cleanupDone) {
        batch.push(
          env.DB.prepare(
            `DELETE FROM delay_observations WHERE source = 'hzpp_live' AND delay_minutes > 480`,
          ),
        );
        batch.push(
          env.DB.prepare(
            `DELETE FROM delay_observations
             WHERE source = 'hzpp_live'
               AND id NOT IN (
                 SELECT MIN(id) FROM delay_observations
                 WHERE source = 'hzpp_live'
                 GROUP BY service_date, train_number, delay_minutes
               )`,
          ),
        );
        batch.push(
          env.DB.prepare(
            `DELETE FROM delay_observations
             WHERE source = 'hzpp_notice'
               AND service_date < '2027-01-01'
               AND (note LIKE '%29.1.%' OR note LIKE '%31.1.%')`,
          ),
        );
        batch.push(
          env.DB.prepare(
            `DELETE FROM delay_observations
             WHERE source = 'hzpp_notice'
               AND service_date <= '2026-12-24'
               AND note LIKE 'Dnevne obavijesti%'`,
          ),
        );
        batch.push(
          env.DB.prepare(
            `INSERT INTO sync_meta (key, value, updated_at)
             VALUES ('cleanup_delay_obs_2026_12_24', 'done', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          ).bind(nowIso),
        );
      }

      for (const a of alerts) {
        if (useRichColumns) {
          batch.push(
            env.DB.prepare(
              `INSERT INTO service_alerts (
                id, category, title, summary, corridor, is_replacement_bus,
                train_numbers_json, stop_names_json, delay_minutes, valid_from, valid_to,
                source_url, first_seen_at, last_seen_at, active,
                changes_json, time_window, impact_type,
                corridor_stop_ids_json, corridor_stop_names_json, bus_stop_locations_json,
                bus_route_coords_json, bus_distance_km, bus_duration_min
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                category = excluded.category,
                title = excluded.title,
                summary = excluded.summary,
                corridor = excluded.corridor,
                is_replacement_bus = excluded.is_replacement_bus,
                train_numbers_json = excluded.train_numbers_json,
                stop_names_json = excluded.stop_names_json,
                delay_minutes = excluded.delay_minutes,
                valid_from = excluded.valid_from,
                valid_to = excluded.valid_to,
                last_seen_at = excluded.last_seen_at,
                active = 1,
                changes_json = excluded.changes_json,
                time_window = excluded.time_window,
                impact_type = excluded.impact_type,
                corridor_stop_ids_json = excluded.corridor_stop_ids_json,
                corridor_stop_names_json = excluded.corridor_stop_names_json,
                bus_stop_locations_json = excluded.bus_stop_locations_json,
                bus_route_coords_json = COALESCE(excluded.bus_route_coords_json, service_alerts.bus_route_coords_json),
                bus_distance_km = COALESCE(excluded.bus_distance_km, service_alerts.bus_distance_km),
                bus_duration_min = COALESCE(excluded.bus_duration_min, service_alerts.bus_duration_min)`,
            ).bind(
              a.id,
              a.category,
              a.title,
              a.summary,
              a.corridor,
              a.isReplacementBus ? 1 : 0,
              JSON.stringify(a.trainNumbers),
              JSON.stringify(a.stopNames),
              a.delayMinutes,
              a.validFrom,
              a.validTo,
              a.sourceUrl,
              nowIso,
              nowIso,
              JSON.stringify(a.changes ?? []),
              a.timeWindow ?? null,
              a.impactType ?? null,
              JSON.stringify(a.corridorStopIds ?? []),
              JSON.stringify(a.corridorStopNames ?? []),
              JSON.stringify(a.busStopLocations ?? []),
              a.busRouteCoords || (a.dailyBusRoutes && a.dailyBusRoutes.length > 0)
                ? serializeBusRouteForStorage(a.busRouteCoords, a.busStopPoints, a.dailyBusRoutes)
                : null,
              a.busDistanceKm ?? null,
              a.busDurationMin ?? null,
            ),
          );
        } else {
          batch.push(
            env.DB.prepare(
              `INSERT INTO service_alerts (
                id, category, title, summary, corridor, is_replacement_bus,
                train_numbers_json, stop_names_json, delay_minutes, valid_from, valid_to,
                source_url, first_seen_at, last_seen_at, active
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
              ON CONFLICT(id) DO UPDATE SET
                category = excluded.category,
                title = excluded.title,
                summary = excluded.summary,
                corridor = excluded.corridor,
                is_replacement_bus = excluded.is_replacement_bus,
                train_numbers_json = excluded.train_numbers_json,
                stop_names_json = excluded.stop_names_json,
                delay_minutes = excluded.delay_minutes,
                valid_from = excluded.valid_from,
                valid_to = excluded.valid_to,
                last_seen_at = excluded.last_seen_at,
                active = 1`,
            ).bind(
              a.id,
              a.category,
              a.title,
              a.summary,
              a.corridor,
              a.isReplacementBus ? 1 : 0,
              JSON.stringify(a.trainNumbers),
              JSON.stringify(a.stopNames),
              a.delayMinutes,
              a.validFrom,
              a.validTo,
              a.sourceUrl,
              nowIso,
              nowIso,
            ),
          );
        }

        // Record one observation per day ONLY for alerts actually active today (never future or expired works!)
        if (
          !isAlertExpiredOnDate(a, serviceDate) &&
          isAlertActiveOnDateAndTime(a, serviceDate) &&
          (a.corridor || a.trainNumbers.length > 0 || a.delayMinutes)
        ) {
          const targets = a.trainNumbers.length > 0 ? a.trainNumbers.slice(0, 12) : [null];
          for (const tn of targets) {
            const isBusForTarget = tn ? isAlertReplacementBusForTrain(a, tn) : a.isReplacementBus;
            const delayForTarget = tn ? (getAlertDelayMinutesForTrain(a, tn) ?? 0) : (a.delayMinutes ?? 0);
            if (a.category === 'daily' && tn && !isBusForTarget && delayForTarget <= 0) {
              continue;
            }
            batch.push(
              env.DB.prepare(
                `INSERT INTO delay_observations (
                  observed_at, service_date, train_number, corridor,
                  delay_minutes, is_replacement_bus, source, note
                )
                SELECT ?, ?, ?, ?, ?, ?, 'hzpp_notice', ?
                WHERE NOT EXISTS (
                  SELECT 1 FROM delay_observations
                  WHERE service_date = ?
                    AND COALESCE(train_number, '') = COALESCE(?, '')
                    AND COALESCE(corridor, '') = COALESCE(?, '')
                    AND source = 'hzpp_notice'
                )`,
              ).bind(
                nowIso,
                serviceDate,
                tn,
                a.corridor,
                delayForTarget,
                isBusForTarget ? 1 : 0,
                a.title,
                serviceDate,
                tn,
                a.corridor,
              ),
            );
          }
        }
      }

      if (useRichColumns) {
        for (const [key, entry] of newBusCacheEntries) {
          batch.push(
            env.DB.prepare(
              `INSERT INTO corridor_bus_cache (
                corridor_key, bus_route_coords_json, bus_distance_km, bus_duration_min, updated_at
              ) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(corridor_key) DO UPDATE SET
                bus_route_coords_json = excluded.bus_route_coords_json,
                bus_distance_km = excluded.bus_distance_km,
                bus_duration_min = excluded.bus_duration_min,
                updated_at = excluded.updated_at`,
            ).bind(
              key,
              serializeBusRouteForStorage(entry.coords, entry.stopPoints),
              entry.distanceKm,
              entry.durationMin,
              nowIso,
            ),
          );
        }
      }

      batch.push(
        env.DB.prepare(
          `INSERT INTO sync_meta (key, value, updated_at)
           VALUES ('alerts_last_sync', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).bind(String(alerts.length), nowIso),
      );

      // Prune observations older than 35 days and stale rate-limit buckets to keep D1 lean
      batch.push(
        env.DB.prepare(
          `DELETE FROM delay_observations WHERE service_date < date('now', '-35 days')`,
        ),
      );
      batch.push(
        env.DB.prepare(`DELETE FROM rate_limits WHERE window_start < ?`).bind(
          Math.floor(Date.now() / 1000) - 3600,
        ),
      );

      await env.DB.batch(batch);
    };

    try {
      await runBatch(true);
    } catch {
      // Backwards-compatible fallback if migration 0002 has not been applied yet
      await runBatch(false);
    }
  }

  // Live HŽPP telemetry sampling + day-by-day segment learning (runs even during quiet hours via 30-min cron)
  const provider = createRealtimeProvider(env);
  let liveMap: Record<string, LiveTrainTelemetry> = {};
  if (provider.enabled) {
    liveMap = await provider.fetchAll();
  }
  if (Object.keys(liveMap).length === 0 && env.ASSETS) {
    try {
      if (!loadedScheduleBundle) {
        const schedUrl = originUrl
          ? new URL('/data/schedule.json', originUrl).toString()
          : 'https://assets.local/data/schedule.json';
        const schedRes = await env.ASSETS.fetch(new Request(schedUrl));
        if (schedRes.ok) {
          loadedScheduleBundle = (await schedRes.json()) as ScheduleBundle;
        }
      }
      if (loadedScheduleBundle) {
        const queryTrains = buildActiveHzppTrainQuery(
          loadedScheduleBundle,
          serviceDate,
          zagrebNow.minutesOfDay,
        );
        if (queryTrains.length > 0) {
          liveMap = await fetchHzppLiveDelays(queryTrains);
        }
      }
    } catch {
      // Non-fatal: keep alerts sync green even if HŽPP live endpoint is briefly unreachable
    }
  }

  if (env.DB && Object.keys(liveMap).length > 0 && loadedScheduleBundle) {
    await recordLiveTransitionsToD1(env.DB, loadedScheduleBundle, liveMap, serviceDate, nowIso);
  }

  // Silently track per-bullet freshness + hidden HŽPP diff log + parser diagnostics in D1
  if (env.DB) {
    if (alerts.length > 0) {
      await syncNoticeItemsAndChangeLog(env.DB, alerts, serviceDate, nowIso);
    }
    const diagRecords = inspectAlertParseDiagnostics(
      alerts,
      loadedScheduleBundle,
      fetchDiagMeta,
      parseAudits,
    );
    await recordNoticeDiagnosticsToD1(env.DB, diagRecords, serviceDate, nowIso);
  }

  return {
    alertsCount: alerts.length,
    liveCount: Object.keys(liveMap).length,
    updatedAt: nowIso,
  };
}
