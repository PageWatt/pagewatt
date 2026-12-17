-- M4: contributor impact. Contributors are known only by the SHA-256 of their local random key.

-- Work done by each contributor, per day, per site worked for, per mode (own, exchange, cause, platform).
CREATE TABLE contributions (
  who TEXT NOT NULL,
  day TEXT NOT NULL,
  site TEXT NOT NULL,
  mode TEXT NOT NULL,
  tasks INTEGER NOT NULL DEFAULT 0,
  milli INTEGER NOT NULL DEFAULT 0,
  busy_ms INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (who, day, site, mode)
);

-- Opt-in public impact pages: one profile groups the keys a person's browsers made on different sites.
CREATE TABLE impact_profiles (id TEXT PRIMARY KEY, created INTEGER NOT NULL);
CREATE TABLE impact_keys (who TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES impact_profiles(id) ON DELETE CASCADE);
CREATE INDEX impact_keys_profile ON impact_keys (profile);
