-- Site share offers addressed to an email (SPEC §3.5). Sharing by email never says whether the address has an
-- account: the offer waits until someone logged in with that address accepts it into an organization they manage.
CREATE TABLE IF NOT EXISTS share_offers (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  created INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  expires INTEGER NOT NULL,
  accepted INTEGER,
  declined INTEGER
);
CREATE INDEX IF NOT EXISTS share_offers_email ON share_offers (email, created);
CREATE INDEX IF NOT EXISTS share_offers_site ON share_offers (site, created);
