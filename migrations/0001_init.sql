-- Kadvlak Cloudflare D1 schema (SQLite)

CREATE TABLE IF NOT EXISTS service_alerts (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,           -- 'daily' | 'works' | 'disruption'
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  corridor TEXT,                    -- normalized corridor name, e.g. 'Varaždin - Koprivnica'
  is_replacement_bus INTEGER NOT NULL DEFAULT 0,
  train_numbers_json TEXT NOT NULL DEFAULT '[]',
  stop_names_json TEXT NOT NULL DEFAULT '[]',
  delay_minutes INTEGER,
  valid_from TEXT,
  valid_to TEXT,
  source_url TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_service_alerts_active ON service_alerts(active, category);
CREATE INDEX IF NOT EXISTS idx_service_alerts_last_seen ON service_alerts(last_seen_at);

CREATE TABLE IF NOT EXISTS delay_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  observed_at TEXT NOT NULL,        -- ISO UTC timestamp
  service_date TEXT NOT NULL,       -- YYYY-MM-DD in Europe/Zagreb
  train_number TEXT,                -- nullable for corridor-wide notices
  corridor TEXT,
  delay_minutes INTEGER NOT NULL DEFAULT 0,
  is_replacement_bus INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,             -- 'hzpp_notice' | 'npt_rt'
  note TEXT
);

CREATE INDEX IF NOT EXISTS idx_delay_obs_date ON delay_observations(service_date);
CREATE INDEX IF NOT EXISTS idx_delay_obs_train ON delay_observations(train_number, service_date);
CREATE INDEX IF NOT EXISTS idx_delay_obs_corridor ON delay_observations(corridor, service_date);

CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
