import { matchHzppStationToStop, stabilizeSameStationDelay } from '../lib/realtime/hzppLive';
import {
  buildSegmentDbKey,
  buildSegmentLookupKey,
  buildTrainDbKey,
  computeBaselineDelayAtTarget,
  getDayTypeForDateStr,
  MIN_LEARNED_SAMPLES,
  SEGMENT_EWMA_ALPHA,
  TRAIN_EWMA_ALPHA,
  updateWinsorizedEwma,
} from '../lib/realtime/learning';
import { addDaysToDateStr, classifyTrainCategory, getZagrebNow } from '../lib/transit/calendar';
import { findTripForTrainOnDate } from '../lib/transit/position';
import type {
  ConfirmedStopRecord,
  DayTypeBucket,
  LearnedProfilesBundle,
  LiveTrainTelemetry,
  ScheduleBundle,
  TrainCategory,
  TrainComposition,
  TrainDelayHistory,
} from '../lib/transit/types';

let learnedSchemaEnsured = false;
let recordedCompDate: string | null = null;
const recordedCompKeys = new Set<string>();

export async function ensureLearnedSchema(db: D1Database): Promise<boolean> {
  if (learnedSchemaEnsured) return true;
  try {
    await db.batch([
      db.prepare(`
        CREATE TABLE IF NOT EXISTS live_train_state (
          train_number TEXT PRIMARY KEY,
          service_date TEXT NOT NULL,
          last_stop_id TEXT,
          last_stop_name TEXT,
          last_trip_pos INTEGER,
          last_delay_min INTEGER,
          last_observed_at TEXT NOT NULL,
          max_delay_logged INTEGER NOT NULL DEFAULT -999,
          profile_logged INTEGER NOT NULL DEFAULT 0,
          confirmed_stops_json TEXT NOT NULL DEFAULT '{}'
        )
      `),
      db.prepare(`
        CREATE TABLE IF NOT EXISTS learned_segment_profiles (
          segment_key TEXT PRIMARY KEY,
          from_stop_id TEXT NOT NULL,
          to_stop_id TEXT NOT NULL,
          category TEXT NOT NULL,
          day_type TEXT NOT NULL,
          ewma_delta_min REAL NOT NULL,
          sample_count INTEGER NOT NULL,
          last_delta_min REAL NOT NULL,
          updated_at TEXT NOT NULL
        )
      `),
      db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_learned_seg_day_samples
          ON learned_segment_profiles(day_type, sample_count)
      `),
      db.prepare(`
        CREATE TABLE IF NOT EXISTS learned_train_profiles (
          profile_key TEXT PRIMARY KEY,
          train_number TEXT NOT NULL,
          day_type TEXT NOT NULL,
          ewma_delay_min REAL NOT NULL,
          sample_count INTEGER NOT NULL,
          on_time_count INTEGER NOT NULL DEFAULT 0,
          late_count INTEGER NOT NULL DEFAULT 0,
          early_count INTEGER NOT NULL DEFAULT 0,
          max_delay_min INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        )
      `),
      db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_learned_train_day_samples
          ON learned_train_profiles(day_type, sample_count)
      `),
      db.prepare(`
        CREATE TABLE IF NOT EXISTS train_compositions (
          train_number TEXT NOT NULL,
          service_date TEXT NOT NULL,
          unit_code TEXT,
          family TEXT NOT NULL,
          label_hr TEXT NOT NULL,
          label_en TEXT NOT NULL,
          raw_label TEXT NOT NULL,
          is_low_floor INTEGER,
          has_sleeper INTEGER NOT NULL DEFAULT 0,
          observed_at TEXT NOT NULL,
          PRIMARY KEY (train_number, service_date)
        )
      `),
      db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_train_comp_train_date
          ON train_compositions(train_number, service_date DESC)
      `),
    ]);
    // Idempotent column upgrade for existing live_train_state tables created before confirmed_stops_json
    try {
      await db
        .prepare(
          `ALTER TABLE live_train_state ADD COLUMN confirmed_stops_json TEXT NOT NULL DEFAULT '{}'`,
        )
        .run();
    } catch {
      // Column already exists
    }
    learnedSchemaEnsured = true;
    return true;
  } catch {
    return false;
  }
}

interface PrevTrainStateRow {
  train_number: string;
  service_date: string;
  last_stop_id: string | null;
  last_stop_name: string | null;
  last_trip_pos: number | null;
  last_delay_min: number | null;
  last_observed_at: string;
  max_delay_logged: number;
  profile_logged: number;
  confirmed_stops_json?: string | null;
}

function parseConfirmedStopsJson(raw: string | null | undefined): Record<string, ConfirmedStopRecord> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, ConfirmedStopRecord> = {};
    for (const [stopId, val] of Object.entries(parsed)) {
      if (typeof val === 'number' && Number.isFinite(val)) {
        out[stopId] = { delayMin: Math.round(val) };
      } else if (val && typeof val === 'object') {
        const obj = val as { d?: unknown; delayMin?: unknown; m?: unknown; observedMin?: unknown };
        const d = typeof obj.delayMin === 'number' ? obj.delayMin : obj.d;
        const m = typeof obj.observedMin === 'number' ? obj.observedMin : obj.m;
        if (typeof d === 'number' && Number.isFinite(d)) {
          out[stopId] = {
            delayMin: Math.round(d),
            ...(typeof m === 'number' && Number.isFinite(m) ? { observedMin: Math.round(m) } : {}),
          };
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

function serializeConfirmedStopsJson(map: Record<string, ConfirmedStopRecord>): string {
  const compact: Record<string, { d: number; m?: number }> = {};
  for (const [stopId, rec] of Object.entries(map)) {
    compact[stopId] =
      typeof rec.observedMin === 'number'
        ? { d: rec.delayMin, m: rec.observedMin }
        : { d: rec.delayMin };
  }
  return JSON.stringify(compact);
}

/**
 * Loads accumulated confirmed-station trails from D1 so even on a cold Worker isolate,
 * every active train (including overnight trains from `prevServiceDate` still running past 00:00)
 * immediately displays its full color-coded trail of confirmed passed stops.
 */
export async function loadTodayConfirmedTrailsFromD1(
  db: D1Database | undefined,
  serviceDate: string,
  prevServiceDate?: string,
): Promise<{
  today: Record<string, Record<string, ConfirmedStopRecord>>;
  prev: Record<string, Record<string, ConfirmedStopRecord>>;
}> {
  const today: Record<string, Record<string, ConfirmedStopRecord>> = {};
  const prev: Record<string, Record<string, ConfirmedStopRecord>> = {};
  if (!db) return { today, prev };
  const ready = await ensureLearnedSchema(db);
  if (!ready) return { today, prev };

  try {
    const res = prevServiceDate
      ? await db
          .prepare(
            `SELECT train_number, service_date, confirmed_stops_json
             FROM live_train_state
             WHERE service_date IN (?, ?)`,
          )
          .bind(serviceDate, prevServiceDate)
          .all()
      : await db
          .prepare(
            `SELECT train_number, service_date, confirmed_stops_json
             FROM live_train_state
             WHERE service_date = ?`,
          )
          .bind(serviceDate)
          .all();
    for (const r of res.results ?? []) {
      const row = r as {
        train_number?: unknown;
        service_date?: unknown;
        confirmed_stops_json?: string | null;
      };
      const tn = String(row.train_number ?? '');
      const sd = String(row.service_date ?? '');
      if (!tn) continue;
      const trail = parseConfirmedStopsJson(row.confirmed_stops_json);
      if (Object.keys(trail).length === 0) continue;
      if (sd === serviceDate) {
        today[tn] = trail;
      } else if (prevServiceDate && sd === prevServiceDate) {
        prev[tn] = trail;
      }
    }
  } catch {
    // Non-fatal
  }
  return { today, prev };
}

interface ExistingSegRow {
  segment_key: string;
  ewma_delta_min: number;
  sample_count: number;
}

interface ExistingTrainProfileRow {
  profile_key: string;
  ewma_delay_min: number;
  sample_count: number;
  on_time_count: number;
  late_count: number;
  early_count: number;
  max_delay_min: number;
}

export interface RecordTransitionsResult {
  statesUpdated: number;
  segmentsLearned: number;
  trainsLearned: number;
  delaysLogged: number;
}

/**
 * Observes a fresh batch of live HŽPP train statuses, detects confirmed station-to-station
 * transitions since the previous snapshot, folds outlier-guarded segment travel drift into
 * `learned_segment_profiles`, updates daily train profiles, and records significant live delays
 * into `delay_observations` (deduplicated so D1 free-tier writes remain tiny).
 */
export async function recordLiveTransitionsToD1(
  db: D1Database | undefined,
  bundle: ScheduleBundle | null,
  liveByTrain: Record<string, LiveTrainTelemetry>,
  serviceDate: string,
  nowIso: string,
): Promise<RecordTransitionsResult> {
  const empty: RecordTransitionsResult = {
    statesUpdated: 0,
    segmentsLearned: 0,
    trainsLearned: 0,
    delaysLogged: 0,
  };
  if (!db || !bundle) return empty;
  const items = Object.values(liveByTrain);
  if (items.length === 0) return empty;

  const ready = await ensureLearnedSchema(db);
  if (!ready) return empty;

  const dayType = getDayTypeForDateStr(serviceDate);
  const nowMs = new Date(nowIso).getTime();

  // 1. Read all current live_train_state rows in one cheap query
  const prevByTrain = new Map<string, PrevTrainStateRow>();
  try {
    const res = await db
      .prepare(
        `SELECT train_number, service_date, last_stop_id, last_stop_name,
                last_trip_pos, last_delay_min, last_observed_at, max_delay_logged,
                profile_logged, confirmed_stops_json
         FROM live_train_state`,
      )
      .all();
    for (const r of res.results ?? []) {
      const row = r as unknown as PrevTrainStateRow;
      prevByTrain.set(row.train_number, row);
    }
  } catch {
    return empty;
  }

  // 2. Determine which trains actually changed state and collect candidate segment/train keys
  interface PendingSegObservation {
    segKey: string;
    fromStopId: string;
    toStopId: string;
    category: TrainCategory;
    dayType: DayTypeBucket;
    rawDelta: number;
  }
  interface PendingTrainObservation {
    profileKey: string;
    trainNumber: string;
    dayType: DayTypeBucket;
    delayMin: number;
  }

  const pendingSegs: PendingSegObservation[] = [];
  const pendingTrains: PendingTrainObservation[] = [];
  const stateUpserts: D1PreparedStatement[] = [];
  const delayInserts: D1PreparedStatement[] = [];

  const nowMinOfDay = getZagrebNow(new Date(nowIso)).minutesOfDay;
  const prevServiceDate = addDaysToDateStr(serviceDate, -1);

  for (const item of items) {
    if (item.delayMinutes === null && !item.confirmedStopName) continue;

    // Overnight trains crossing midnight belong to yesterday's service_date while running past 00:00
    let effectiveServiceDate = serviceDate;
    let effectiveNowMin = nowMinOfDay;
    let match = findTripForTrainOnDate(bundle, item.trainNumber, serviceDate);
    if (nowMinOfDay < 780) {
      const prevMatch = findTripForTrainOnDate(bundle, item.trainNumber, prevServiceDate);
      if (
        prevMatch &&
        prevMatch.activeToday &&
        prevMatch.trip.a[prevMatch.trip.a.length - 1] >= 1440 &&
        nowMinOfDay + 1440 <= prevMatch.trip.a[prevMatch.trip.a.length - 1] + 180
      ) {
        const todayStart = match && match.activeToday ? match.trip.d[0] : Infinity;
        if (nowMinOfDay < todayStart - 30) {
          match = prevMatch;
          effectiveServiceDate = prevServiceDate;
          effectiveNowMin = nowMinOfDay + 1440;
        }
      }
    }
    if (!match || !match.activeToday) continue;

    const matchedStop = item.confirmedStopName
      ? matchHzppStationToStop(item.confirmedStopName, bundle, match.trip.s)
      : null;
    const currStopId = matchedStop && matchedStop.tripPos >= 0 ? matchedStop.stopId : null;
    const currStopName = item.confirmedStopName ?? matchedStop?.stopName ?? null;
    const currTripPos = matchedStop && matchedStop.tripPos >= 0 ? matchedStop.tripPos : null;
    const prev = prevByTrain.get(item.trainNumber);
    const sameDay = prev?.service_date === effectiveServiceDate;
    const trail = sameDay ? parseConfirmedStopsJson(prev?.confirmed_stops_json) : {};
    const prevSameStopDelay =
      currStopId && trail[currStopId]
        ? trail[currStopId].delayMin
        : sameDay && prev && prev.last_stop_id === currStopId
          ? prev.last_delay_min
          : null;
    const currDelay =
      currTripPos !== null
        ? stabilizeSameStationDelay(
            prevSameStopDelay,
            item.delayMinutes,
            match.trip.d[currTripPos],
            effectiveNowMin,
          )
        : item.delayMinutes;
    const hadStopInTrail = Boolean(currStopId && trail[currStopId] !== undefined);

    // Skip unchanged state completely -> zero wasted D1 writes!
    if (
      sameDay &&
      prev &&
      prev.last_stop_id === currStopId &&
      prev.last_stop_name === currStopName &&
      prev.last_delay_min === currDelay &&
      (!currStopId || hadStopInTrail)
    ) {
      continue;
    }

    if (currStopId && currDelay !== null) {
      const existingRec = trail[currStopId];
      const obsMin = existingRec?.observedMin ?? effectiveNowMin;
      trail[currStopId] = { delayMin: currDelay, observedMin: obsMin };
    }
    const nextConfirmedStopsJson = serializeConfirmedStopsJson(trail);
    const effectiveDayType = getDayTypeForDateStr(effectiveServiceDate);

    // Detect a valid forward station-to-station transition on the same service day
    if (
      sameDay &&
      prev &&
      prev.last_stop_id &&
      prev.last_trip_pos !== null &&
      prev.last_delay_min !== null &&
      currStopId &&
      currTripPos !== null &&
      currDelay !== null &&
      currTripPos > prev.last_trip_pos &&
      currTripPos - prev.last_trip_pos <= 12
    ) {
      const prevMs = new Date(prev.last_observed_at).getTime();
      const elapsedMin = (nowMs - prevMs) / 60_000;
      if (elapsedMin >= 0.75 && elapsedMin <= 180) {
        const baselineDelayB = computeBaselineDelayAtTarget(
          match.trip,
          prev.last_trip_pos,
          prev.last_delay_min,
          currTripPos,
        );
        const rawDelta = currDelay - baselineDelayB;
        const category = classifyTrainCategory(match.trip.n);
        const segKey = buildSegmentDbKey(prev.last_stop_id, currStopId, category, effectiveDayType);
        pendingSegs.push({
          segKey,
          fromStopId: prev.last_stop_id,
          toStopId: currStopId,
          category,
          dayType: effectiveDayType,
          rawDelta,
        });
      }
    }

    // Update daily per-train delay profile strictly once per train per service day,
    // waiting until the train is at least 2 stops into its trip (or finished) so we measure real running delay
    let nextProfileLogged = sameDay && prev ? prev.profile_logged : 0;
    const reachedMidTrip =
      Boolean(item.finishedAt) ||
      (currTripPos !== null && currTripPos >= Math.min(2, match.trip.s.length - 1));
    if (nextProfileLogged === 0 && currDelay !== null && currStopName && reachedMidTrip) {
      nextProfileLogged = 1;
      pendingTrains.push({
        profileKey: buildTrainDbKey(item.trainNumber, effectiveDayType),
        trainNumber: item.trainNumber,
        dayType: effectiveDayType,
        delayMin: currDelay,
      });
    }

    // Log significant live delays into delay_observations at most once per +3 min step per day (deduped against concurrent runs)
    let nextMaxDelayLogged = sameDay && prev ? prev.max_delay_logged : -999;
    if (
      currDelay !== null &&
      currDelay >= 3 &&
      (nextMaxDelayLogged < 0 || currDelay >= nextMaxDelayLogged + 3)
    ) {
      nextMaxDelayLogged = currDelay;
      const originName = bundle.stops[match.trip.s[0]]?.name ?? '';
      const destName = bundle.stops[match.trip.s[match.trip.s.length - 1]]?.name ?? '';
      const corridor = originName && destName ? `${originName} - ${destName}` : null;
      const note = currStopName
        ? `HŽPP uživo (${currStopName}): +${currDelay} min`
        : `HŽPP uživo: +${currDelay} min`;
      delayInserts.push(
        db
          .prepare(
            `INSERT INTO delay_observations (
              observed_at, service_date, train_number, corridor,
              delay_minutes, is_replacement_bus, source, note
            )
            SELECT ?, ?, ?, ?, ?, 0, 'hzpp_live', ?
            WHERE NOT EXISTS (
              SELECT 1 FROM delay_observations
              WHERE service_date = ?
                AND train_number = ?
                AND delay_minutes = ?
                AND source = 'hzpp_live'
            )`,
          )
          .bind(
            nowIso,
            effectiveServiceDate,
            item.trainNumber,
            corridor,
            currDelay,
            note,
            effectiveServiceDate,
            item.trainNumber,
            currDelay,
          ),
      );
    }

    stateUpserts.push(
      db
        .prepare(
          `INSERT INTO live_train_state (
            train_number, service_date, last_stop_id, last_stop_name,
            last_trip_pos, last_delay_min, last_observed_at, max_delay_logged,
            profile_logged, confirmed_stops_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(train_number) DO UPDATE SET
            service_date = excluded.service_date,
            last_stop_id = excluded.last_stop_id,
            last_stop_name = excluded.last_stop_name,
            last_trip_pos = excluded.last_trip_pos,
            last_delay_min = excluded.last_delay_min,
            last_observed_at = excluded.last_observed_at,
            max_delay_logged = excluded.max_delay_logged,
            profile_logged = excluded.profile_logged,
            confirmed_stops_json = excluded.confirmed_stops_json`,
        )
        .bind(
          item.trainNumber,
          effectiveServiceDate,
          currStopId,
          currStopName,
          currTripPos,
          currDelay,
          nowIso,
          nextMaxDelayLogged,
          nextProfileLogged,
          nextConfirmedStopsJson,
        ),
    );
  }

  // 3. Fold pending segment observations into learned_segment_profiles (chunked <= 80 params; NEVER overwrite on read error!)
  const segUpserts: D1PreparedStatement[] = [];
  if (pendingSegs.length > 0) {
    const segKeys = [...new Set(pendingSegs.map((s) => s.segKey))];
    const existingSegs = new Map<string, ExistingSegRow>();
    let segReadOk = true;
    try {
      for (let offset = 0; offset < segKeys.length; offset += 80) {
        const chunk = segKeys.slice(offset, offset + 80);
        const placeholders = chunk.map(() => '?').join(',');
        const res = await db
          .prepare(
            `SELECT segment_key, ewma_delta_min, sample_count
             FROM learned_segment_profiles
             WHERE segment_key IN (${placeholders})`,
          )
          .bind(...chunk)
          .all();
        for (const r of res.results ?? []) {
          const row = r as unknown as ExistingSegRow;
          existingSegs.set(row.segment_key, row);
        }
      }
    } catch {
      segReadOk = false;
    }

    if (segReadOk) {
      for (const obs of pendingSegs) {
        const prev = existingSegs.get(obs.segKey);
        const upd = updateWinsorizedEwma(
          prev?.ewma_delta_min ?? 0,
          prev?.sample_count ?? 0,
          obs.rawDelta,
          {
            hardMin: -15,
            hardMax: 45,
            clampMin: -6,
            clampMax: 18,
            alpha: SEGMENT_EWMA_ALPHA,
          },
        );
        if (!upd.accepted) continue;
        existingSegs.set(obs.segKey, {
          segment_key: obs.segKey,
          ewma_delta_min: upd.nextValue,
          sample_count: upd.nextCount,
        });
        segUpserts.push(
          db
            .prepare(
              `INSERT INTO learned_segment_profiles (
                segment_key, from_stop_id, to_stop_id, category, day_type,
                ewma_delta_min, sample_count, last_delta_min, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(segment_key) DO UPDATE SET
                ewma_delta_min = excluded.ewma_delta_min,
                sample_count = excluded.sample_count,
                last_delta_min = excluded.last_delta_min,
                updated_at = excluded.updated_at`,
            )
            .bind(
              obs.segKey,
              obs.fromStopId,
              obs.toStopId,
              obs.category,
              obs.dayType,
              upd.nextValue,
              upd.nextCount,
              upd.clampedSample,
              nowIso,
            ),
        );
      }
    }
  }

  // 4. Fold pending daily train delay profiles into learned_train_profiles (chunked <= 80 params; NEVER overwrite on read error!)
  const trainUpserts: D1PreparedStatement[] = [];
  if (pendingTrains.length > 0) {
    const profKeys = [...new Set(pendingTrains.map((t) => t.profileKey))];
    const existingTrains = new Map<string, ExistingTrainProfileRow>();
    let trainReadOk = true;
    try {
      for (let offset = 0; offset < profKeys.length; offset += 80) {
        const chunk = profKeys.slice(offset, offset + 80);
        const placeholders = chunk.map(() => '?').join(',');
        const res = await db
          .prepare(
            `SELECT profile_key, ewma_delay_min, sample_count,
                    on_time_count, late_count, early_count, max_delay_min
             FROM learned_train_profiles
             WHERE profile_key IN (${placeholders})`,
          )
          .bind(...chunk)
          .all();
        for (const r of res.results ?? []) {
          const row = r as unknown as ExistingTrainProfileRow;
          existingTrains.set(row.profile_key, row);
        }
      }
    } catch {
      trainReadOk = false;
    }

    if (trainReadOk) {
      for (const obs of pendingTrains) {
        const prev = existingTrains.get(obs.profileKey);
        const upd = updateWinsorizedEwma(
          prev?.ewma_delay_min ?? 0,
          prev?.sample_count ?? 0,
          obs.delayMin,
          {
            hardMin: -15,
            hardMax: 90,
            clampMin: -8,
            clampMax: 30,
            alpha: TRAIN_EWMA_ALPHA,
          },
        );
        if (!upd.accepted) continue;
        const onTime = (prev?.on_time_count ?? 0) + (obs.delayMin === 0 ? 1 : 0);
        const late = (prev?.late_count ?? 0) + (obs.delayMin > 0 ? 1 : 0);
        const early = (prev?.early_count ?? 0) + (obs.delayMin < 0 ? 1 : 0);
        const maxDelay = Math.max(prev?.max_delay_min ?? 0, obs.delayMin);
        existingTrains.set(obs.profileKey, {
          profile_key: obs.profileKey,
          ewma_delay_min: upd.nextValue,
          sample_count: upd.nextCount,
          on_time_count: onTime,
          late_count: late,
          early_count: early,
          max_delay_min: maxDelay,
        });
        trainUpserts.push(
          db
            .prepare(
              `INSERT INTO learned_train_profiles (
                profile_key, train_number, day_type, ewma_delay_min, sample_count,
                on_time_count, late_count, early_count, max_delay_min, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(profile_key) DO UPDATE SET
                ewma_delay_min = excluded.ewma_delay_min,
                sample_count = excluded.sample_count,
                on_time_count = excluded.on_time_count,
                late_count = excluded.late_count,
                early_count = excluded.early_count,
                max_delay_min = excluded.max_delay_min,
                updated_at = excluded.updated_at`,
            )
            .bind(
              obs.profileKey,
              obs.trainNumber,
              obs.dayType,
              upd.nextValue,
              upd.nextCount,
              onTime,
              late,
              early,
              maxDelay,
              nowIso,
            ),
        );
      }
    }
  }

  // Record observed rolling-stock compositions at most once per (train, service_date) per isolate
  if (recordedCompDate !== serviceDate) {
    recordedCompKeys.clear();
    recordedCompDate = serviceDate;
  }
  const compUpserts: D1PreparedStatement[] = [];
  for (const item of items) {
    const comp = item.composition;
    if (!comp) continue;
    const dedupeKey = `${item.trainNumber}|${comp.rawLabel}`;
    if (recordedCompKeys.has(dedupeKey)) continue;
    recordedCompKeys.add(dedupeKey);
    compUpserts.push(
      db
        .prepare(
          `INSERT INTO train_compositions (
            train_number, service_date, unit_code, family, label_hr, label_en,
            raw_label, is_low_floor, has_sleeper, observed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(train_number, service_date) DO UPDATE SET
            unit_code = excluded.unit_code,
            family = excluded.family,
            label_hr = excluded.label_hr,
            label_en = excluded.label_en,
            raw_label = excluded.raw_label,
            is_low_floor = excluded.is_low_floor,
            has_sleeper = excluded.has_sleeper,
            observed_at = excluded.observed_at`,
        )
        .bind(
          item.trainNumber,
          serviceDate,
          comp.unitCode,
          comp.family,
          comp.labelHr,
          comp.labelEn,
          comp.rawLabel,
          comp.isLowFloor === null ? null : comp.isLowFloor ? 1 : 0,
          comp.hasSleeper ? 1 : 0,
          nowIso,
        ),
    );
  }

  const allStatements = [
    ...stateUpserts,
    ...segUpserts,
    ...trainUpserts,
    ...delayInserts,
    ...compUpserts,
  ];
  if (allStatements.length > 0) {
    try {
      // Execute in chunks of 60 statements (safe for D1 batch limits)
      for (let i = 0; i < allStatements.length; i += 60) {
        await db.batch(allStatements.slice(i, i + 60));
      }
    } catch {
      return empty;
    }
  }

  return {
    statesUpdated: stateUpserts.length,
    segmentsLearned: segUpserts.length,
    trainsLearned: trainUpserts.length,
    delaysLogged: delayInserts.length,
  };
}

/**
 * Loads confident learned segment & train profiles for `dayType` from D1.
 * Also synthesizes category-agnostic `from|to|*` weighted averages so newly seen categories
 * on a corridor benefit immediately once the corridor itself has >= MIN_LEARNED_SAMPLES.
 */
export async function loadLearnedProfilesFromD1(
  db: D1Database | undefined,
  dayType: DayTypeBucket,
): Promise<LearnedProfilesBundle> {
  const empty: LearnedProfilesBundle = {
    dayType,
    updatedAt: null,
    segments: {},
    trains: {},
  };
  if (!db) return empty;

  const ready = await ensureLearnedSchema(db);
  if (!ready) return empty;

  const segments: LearnedProfilesBundle['segments'] = {};
  const trains: LearnedProfilesBundle['trains'] = {};
  const wildcardAcc = new Map<string, { weightedSum: number; samples: number }>();
  let latestUpdated: string | null = null;

  try {
    const segRes = await db
      .prepare(
        `SELECT from_stop_id, to_stop_id, category, ewma_delta_min, sample_count, updated_at
         FROM learned_segment_profiles
         WHERE day_type = ? AND sample_count >= 2
         ORDER BY sample_count DESC
         LIMIT 2500`,
      )
      .bind(dayType)
      .all();

    for (const r of segRes.results ?? []) {
      const row = r as Record<string, unknown>;
      const fromId = String(row.from_stop_id);
      const toId = String(row.to_stop_id);
      const cat = String(row.category) as TrainCategory;
      const deltaMin = Math.round(Number(row.ewma_delta_min ?? 0) * 100) / 100;
      const samples = Number(row.sample_count ?? 0);
      const upd = String(row.updated_at ?? '');
      if (upd && (!latestUpdated || upd > latestUpdated)) latestUpdated = upd;

      if (samples >= MIN_LEARNED_SAMPLES) {
        segments[buildSegmentLookupKey(fromId, toId, cat)] = { deltaMin, samples };
      }

      const wildKey = buildSegmentLookupKey(fromId, toId, '*');
      const acc = wildcardAcc.get(wildKey) ?? { weightedSum: 0, samples: 0 };
      acc.weightedSum += deltaMin * samples;
      acc.samples += samples;
      wildcardAcc.set(wildKey, acc);
    }

    for (const [wildKey, acc] of wildcardAcc) {
      if (acc.samples >= MIN_LEARNED_SAMPLES) {
        segments[wildKey] = {
          deltaMin: Math.round((acc.weightedSum / acc.samples) * 100) / 100,
          samples: acc.samples,
        };
      }
    }

    const trRes = await db
      .prepare(
        `SELECT train_number, ewma_delay_min, sample_count, updated_at
         FROM learned_train_profiles
         WHERE day_type = ? AND sample_count >= 5
         ORDER BY sample_count DESC
         LIMIT 1000`,
      )
      .bind(dayType)
      .all();

    for (const r of trRes.results ?? []) {
      const row = r as Record<string, unknown>;
      const trainNumber = String(row.train_number);
      const delayMin = Math.round(Number(row.ewma_delay_min ?? 0) * 100) / 100;
      const samples = Number(row.sample_count ?? 0);
      const upd = String(row.updated_at ?? '');
      if (upd && (!latestUpdated || upd > latestUpdated)) latestUpdated = upd;
      trains[trainNumber] = { delayMin, samples };
    }
  } catch {
    return empty;
  }

  return {
    dayType,
    updatedAt: latestUpdated,
    segments,
    trains,
  };
}

const FAMILY_LABELS: Record<
  TrainComposition['family'],
  { hr: string; en: string; isLowFloor: boolean | null }
> = {
  koncar_emu: {
    hr: 'Končar niskopodni elektromotorni (serija 6112)',
    en: 'Končar low-floor EMU (series 6112)',
    isLowFloor: true,
  },
  koncar_bemu: {
    hr: 'Končar niskopodni baterijski (serija 6012/6113)',
    en: 'Končar low-floor battery EMU (series 6012/6113)',
    isLowFloor: true,
  },
  koncar_dmu: {
    hr: 'Končar niskopodni dizelmotorni (serija 7023)',
    en: 'Končar low-floor DMU (series 7023)',
    isLowFloor: true,
  },
  icn_tilting: {
    hr: 'ICN nagibni vlak (serija 7123)',
    en: 'ICN tilting train (series 7123)',
    isLowFloor: false,
  },
  macosa_dmu: {
    hr: 'Dizelmotorni vlak (Macosa / Šveđanin)',
    en: 'Classic diesel multiple unit',
    isLowFloor: false,
  },
  macosa_emu: {
    hr: 'Elektromotorni vlak (Mađar, serija 6111)',
    en: 'Classic EMU (series 6111)',
    isLowFloor: false,
  },
  loco_coaches: {
    hr: 'Lokomotiva + putnički vagoni',
    en: 'Locomotive + passenger coaches',
    isLowFloor: false,
  },
  unknown: {
    hr: 'Zabilježena garnitura',
    en: 'Observed rolling stock',
    isLowFloor: null,
  },
};

export async function loadTrainCompositionHistoryFromD1(
  db: D1Database | undefined,
  trainNumber: string,
): Promise<{
  typicalComposition: NonNullable<TrainDelayHistory['typicalComposition']> | null;
  recentCompositions: NonNullable<TrainDelayHistory['recentCompositions']>;
}> {
  if (!db) return { typicalComposition: null, recentCompositions: [] };
  const ready = await ensureLearnedSchema(db);
  if (!ready) return { typicalComposition: null, recentCompositions: [] };

  try {
    const res = await db
      .prepare(
        `SELECT service_date, unit_code, family, label_hr, label_en, raw_label, is_low_floor
         FROM train_compositions
         WHERE train_number = ?
           AND service_date >= date('now', '-30 days')
         ORDER BY service_date DESC
         LIMIT 20`,
      )
      .bind(trainNumber)
      .all();

    const rows = (res.results ?? []).map((r) => {
      const row = r as Record<string, unknown>;
      const family = String(row.family || 'unknown') as TrainComposition['family'];
      return {
        serviceDate: String(row.service_date),
        unitCode: row.unit_code ? String(row.unit_code) : null,
        family,
        labelHr: String(row.label_hr),
        labelEn: String(row.label_en),
        rawLabel: row.raw_label ? String(row.raw_label) : null,
        isLowFloor:
          row.is_low_floor === null || row.is_low_floor === undefined
            ? null
            : Number(row.is_low_floor) === 1,
      };
    });

    if (rows.length === 0) {
      return { typicalComposition: null, recentCompositions: [] };
    }

    const counts = new Map<TrainComposition['family'], number>();
    for (const r of rows) {
      counts.set(r.family, (counts.get(r.family) ?? 0) + 1);
    }
    let topFamily: TrainComposition['family'] = rows[0].family;
    let topCount = 0;
    for (const [fam, cnt] of counts.entries()) {
      if (cnt > topCount) {
        topFamily = fam;
        topCount = cnt;
      }
    }
    const meta = FAMILY_LABELS[topFamily] ?? FAMILY_LABELS.unknown;
    const latestOfTop = rows.find((r) => r.family === topFamily);
    return {
      typicalComposition: {
        family: topFamily,
        labelHr: topFamily === 'unknown' && latestOfTop ? latestOfTop.labelHr : meta.hr,
        labelEn: topFamily === 'unknown' && latestOfTop ? latestOfTop.labelEn : meta.en,
        rawLabel: latestOfTop?.rawLabel ?? null,
        isLowFloor: meta.isLowFloor,
        count: topCount,
        totalDays: rows.length,
      },
      recentCompositions: rows.slice(0, 10),
    };
  } catch {
    return { typicalComposition: null, recentCompositions: [] };
  }
}
