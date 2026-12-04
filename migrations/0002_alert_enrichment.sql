-- Kadvlak D1 migration 0002: rich alert fields & cached OSRM paved-road bus routes
-- Enables 15-minute live Worker Cron to auto-enrich brand new HŽPP notices with corridor stops & bus road geometry

ALTER TABLE service_alerts ADD COLUMN changes_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE service_alerts ADD COLUMN time_window TEXT;
ALTER TABLE service_alerts ADD COLUMN impact_type TEXT;
ALTER TABLE service_alerts ADD COLUMN corridor_stop_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE service_alerts ADD COLUMN corridor_stop_names_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE service_alerts ADD COLUMN bus_stop_locations_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE service_alerts ADD COLUMN bus_route_coords_json TEXT;
ALTER TABLE service_alerts ADD COLUMN bus_distance_km REAL;
ALTER TABLE service_alerts ADD COLUMN bus_duration_min INTEGER;

CREATE TABLE IF NOT EXISTS corridor_bus_cache (
  corridor_key TEXT PRIMARY KEY,
  bus_route_coords_json TEXT NOT NULL,
  bus_distance_km REAL NOT NULL,
  bus_duration_min INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
