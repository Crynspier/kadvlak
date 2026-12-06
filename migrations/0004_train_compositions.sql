-- Daily observed rolling stock / train compositions (at most 1 row per train per service date)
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
);

CREATE INDEX IF NOT EXISTS idx_train_comp_train_date
  ON train_compositions(train_number, service_date DESC);
