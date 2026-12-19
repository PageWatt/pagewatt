-- Direct payments: buyers pay the sites that did their work themselves; PageWatt keeps the tabs and never
-- receives or sends the money (src/direct.ts).

-- How an organization is paid (a link to its own payment page, instructions), how much one buyer may owe each
-- of its sites (cents; null = default), and when it agreed, as a buyer, to pay sites directly.
ALTER TABLE orgs ADD COLUMN pay_link TEXT;
ALTER TABLE orgs ADD COLUMN pay_note TEXT;
ALTER TABLE orgs ADD COLUMN tab_limit INTEGER;
ALTER TABLE orgs ADD COLUMN direct_terms INTEGER;

-- 1: this hour of work is paid directly. 0: it belongs to the Stripe records (charges, transfers).
ALTER TABLE usage ADD COLUMN direct INTEGER NOT NULL DEFAULT 0;

-- What buyers say they paid and what sites answered. kind: paid | waived (written off by the site).
-- state: sent (the buyer says it is paid) | confirmed | rejected (the site did not receive it).
CREATE TABLE direct_payments (id TEXT PRIMARY KEY, payer TEXT NOT NULL, seller TEXT NOT NULL, payee TEXT NOT NULL, cents INTEGER NOT NULL,
  kind TEXT NOT NULL, state TEXT NOT NULL, reference TEXT, created INTEGER NOT NULL, decided INTEGER);
CREATE INDEX direct_payments_payer ON direct_payments (payer, created);
CREATE INDEX direct_payments_payee ON direct_payments (payee, created);
-- One payment at a time waits for the site's answer on each tab.
CREATE UNIQUE INDEX direct_payments_sent ON direct_payments (payer, seller, payee) WHERE state = 'sent';

-- Tabs at or above the statement amount, and since when.
CREATE TABLE direct_due (payer TEXT NOT NULL, seller TEXT NOT NULL, payee TEXT NOT NULL, since INTEGER NOT NULL, warned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (payer, seller, payee));
