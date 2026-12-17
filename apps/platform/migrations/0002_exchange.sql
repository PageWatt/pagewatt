-- Exchange credits (SPEC §3.2–3.3). 1 credit = 1 second of reference work; amounts in millicredits.
-- Double entry: every transaction (txn) is a set of rows summing to zero, so all balances sum to zero.
-- Accounts: site:<id>, escrow:<site>:<job> (credits set aside for a job's outside work), issuance (grants).
CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, txn TEXT NOT NULL, at INTEGER NOT NULL,
  account TEXT NOT NULL, amount INTEGER NOT NULL, kind TEXT NOT NULL, memo TEXT);
CREATE INDEX ledger_account ON ledger (account, id);
CREATE INDEX ledger_txn ON ledger (txn);

-- What a site does with its visitors' capacity when its own queue is empty: bank | donate | off.
ALTER TABLE sites ADD COLUMN idle TEXT NOT NULL DEFAULT 'bank';

-- Daily capacity per site, in millicredits of reference work: own | earned | bought | donated.
CREATE TABLE capacity (site TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, milli INTEGER NOT NULL DEFAULT 0,
  tasks INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site, day, kind));
