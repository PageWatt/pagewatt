-- Two-factor authentication (TOTP), organization 2FA policy, and account / organization deletion (SPEC §3.5).
-- Safe to apply once on the live database: only CREATE TABLE and ADD COLUMN.

-- TOTP: secrets are AES-GCM encrypted with the TOTP_KEY Worker secret. totp_pending: a secret shown during
-- enrollment, not yet confirmed. totp_step: the last accepted 30 s step (replay protection).
-- totp_reset: an organization owner reset this person's 2FA; they must enroll again before anything else.
ALTER TABLE owners ADD COLUMN totp_secret TEXT;
ALTER TABLE owners ADD COLUMN totp_pending TEXT;
ALTER TABLE owners ADD COLUMN totp_step INTEGER;
ALTER TABLE owners ADD COLUMN totp_enabled INTEGER;
ALTER TABLE owners ADD COLUMN totp_reset INTEGER;
-- Account deletion: soft-deleted at deleted_at, purged 30 days later unless the person logs in again.
ALTER TABLE owners ADD COLUMN deleted_at INTEGER;

-- One-time recovery codes (sha256 only).
CREATE TABLE recovery_codes (owner TEXT NOT NULL, hash TEXT NOT NULL, used INTEGER, PRIMARY KEY (owner, hash));

-- Failed codes, for the rate limit (5 per 10 minutes per account). Old rows are deleted as new ones come.
CREATE TABLE totp_failures (owner TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX totp_failures_owner ON totp_failures (owner, at);

-- "Trust this device for 30 days": a random cookie, stored hashed, revocable from the Sessions list.
CREATE TABLE trusted_devices (hash TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
  country TEXT, device TEXT);
CREATE INDEX trusted_devices_owner ON trusted_devices (owner);

-- A pending session has passed the first factor only: it can call the 2FA verify endpoint and nothing else.
ALTER TABLE sessions ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;

-- Organization policy: require 2FA for all members (grace period in days from the policy start or the member joining).
ALTER TABLE orgs ADD COLUMN require_2fa INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orgs ADD COLUMN require_2fa_since INTEGER;
ALTER TABLE orgs ADD COLUMN require_2fa_grace INTEGER NOT NULL DEFAULT 0;
-- Organization deletion: soft-deleted at deleted_at (by deleted_by), purged 30 days later unless restored.
-- deleted_with: the account whose deletion took this organization along (restored with that account).
ALTER TABLE orgs ADD COLUMN deleted_at INTEGER;
ALTER TABLE orgs ADD COLUMN deleted_by TEXT;
ALTER TABLE orgs ADD COLUMN deleted_with TEXT;

-- Stripe Connect accounts of purged organizations, for the platform admin to close in Stripe. Only the
-- Stripe id and the tombstone id that replaced the organization in money records are kept.
CREATE TABLE connect_closures (stripe_account TEXT PRIMARY KEY, tombstone TEXT NOT NULL, at INTEGER NOT NULL, closed INTEGER);
