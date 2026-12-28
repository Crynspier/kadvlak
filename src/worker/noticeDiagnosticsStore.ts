import type { NoticeDiagnosticKind, NoticeDiagnosticRecord } from '../lib/alerts/diagnostics';

let diagSchemaEnsured = false;

export async function ensureNoticeDiagnosticsSchema(db: D1Database): Promise<boolean> {
  if (diagSchemaEnsured) return true;
  try {
    await db.batch([
      db.prepare(`
        CREATE TABLE IF NOT EXISTS notice_diagnostics (
          fingerprint TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          seen_date TEXT NOT NULL,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          occurrences INTEGER NOT NULL DEFAULT 1,
          alert_id TEXT,
          alert_category TEXT,
          alert_title TEXT,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL
        )
      `),
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_notice_diag_date_kind ON notice_diagnostics(seen_date, kind)`,
      ),
    ]);
    diagSchemaEnsured = true;
    return true;
  } catch {
    return false;
  }
}

export async function recordNoticeDiagnosticsToD1(
  db: D1Database,
  records: NoticeDiagnosticRecord[],
  serviceDate: string,
  nowIso: string,
): Promise<void> {
  if (records.length === 0) return;
  try {
    const ready = await ensureNoticeDiagnosticsSchema(db);
    if (!ready) return;

    const batch: D1PreparedStatement[] = [];
    for (const rec of records.slice(0, 60)) {
      batch.push(
        db
          .prepare(
            `INSERT INTO notice_diagnostics (
              fingerprint, kind, seen_date, first_seen_at, last_seen_at,
              occurrences, alert_id, alert_category, alert_title, summary, payload_json
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
            ON CONFLICT(fingerprint) DO UPDATE SET
              seen_date = excluded.seen_date,
              last_seen_at = excluded.last_seen_at,
              occurrences = notice_diagnostics.occurrences + 1,
              summary = excluded.summary,
              payload_json = excluded.payload_json`,
          )
          .bind(
            rec.fingerprint,
            rec.kind,
            serviceDate,
            nowIso,
            nowIso,
            rec.alertId,
            rec.alertCategory,
            rec.alertTitle,
            rec.summary,
            JSON.stringify(rec.payload),
          ),
      );
    }

    // Keep D1 compact: retain 21 days of diagnostics & daily notice archives
    batch.push(
      db.prepare(`DELETE FROM notice_diagnostics WHERE seen_date < date('now', '-21 days')`),
    );

    await db.batch(batch);
  } catch {
    // Non-fatal: parser diagnostics must never interrupt alert syncing
  }
}

export interface StoredNoticeDiagnosticRow {
  fingerprint: string;
  kind: NoticeDiagnosticKind;
  seenDate: string;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrences: number;
  alertId: string | null;
  alertCategory: string | null;
  alertTitle: string | null;
  summary: string;
  payload: unknown;
}

export async function loadNoticeDiagnosticsFromD1(
  db: D1Database,
  days = 14,
): Promise<{
  daysWindow: number;
  countsByKind: Record<string, number>;
  anomalies: StoredNoticeDiagnosticRow[];
  dailyArchive: StoredNoticeDiagnosticRow[];
}> {
  const safeDays = Math.max(1, Math.min(30, Math.round(days)));
  const empty = {
    daysWindow: safeDays,
    countsByKind: {} as Record<string, number>,
    anomalies: [] as StoredNoticeDiagnosticRow[],
    dailyArchive: [] as StoredNoticeDiagnosticRow[],
  };
  try {
    const ready = await ensureNoticeDiagnosticsSchema(db);
    if (!ready) return empty;

    const res = await db
      .prepare(
        `SELECT fingerprint, kind, seen_date, first_seen_at, last_seen_at,
                occurrences, alert_id, alert_category, alert_title, summary, payload_json
         FROM notice_diagnostics
         WHERE seen_date >= date('now', '-' || ? || ' days')
         ORDER BY last_seen_at DESC
         LIMIT 250`,
      )
      .bind(safeDays)
      .all();

    const countsByKind: Record<string, number> = {};
    const anomalies: StoredNoticeDiagnosticRow[] = [];
    const dailyArchive: StoredNoticeDiagnosticRow[] = [];

    for (const raw of res.results ?? []) {
      const r = raw as Record<string, unknown>;
      const kind = String(r.kind) as NoticeDiagnosticKind;
      countsByKind[kind] = (countsByKind[kind] ?? 0) + 1;
      let payload: unknown = null;
      try {
        payload = JSON.parse(String(r.payload_json ?? '{}'));
      } catch {
        payload = String(r.payload_json ?? '');
      }
      const item: StoredNoticeDiagnosticRow = {
        fingerprint: String(r.fingerprint),
        kind,
        seenDate: String(r.seen_date),
        firstSeenAt: String(r.first_seen_at),
        lastSeenAt: String(r.last_seen_at),
        occurrences: Number(r.occurrences ?? 1),
        alertId: r.alert_id ? String(r.alert_id) : null,
        alertCategory: r.alert_category ? String(r.alert_category) : null,
        alertTitle: r.alert_title ? String(r.alert_title) : null,
        summary: String(r.summary),
        payload,
      };
      if (kind === 'daily_snapshot') {
        dailyArchive.push(item);
      } else {
        anomalies.push(item);
      }
    }

    return {
      daysWindow: safeDays,
      countsByKind,
      anomalies,
      dailyArchive,
    };
  } catch {
    return empty;
  }
}
