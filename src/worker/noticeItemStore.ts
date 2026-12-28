import {
  classifyDailyNoticeScope,
  computeDailyItemKey,
  computeDailyTopicKey,
  extractBulletTrainNumbers,
  noticeWordSimilarity,
} from '../lib/alerts/dailyItems';
import type { DailyNoticeItemMeta, DailyNoticeScope, ServiceAlert } from '../lib/transit/types';

let itemSchemaEnsured = false;

export async function ensureNoticeItemSchema(db: D1Database): Promise<boolean> {
  if (itemSchemaEnsured) return true;
  try {
    await db.batch([
      db.prepare(`
        CREATE TABLE IF NOT EXISTS notice_items (
          service_date TEXT NOT NULL,
          item_key TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          scope TEXT NOT NULL,
          alert_id TEXT NOT NULL,
          text TEXT NOT NULL,
          train_numbers_json TEXT NOT NULL,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          is_initial_batch INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (service_date, item_key)
        )
      `),
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_notice_items_date_active ON notice_items(service_date, active)`,
      ),
      db.prepare(`
        CREATE TABLE IF NOT EXISTS notice_change_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          service_date TEXT NOT NULL,
          recorded_at TEXT NOT NULL,
          event_type TEXT NOT NULL,
          scope TEXT,
          alert_id TEXT,
          item_key TEXT,
          topic_key TEXT,
          before_text TEXT,
          after_text TEXT,
          details_json TEXT
        )
      `),
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_notice_change_log_date ON notice_change_log(service_date, recorded_at DESC)`,
      ),
    ]);
    itemSchemaEnsured = true;
    return true;
  } catch {
    return false;
  }
}

interface ExistingNoticeItemRow {
  item_key: string;
  topic_key: string;
  scope: string;
  alert_id: string;
  text: string;
  first_seen_at: string;
  last_seen_at: string;
  active: number;
  is_initial_batch: number;
}

/**
 * Tracks each individual bullet inside daily & disruption alerts on `serviceDate`:
 * - Records `first_seen_at` per bullet (marking the first sync of the day as `is_initial_batch = 1`)
 * - Detects silent HŽPP copy-edits (same topic_key or high word similarity) so users NEVER see
 *   spurious "Novo" badges or noisy HŽPP edit diffs
 * - Logs full `added` / `edited` / `removed` timeline privately in `notice_change_log` for
 *   `/api/_diagnostics/notices` only
 */
