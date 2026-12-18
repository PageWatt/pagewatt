-- Desktop workers (apps/desktop): a computer running the PageWatt worker in the background, a fleet device of
-- its member's organization, configured entirely from the dashboard (Computers page).
-- Pairing across two browsers: the worker (headless, no session) posts a pairing request under the sha256 of a
-- random code it opens in the member's browser; the member approves it in the dashboard; the worker claims its
-- refresh secret with the code. Rows live 15 minutes; the secret is kept here only until it is claimed.
CREATE TABLE fleet_pairings (code TEXT PRIMARY KEY, public_key TEXT NOT NULL, contributor TEXT NOT NULL, label TEXT NOT NULL,
  created INTEGER NOT NULL, expires INTEGER NOT NULL, device TEXT, org TEXT, org_name TEXT, secret TEXT);
-- browser (dashboard, overnight app) or desktop; settings (JSON, desktop only); last heartbeat and what it reported.
ALTER TABLE fleet_devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'browser';
ALTER TABLE fleet_devices ADD COLUMN settings TEXT;
ALTER TABLE fleet_devices ADD COLUMN seen INTEGER;
ALTER TABLE fleet_devices ADD COLUMN status TEXT;
