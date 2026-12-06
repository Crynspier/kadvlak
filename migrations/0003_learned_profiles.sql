-- Kadvlak D1 migration 0003: Day-by-day statistical learning of segment travel drift & train delay profiles
-- Enables increasingly accurate predicted train positions between confirmed stations within D1 free tier.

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
);

CREATE TABLE IF NOT EXISTS learned_segment_profiles (
  segment_key TEXT PRIMARY KEY,        -- "<from_stop_id>|<to_stop_id>|<category>|<day_type>"
  from_stop_id TEXT NOT NULL,
  to_stop_id TEXT NOT NULL,
  category TEXT NOT NULL,              -- P | B | IC | ICN | IR | U
  day_type TEXT NOT NULL,              -- 'weekday' | 'weekend'
  ewma_delta_min REAL NOT NULL,        -- learned excess delay drift (+ slower, - faster than schedule)
  sample_count INTEGER NOT NULL,
  last_delta_min REAL NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_learned_seg_day_samples
  ON learned_segment_profiles(day_type, sample_count);

CREATE TABLE IF NOT EXISTS learned_train_profiles (
  profile_key TEXT PRIMARY KEY,        -- "<train_number>|<day_type>"
  train_number TEXT NOT NULL,
  day_type TEXT NOT NULL,              -- 'weekday' | 'weekend'
  ewma_delay_min REAL NOT NULL,
  sample_count INTEGER NOT NULL,
  on_time_count INTEGER NOT NULL DEFAULT 0,
  late_count INTEGER NOT NULL DEFAULT 0,
  early_count INTEGER NOT NULL DEFAULT 0,
  max_delay_min INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_learned_train_day_samples
  ON learned_train_profiles(day_type, sample_count);
