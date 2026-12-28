-- Hidden HŽPP notice parser diagnostics & 21-day daily-notice archive for parser hardening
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
);

CREATE INDEX IF NOT EXISTS idx_notice_diag_date_kind
  ON notice_diagnostics(seen_date, kind);
