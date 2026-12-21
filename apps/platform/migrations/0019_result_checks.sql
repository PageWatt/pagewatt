-- What verification costs, per day (UTC), over all queues except private fleets: results that were useful, second
-- copies made to compare, test tasks with a known answer, and results that were refused. Totals only.
-- milli = reference work (0 for models without a reference speed). fresh = results sent by browsers not yet trusted.
CREATE TABLE result_checks (day TEXT PRIMARY KEY,
  useful INTEGER NOT NULL DEFAULT 0, useful_milli INTEGER NOT NULL DEFAULT 0,
  copies INTEGER NOT NULL DEFAULT 0, copies_milli INTEGER NOT NULL DEFAULT 0,
  tests INTEGER NOT NULL DEFAULT 0, tests_milli INTEGER NOT NULL DEFAULT 0,
  refused INTEGER NOT NULL DEFAULT 0, refused_milli INTEGER NOT NULL DEFAULT 0,
  fresh INTEGER NOT NULL DEFAULT 0);