export async function syncNoticeItemsAndChangeLog(
  db: D1Database,
  alerts: ServiceAlert[],
  serviceDate: string,
  nowIso: string,
): Promise<void> {
  try {
    const ready = await ensureNoticeItemSchema(db);
    if (!ready) return;

    const trackedAlerts = alerts.filter(
      (a) => a.category === 'daily' || a.category === 'disruption',
    );
    if (trackedAlerts.length === 0) return;

    // Build deduplicated current bullet set
    interface IncomingBullet {
      itemKey: string;
      topicKey: string;
      scope: DailyNoticeScope;
      alertId: string;
      text: string;
      trains: string[];
    }
    const incomingMap = new Map<string, IncomingBullet>();
    for (const alert of trackedAlerts) {
      const bullets = alert.changes && alert.changes.length > 0 ? alert.changes : [alert.summary];
      for (const bullet of bullets) {
        const trimmed = bullet.trim();
        if (!trimmed) continue;
        const itemKey = computeDailyItemKey(trimmed);
        if (incomingMap.has(itemKey)) continue;
        const trains = extractBulletTrainNumbers(trimmed);
        const rawScope = classifyDailyNoticeScope(trimmed);
        const scope: DailyNoticeScope =
          alert.category === 'disruption' && rawScope === 'today' ? 'breaking' : rawScope;
        const topicKey = computeDailyTopicKey(trimmed, trains);
        incomingMap.set(itemKey, {
          itemKey,
          topicKey,
          scope,
          alertId: alert.id,
          text: trimmed,
          trains,
        });
      }
    }

    const existingRes = await db
      .prepare(
        `SELECT item_key, topic_key, scope, alert_id, text, first_seen_at, last_seen_at, active, is_initial_batch
         FROM notice_items
         WHERE service_date = ?`,
      )
      .bind(serviceDate)
      .all();

    const existingRows = (existingRes.results ?? []) as unknown as ExistingNoticeItemRow[];
    const isFirstSyncOfDay = existingRows.length === 0;
    const existingByKey = new Map<string, ExistingNoticeItemRow>();
    for (const row of existingRows) {
      existingByKey.set(row.item_key, row);
    }

    // Disappearing active rows are candidates for HŽPP silent copy-edits vs removals
    const disappearingActive = existingRows.filter(
      (r) => Number(r.active) === 1 && !incomingMap.has(r.item_key),
    );
    const matchedAsEditedKeys = new Set<string>();

    const batch: D1PreparedStatement[] = [];
    batch.push(
      db.prepare(`UPDATE notice_items SET active = 0 WHERE service_date = ?`).bind(serviceDate),
    );

    for (const item of incomingMap.values()) {
      const prev = existingByKey.get(item.itemKey);
      if (prev) {
        // Exact match: keep original first_seen_at & is_initial_batch
        batch.push(
          db
            .prepare(
              `UPDATE notice_items
               SET active = 1, last_seen_at = ?, alert_id = ?, scope = ?
               WHERE service_date = ? AND item_key = ?`,
            )
            .bind(nowIso, item.alertId, item.scope, serviceDate, item.itemKey),
        );
        continue;
      }

      // Check if this new itemKey is actually a silent HŽPP edit of a disappearing active item
      let editedFrom: ExistingNoticeItemRow | null = null;
      let bestSim = 0;
      for (const cand of disappearingActive) {
        if (matchedAsEditedKeys.has(cand.item_key)) continue;
        const sameTopic = cand.topic_key === item.topicKey;
        const sim = noticeWordSimilarity(cand.text, item.text);
        if (sameTopic && sim >= 0.45 && sim > bestSim) {
          editedFrom = cand;
          bestSim = sim;
        } else if (sim >= 0.68 && sim > bestSim) {
          editedFrom = cand;
          bestSim = sim;
        }
      }

      if (editedFrom) {
        matchedAsEditedKeys.add(editedFrom.item_key);
        // Inherit original first_seen_at & is_initial_batch so users NEVER see HŽPP edits as "Novo"
        batch.push(
          db
            .prepare(
              `INSERT INTO notice_items (
                service_date, item_key, topic_key, scope, alert_id, text, train_numbers_json,
                first_seen_at, last_seen_at, active, is_initial_batch
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
              ON CONFLICT(service_date, item_key) DO UPDATE SET
                active = 1, last_seen_at = excluded.last_seen_at`,
            )
            .bind(
              serviceDate,
              item.itemKey,
              item.topicKey,
              item.scope,
              item.alertId,
              item.text,
              JSON.stringify(item.trains),
              editedFrom.first_seen_at,
              nowIso,
              editedFrom.is_initial_batch,
            ),
        );
        batch.push(
          db
            .prepare(
              `INSERT INTO notice_change_log (
                service_date, recorded_at, event_type, scope, alert_id, item_key, topic_key,
                before_text, after_text, details_json
              ) VALUES (?, ?, 'edited', ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              serviceDate,
              nowIso,
              item.scope,
              item.alertId,
              item.itemKey,
              item.topicKey,
              editedFrom.text,
              item.text,
              JSON.stringify({
                previousItemKey: editedFrom.item_key,
                similarity: Number(bestSim.toFixed(2)),
              }),
            ),
        );
      } else {
        // Genuinely new bullet (either initial morning batch, or added later during the day!)
        const initialFlag = isFirstSyncOfDay ? 1 : 0;
        batch.push(
          db
            .prepare(
              `INSERT INTO notice_items (
                service_date, item_key, topic_key, scope, alert_id, text, train_numbers_json,
                first_seen_at, last_seen_at, active, is_initial_batch
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
              ON CONFLICT(service_date, item_key) DO UPDATE SET
                active = 1, last_seen_at = excluded.last_seen_at`,
            )
            .bind(
              serviceDate,
              item.itemKey,
              item.topicKey,
              item.scope,
              item.alertId,
              item.text,
              JSON.stringify(item.trains),
              nowIso,
              nowIso,
              initialFlag,
            ),
        );
        batch.push(
          db
            .prepare(
              `INSERT INTO notice_change_log (
                service_date, recorded_at, event_type, scope, alert_id, item_key, topic_key,
                before_text, after_text, details_json
              ) VALUES (?, ?, 'added', ?, ?, ?, ?, NULL, ?, ?)`,
            )
            .bind(
              serviceDate,
              nowIso,
              item.scope,
              item.alertId,
              item.itemKey,
              item.topicKey,
              item.text,
              JSON.stringify({
                isInitialBatch: isFirstSyncOfDay,
                trains: item.trains,
              }),
            ),
        );
      }
    }

    // Record genuinely removed items (not matched as silent edits) privately in notice_change_log
    for (const gone of disappearingActive) {
      if (matchedAsEditedKeys.has(gone.item_key)) continue;
      batch.push(
        db
          .prepare(
            `INSERT INTO notice_change_log (
              service_date, recorded_at, event_type, scope, alert_id, item_key, topic_key,
              before_text, after_text, details_json
            ) VALUES (?, ?, 'removed', ?, ?, ?, ?, ?, NULL, NULL)`,
          )
          .bind(
            serviceDate,
            nowIso,
            gone.scope,
            gone.alert_id,
            gone.item_key,
            gone.topic_key,
            gone.text,
          ),
      );
    }

    // Retain 21 days to keep D1 lean
    batch.push(
      db.prepare(`DELETE FROM notice_items WHERE service_date < date('now', '-21 days')`),
    );
    batch.push(
      db.prepare(`DELETE FROM notice_change_log WHERE service_date < date('now', '-21 days')`),
    );

    await db.batch(batch);
  } catch {
    // Non-fatal: never interrupt alert sync
  }
}

/**
 * Loads clean per-bullet freshness metadata for active notices on `serviceDate`.
 * Intentionally exposes ONLY `firstSeenAt`, `scope`, and `isNewToday` (never raw HŽPP edit diffs).
 */
export async function loadActiveNoticeItemMetaFromD1(
  db: D1Database,
  serviceDate: string,
): Promise<Record<string, Record<string, DailyNoticeItemMeta>>> {
  const byAlert: Record<string, Record<string, DailyNoticeItemMeta>> = {};
  try {
    const ready = await ensureNoticeItemSchema(db);
    if (!ready) return byAlert;

    const res = await db
      .prepare(
        `SELECT alert_id, item_key, scope, first_seen_at, is_initial_batch
         FROM notice_items
         WHERE service_date = ? AND active = 1`,
      )
      .bind(serviceDate)
      .all();

    for (const raw of res.results ?? []) {
      const r = raw as Record<string, unknown>;
      const alertId = String(r.alert_id);
      const itemKey = String(r.item_key);
      if (!byAlert[alertId]) byAlert[alertId] = {};
      const isNewToday = Number(r.is_initial_batch ?? 1) === 0;
      byAlert[alertId][itemKey] = {
        firstSeenAt: String(r.first_seen_at),
        scope: String(r.scope) as DailyNoticeScope,
        ...(isNewToday ? { isNewToday: true } : {}),
      };
    }
  } catch {
    // Non-fatal
  }
  return byAlert;
}

export interface StoredNoticeChangeEvent {
  id: number;
  serviceDate: string;
  recordedAt: string;
  eventType: 'added' | 'edited' | 'removed';
  scope: string | null;
  alertId: string | null;
  itemKey: string | null;
  topicKey: string | null;
  beforeText: string | null;
  afterText: string | null;
  details: unknown;
}

/**
 * Hidden diagnostics-only reader returning the chronological HŽPP notice timeline
 * (additions, silent HŽPP edits with before/after text, and removals).
 */
export async function loadNoticeChangeTimelineFromD1(
  db: D1Database,
  days = 14,
): Promise<StoredNoticeChangeEvent[]> {
  const safeDays = Math.max(1, Math.min(30, Math.round(days)));
  try {
    const ready = await ensureNoticeItemSchema(db);
    if (!ready) return [];

    const res = await db
      .prepare(
        `SELECT id, service_date, recorded_at, event_type, scope, alert_id,
                item_key, topic_key, before_text, after_text, details_json
         FROM notice_change_log
         WHERE service_date >= date('now', '-' || ? || ' days')
         ORDER BY recorded_at DESC, id DESC
         LIMIT 300`,
      )
      .bind(safeDays)
      .all();

    return (res.results ?? []).map((raw) => {
      const r = raw as Record<string, unknown>;
      let details: unknown = null;
      if (r.details_json) {
        try {
          details = JSON.parse(String(r.details_json));
        } catch {
          details = String(r.details_json);
        }
      }
      return {
        id: Number(r.id),
        serviceDate: String(r.service_date),
        recordedAt: String(r.recorded_at),
        eventType: String(r.event_type) as StoredNoticeChangeEvent['eventType'],
        scope: r.scope ? String(r.scope) : null,
        alertId: r.alert_id ? String(r.alert_id) : null,
        itemKey: r.item_key ? String(r.item_key) : null,
        topicKey: r.topic_key ? String(r.topic_key) : null,
        beforeText: r.before_text ? String(r.before_text) : null,
        afterText: r.after_text ? String(r.after_text) : null,
        details,
      };
    });
  } catch {
    return [];
  }
}
