-- Organizations and IAM (SPEC §3.5). Organizations own sites, API keys, the buyer profile and billing;
-- people (owners table: a verified email) are members of organizations with a role.
--
-- Safe to apply once on the live database: only CREATE TABLE, ADD COLUMN, INSERT…SELECT and UPDATE.
-- Nothing is dropped or renamed (other code may still read the old columns during the change).
--
-- Backfill: every existing account gets a personal organization whose id IS the account id. So every
-- place that stored an account id as the party (buyers.owner, buyer_keys.owner, orders.owner, receipts'
-- "buyer:<id>", usage.payer/payee, charges.payer, transfers.payee, disputes.payer) already names the
-- right organization, and old receipts import unchanged. From now on these columns hold organization ids.
--
-- Can be dropped later, once all code reads the new places (a later migration, after a release):
--   owners.stripe_customer, owners.stripe_payment_method, owners.card, owners.stripe_account,
--   owners.payouts_enabled (now on orgs). sites.owner stays: it records who added the site.

CREATE TABLE orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  personal INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  stripe_customer TEXT,
  stripe_payment_method TEXT,
  card TEXT,
  stripe_account TEXT,
  payouts_enabled INTEGER NOT NULL DEFAULT 0
);

-- role: owner | admin | developer | billing | viewer (iam.ts). Every organization keeps at least one owner.
CREATE TABLE members (org TEXT NOT NULL, owner TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL, invited_by TEXT,
  PRIMARY KEY (org, owner));
CREATE INDEX members_owner ON members (owner);

-- Invitations by email: single use, expiring. Only the token's hash is stored.
CREATE TABLE invites (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, org TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL,
  invited_by TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, accepted INTEGER, revoked INTEGER);
CREATE INDEX invites_org ON invites (org, created);
CREATE INDEX invites_email ON invites (email, created);

-- A site shared with another organization, with a role limited to that site (viewer | developer).
CREATE TABLE site_shares (site TEXT NOT NULL, org TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL, created_by TEXT NOT NULL,
  PRIMARY KEY (site, org));
CREATE INDEX site_shares_org ON site_shares (org);

-- What members did. country: the CF-IPCountry header only; IP addresses are never stored.
CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, org TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT, actor_email TEXT,
  action TEXT NOT NULL, target TEXT, detail TEXT, country TEXT);
CREATE INDEX audit_org ON audit (org, id);

-- The organization that owns each site (sites.owner now means: the person who added it).
ALTER TABLE sites ADD COLUMN org TEXT;
CREATE INDEX sites_org ON sites (org);

-- API keys: what they may do (read | jobs) and who made them.
ALTER TABLE api_keys ADD COLUMN role TEXT NOT NULL DEFAULT 'jobs';
ALTER TABLE api_keys ADD COLUMN created_by TEXT;

-- Sessions: the organization being worked on, and what the sessions list shows (no IP address).
ALTER TABLE sessions ADD COLUMN org TEXT;
ALTER TABLE sessions ADD COLUMN created INTEGER;
ALTER TABLE sessions ADD COLUMN last_seen INTEGER;
ALTER TABLE sessions ADD COLUMN country TEXT;
ALTER TABLE sessions ADD COLUMN device TEXT;
CREATE INDEX sessions_owner ON sessions (owner);

-- ---- Backfill ----

INSERT OR IGNORE INTO orgs (id, name, personal, created, stripe_customer, stripe_payment_method, card, stripe_account, payouts_enabled)
  SELECT id, email, 1, created, stripe_customer, stripe_payment_method, card, stripe_account, payouts_enabled FROM owners;
INSERT OR IGNORE INTO members (org, owner, role, created) SELECT id, id, 'owner', created FROM owners;
UPDATE sites SET org = owner WHERE org IS NULL;
UPDATE api_keys SET created_by = (SELECT owner FROM sites WHERE sites.id = api_keys.site) WHERE created_by IS NULL;
UPDATE sessions SET org = owner, created = expires - 30 * 86400000 WHERE org IS NULL;
INSERT INTO audit (org, at, actor, actor_email, action, target, detail)
  SELECT id, created, id, email, 'org.create', id, 'personal organization (created when organizations were introduced)' FROM owners;
