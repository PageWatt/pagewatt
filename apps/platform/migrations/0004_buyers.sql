-- M5 part 2: buyers (SPEC §8.1). A buyer is an account (owners table) with a buyer profile.
-- state: new (orders go to review) | trusted (orders go live after automated checks) | blocked.
-- site: the queue that holds the buyer's jobs (never leased by its own visitors: it has none).
CREATE TABLE buyers (owner TEXT PRIMARY KEY, site TEXT NOT NULL UNIQUE, name TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'new', created INTEGER NOT NULL);

-- Buyers' public signing keys (Ed25519 "x", base64url). The private half never reaches PageWatt.
CREATE TABLE buyer_keys (kid TEXT PRIMARY KEY, owner TEXT NOT NULL, x TEXT NOT NULL, label TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER);
CREATE INDEX buyer_keys_owner ON buyer_keys (owner);

-- Signed orders. The order text itself is not kept (its inputs live in the job); its hash and the
-- buyer's signature are, as proof of who asked for what. The same signed order can't be sent twice.
-- state: review | live | rejected | cancelled | killed | done
CREATE TABLE orders (id TEXT PRIMARY KEY, owner TEXT NOT NULL, kid TEXT NOT NULL, sha256 TEXT NOT NULL UNIQUE, signature TEXT NOT NULL,
  job TEXT NOT NULL, bid TEXT, market TEXT NOT NULL, name TEXT NOT NULL, price INTEGER NOT NULL, budget INTEGER NOT NULL, deadline INTEGER,
  inputs INTEGER NOT NULL, state TEXT NOT NULL, checks TEXT NOT NULL, sample TEXT NOT NULL, note TEXT, created INTEGER NOT NULL, decided INTEGER);
CREATE INDEX orders_owner ON orders (owner, created);
CREATE INDEX orders_state ON orders (state, created);
