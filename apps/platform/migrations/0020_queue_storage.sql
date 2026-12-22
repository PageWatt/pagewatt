-- Size of each site's queue database (jobs, tasks, results), read when the hourly retention run visits it
-- (src/retention.ts). For the admin console and its storage alerts.
CREATE TABLE queue_storage (site TEXT PRIMARY KEY, bytes INTEGER NOT NULL, jobs INTEGER NOT NULL, checked INTEGER NOT NULL);
