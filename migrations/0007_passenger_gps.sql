-- Ephemeral anonymous rail-snapped passenger GPS pings (4-minute TTL, zero user identity stored)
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
);

CREATE INDEX IF NOT EXISTS idx_passenger_gps_expires
  ON passenger_gps_pings(expires_at);

CREATE INDEX IF NOT EXISTS idx_passenger_gps_train_expires
  ON passenger_gps_pings(train_number, expires_at);
