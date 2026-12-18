-- M5 part 3: money (SPEC §8), Stripe test mode. PageWatt never holds money: Stripe charges payers and
-- Connect transfers pay sites. These tables are PageWatt's record of what was owed and what Stripe did.
-- Amounts: nano-dollars for usage (as in receipts), cents for Stripe.

-- Stripe ids per account: a customer and payment method (to pay for market work), a Connect account (to be paid).
ALTER TABLE owners ADD COLUMN stripe_customer TEXT;
ALTER TABLE owners ADD COLUMN stripe_payment_method TEXT;
ALTER TABLE owners ADD COLUMN card TEXT;
ALTER TABLE owners ADD COLUMN stripe_account TEXT;
ALTER TABLE owners ADD COLUMN payouts_enabled INTEGER NOT NULL DEFAULT 0;

-- One row per market receipt (hour, bid, seller). payer: the account that placed the bid (a buyer, or a
-- site owner's speedrun); payee: the selling site's owner (null for sites run by the platform).
CREATE TABLE usage (hour INTEGER NOT NULL, bid TEXT NOT NULL, seller TEXT NOT NULL, payer TEXT, payee TEXT,
  work INTEGER NOT NULL, amount INTEGER NOT NULL, fee INTEGER NOT NULL, PRIMARY KEY (hour, bid, seller));
CREATE INDEX usage_payer ON usage (payer, hour);
CREATE INDEX usage_payee ON usage (payee, hour);

-- Charges to payers (state: pending | succeeded | failed). refunded: cents given back after a dispute.
CREATE TABLE charges (id TEXT PRIMARY KEY, payer TEXT NOT NULL, cents INTEGER NOT NULL, state TEXT NOT NULL, stripe_id TEXT,
  error TEXT, refunded INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE INDEX charges_payer ON charges (payer, created);

-- Transfers to payees' Connect accounts (state: pending | succeeded | failed).
CREATE TABLE transfers (id TEXT PRIMARY KEY, payee TEXT NOT NULL, cents INTEGER NOT NULL, state TEXT NOT NULL, stripe_id TEXT,
  error TEXT, created INTEGER NOT NULL);
CREATE INDEX transfers_payee ON transfers (payee, created);

-- A payer contests a charge (state: open | refunded | rejected); the admin decides.
CREATE TABLE disputes (id TEXT PRIMARY KEY, charge TEXT NOT NULL, payer TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL,
  cents INTEGER, note TEXT, created INTEGER NOT NULL, decided INTEGER);
CREATE INDEX disputes_state ON disputes (state, created);
