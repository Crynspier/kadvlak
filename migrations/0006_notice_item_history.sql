-- Per-bullet daily/disruption notice tracking for clean freshness timestamps & hidden backend diff audit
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
);

CREATE INDEX IF NOT EXISTS idx_notice_items_date_active
  ON notice_items(service_date, active);

-- Strictly hidden backend timeline of HŽPP notice additions, silent copy-edits, and removals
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
);

CREATE INDEX IF NOT EXISTS idx_notice_change_log_date
  ON notice_change_log(service_date, recorded_at DESC);
