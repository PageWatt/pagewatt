-- Device speeds: busy seconds per device class (device_work), and results sent from the speed test (bench.pagewatt.com).
ALTER TABLE device_work ADD COLUMN busy_ms INTEGER NOT NULL DEFAULT 0;
CREATE TABLE speed_results (
  id TEXT PRIMARY KEY,
  created INTEGER NOT NULL,
  class TEXT NOT NULL,        -- computer, phone or tablet
  os TEXT NOT NULL,
  browser TEXT NOT NULL,
  gpu TEXT NOT NULL,          -- WebGPU adapter vendor and architecture, as the browser reports them
  f16 INTEGER NOT NULL,
  speed REAL NOT NULL,        -- first minute, × the reference laptop at full GPU
  sustained REAL NOT NULL,    -- last minute
  seconds INTEGER NOT NULL
);
CREATE INDEX speed_results_created ON speed_results (created);
