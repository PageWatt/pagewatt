-- Work by kind of device, per day (UTC), for the desktop/mobile split on the stats page (SPEC §11).
-- class: 'computer' or 'mobile' (phones and tablets). Totals only: no site, no contributor.
CREATE TABLE device_work (day TEXT NOT NULL, class TEXT NOT NULL, tasks INTEGER NOT NULL DEFAULT 0, milli INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, class));
