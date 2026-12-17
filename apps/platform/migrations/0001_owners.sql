-- Site owners, their sessions and sites. Contributors are never stored here (they only exist as
-- random keys inside each site's queue). Owners are identified by a verified email, nothing else.

CREATE TABLE owners (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created INTEGER NOT NULL);

-- Only hashes of tokens are stored: a database leak gives no working login.
CREATE TABLE sessions (hash TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE login_links (hash TEXT PRIMARY KEY, email TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE INDEX login_links_email ON login_links (email, created);

CREATE TABLE sites (id TEXT PRIMARY KEY, owner TEXT NOT NULL, domain TEXT NOT NULL, verify_token TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0, verified_at INTEGER, created INTEGER NOT NULL);
CREATE INDEX sites_owner ON sites (owner);
CREATE INDEX sites_domain ON sites (domain);

CREATE TABLE api_keys (hash TEXT PRIMARY KEY, prefix TEXT NOT NULL, site TEXT NOT NULL, label TEXT NOT NULL,
  created INTEGER NOT NULL, last_used INTEGER);
CREATE INDEX api_keys_site ON api_keys (site);
