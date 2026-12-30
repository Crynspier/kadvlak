import {
  aggregatePassengerPings,
  PASSENGER_GPS_TTL_SEC,
  type StoredPassengerPing,
  type ValidatedPassengerPing,
} from '../lib/transit/crowdGps';
import type { PassengerGpsTelemetry } from '../lib/transit/types';

let passengerGpsSchemaEnsured = false;

export async function ensurePassengerGpsSchema(db: D1Database): Promise<boolean> {
  if (passengerGpsSchemaEnsured) return true;
  try {
    await db.batch([
      db.prepare(`
        CREATE TABLE IF NOT EXISTS passenger_gps_pings (
          service_date TEXT NOT NULL,
          train_number TEXT NOT NULL,
          session_hash TEXT NOT NULL,
          snapped_lat REAL NOT NULL,
          snapped_lon REAL NOT NULL,
          along_frac REAL NOT NULL,
          speed_kmh REAL,
          accuracy_m REAL,
          updated_at TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (service_date, train_number, session_hash)
        )
      `),
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_passenger_gps_expires ON passenger_gps_pings(expires_at)`,
      ),
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_passenger_gps_train_expires ON passenger_gps_pings(train_number, expires_at)`,
      ),
    ]);
    passengerGpsSchemaEnsured = true;
    return true;
  } catch {
    return false;
  }
}

function fnv1aHex(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * Derives a non-reversible daily-scoped ephemeral session key so we never store raw client IDs
 * or IP addresses while still allowing clean per-session upsert & multi-rider median aggregation.
 */
export function hashEphemeralPassengerSession(
  rawSessionId: string,
  serviceDate: string,
): string {
  const clean = rawSessionId.trim().slice(0, 64) || 'anon';
  return `${fnv1aHex(`${serviceDate}|a|${clean}`)}${fnv1aHex(`${serviceDate}|b|${clean}`)}`;
}

export async function upsertPassengerGpsPing(
  db: D1Database | undefined,
  validated: ValidatedPassengerPing,
  sessionHash: string,
  nowMs = Date.now(),
): Promise<{ contributorCount: number }> {
  if (!db) return { contributorCount: 1 };
  const ready = await ensurePassengerGpsSchema(db);
  if (!ready) return { contributorCount: 1 };

  const nowSec = Math.floor(nowMs / 1000);
  const expiresAt = nowSec + PASSENGER_GPS_TTL_SEC;
  const updatedAt = new Date(nowMs).toISOString();

  await db.batch([
    // Ensure a single ephemeral session cannot appear on two different trains simultaneously
    db
      .prepare('DELETE FROM passenger_gps_pings WHERE session_hash = ? AND train_number != ?')
      .bind(sessionHash, validated.trainNumber),
    db
      .prepare(
        `INSERT INTO passenger_gps_pings
          (service_date, train_number, session_hash, snapped_lat, snapped_lon, along_frac, speed_kmh, accuracy_m, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(service_date, train_number, session_hash) DO UPDATE SET
           snapped_lat = excluded.snapped_lat,
           snapped_lon = excluded.snapped_lon,
           along_frac = excluded.along_frac,
           speed_kmh = excluded.speed_kmh,
           accuracy_m = excluded.accuracy_m,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
      )
      .bind(
        validated.serviceDate,
        validated.trainNumber,
        sessionHash,
        validated.snappedLat,
        validated.snappedLon,
        validated.alongFrac,
        validated.speedKmh,
        validated.accuracyM,
        updatedAt,
        expiresAt,
      ),
    db.prepare('DELETE FROM passenger_gps_pings WHERE expires_at <= ?').bind(nowSec),
  ]);

  try {
    const cntRow = await db
      .prepare(
        'SELECT COUNT(*) AS cnt FROM passenger_gps_pings WHERE train_number = ? AND expires_at > ?',
      )
      .bind(validated.trainNumber, nowSec)
      .first<{ cnt: number }>();
    return { contributorCount: Math.max(1, Number(cntRow?.cnt ?? 1)) };
  } catch {
    return { contributorCount: 1 };
  }
}

export async function deletePassengerGpsPing(
  db: D1Database | undefined,
  sessionHash: string,
  trainNumber?: string,
): Promise<void> {
  if (!db) return;
  const ready = await ensurePassengerGpsSchema(db);
  if (!ready) return;
  try {
    if (trainNumber) {
      await db
        .prepare('DELETE FROM passenger_gps_pings WHERE session_hash = ? AND train_number = ?')
        .bind(sessionHash, trainNumber)
        .run();
    } else {
      await db
        .prepare('DELETE FROM passenger_gps_pings WHERE session_hash = ?')
        .bind(sessionHash)
        .run();
    }
  } catch {
    // Non-fatal cleanup error
  }
}

export async function loadActivePassengerGpsByTrain(
  db: D1Database | undefined,
  nowMs = Date.now(),
): Promise<Record<string, PassengerGpsTelemetry>> {
  if (!db) return {};
  const ready = await ensurePassengerGpsSchema(db);
  if (!ready) return {};

  const nowSec = Math.floor(nowMs / 1000);
  try {
    const res = await db
      .prepare(
        `SELECT train_number, session_hash, snapped_lat, snapped_lon, along_frac, speed_kmh, updated_at
         FROM passenger_gps_pings
         WHERE expires_at > ?`,
      )
      .bind(nowSec)
      .all();

    const byTrain = new Map<string, StoredPassengerPing[]>();
    for (const raw of res.results ?? []) {
      const row = raw as Record<string, unknown>;
      const tn = String(row.train_number ?? '');
      if (!tn) continue;
      const list = byTrain.get(tn) ?? [];
      list.push({
        sessionHash: String(row.session_hash ?? ''),
        snappedLat: Number(row.snapped_lat),
        snappedLon: Number(row.snapped_lon),
        alongFrac: Number(row.along_frac),
        speedKmh:
          row.speed_kmh === null || row.speed_kmh === undefined ? null : Number(row.speed_kmh),
        updatedAt: String(row.updated_at ?? ''),
      });
      byTrain.set(tn, list);
    }

    const out: Record<string, PassengerGpsTelemetry> = {};
    for (const [tn, pings] of byTrain.entries()) {
      const agg = aggregatePassengerPings(pings, nowMs);
      if (agg) out[tn] = agg;
    }
    return out;
  } catch {
    return {};
  }
}
