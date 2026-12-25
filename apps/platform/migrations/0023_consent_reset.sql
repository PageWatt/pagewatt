-- A site owner can ask every reader again (dashboard "Ask every reader again"): answers given before this time
-- (ms) are forgotten by the runner, which shows the banner as on a first visit.
ALTER TABLE sites ADD COLUMN consent_reset INTEGER NOT NULL DEFAULT 0;
