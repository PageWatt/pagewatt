-- Direct payments per seller (organization) instead of per site, one statement a month for each buyer, and
-- automatic confirmation for sellers that chose it (src/direct.ts).
-- From now on direct_payments.seller and direct_due.seller are '' (the whole organization); older rows name a site.

-- 1: a payment that this organization does not answer within 14 days counts as received.
ALTER TABLE orgs ADD COLUMN auto_confirm INTEGER NOT NULL DEFAULT 0;
-- 1: confirmed that way, not by a person.
ALTER TABLE direct_payments ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;

DELETE FROM direct_due WHERE seller <> '';

-- Statements sent to each buyer: when, for how many sellers, and the total.
CREATE TABLE direct_statements (payer TEXT NOT NULL, at INTEGER NOT NULL, sellers INTEGER NOT NULL, cents INTEGER NOT NULL, PRIMARY KEY (payer, at));
