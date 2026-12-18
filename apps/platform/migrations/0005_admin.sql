-- M6: the admin console (SPEC §9). Audit log, admin settings (global pause), stopped sites, daily rollups.

-- Every admin action: who (always "admin": one operator behind Cloudflare Access), what, on what, why.
CREATE TABLE admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL, action TEXT NOT NULL,
  target TEXT, note TEXT, detail TEXT);
CREATE INDEX admin_audit_at ON admin_audit (at);

-- Platform switches set by the admin. key "pause" = "1": the lease route hands out no work at all.
CREATE TABLE admin_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL);

-- Kill switch per site: no leases for its visitors, and none of its jobs leased to anyone else.
CREATE TABLE stopped_sites (site TEXT PRIMARY KEY, at INTEGER NOT NULL, note TEXT);

-- Daily rollups, written once a day by the platform's cron trigger (UTC days). One row per metric
-- and dimension (dim '' for totals; a mode or market otherwise). History and CSV read only this table.
CREATE TABLE daily_rollup (day TEXT NOT NULL, metric TEXT NOT NULL, dim TEXT NOT NULL DEFAULT '', value REAL NOT NULL,
  PRIMARY KEY (day, metric, dim));

-- Admin views read work per day across all sites: index by day so they never scan older days.
CREATE INDEX capacity_day ON capacity (day, kind);
CREATE INDEX contributions_day ON contributions (day, who);
CREATE INDEX sites_created ON sites (created);
