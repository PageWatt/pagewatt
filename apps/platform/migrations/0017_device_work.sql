-- Work done by enrolled private-fleet devices, per day (admin console and growth numbers). The key is the
-- device's fleet hash (fleet_devices.contributor), never the contributor hash of `contributions`: joining the
-- two would tie an account to the sites a person reads.
CREATE TABLE fleet_work (contributor TEXT NOT NULL, day TEXT NOT NULL, tasks INTEGER NOT NULL DEFAULT 0,
  milli INTEGER NOT NULL DEFAULT 0, busy_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (contributor, day));
CREATE INDEX fleet_work_day ON fleet_work (day);

-- 1 when the work came from an enrolled device, so that it is not counted as an anonymous visitor.
ALTER TABLE contributions ADD COLUMN fleet INTEGER NOT NULL DEFAULT 0;
UPDATE contributions SET fleet = 1 WHERE site IN (SELECT site FROM fleet_settings);
