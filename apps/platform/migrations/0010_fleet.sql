-- Private fleet (SPEC §6.5): an organization's members lend their own devices to its private jobs.
-- The platform stores device PUBLIC keys and the organization's data key WRAPPED for each device; it never
-- holds the plain data key, private inputs or results in clear. Few writes: enrollment, approval, rotation.

-- idle: what fleet devices do when the organization has no private work: idle (nothing, default),
--   sell (open-level market jobs; earnings to the organization) or donate (open-data causes).
-- key_version: the current data key version (0: no key yet). rotate: a device was removed, rotation pending.
-- site: the pseudo site id the fleet uses for market receipts and payouts ("fleet-<hash>").
CREATE TABLE fleet_settings (org TEXT PRIMARY KEY, site TEXT NOT NULL UNIQUE, idle TEXT NOT NULL DEFAULT 'idle',
  key_version INTEGER NOT NULL DEFAULT 0, rotate INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL);

-- A member's enrolled device. id: hash of its public key. contributor: hash of the runner's local key
-- (fleet tokens are bound to it). label: what the member typed ("Work laptop"). revoked: removal time.
CREATE TABLE fleet_devices (id TEXT PRIMARY KEY, org TEXT NOT NULL, owner TEXT NOT NULL, label TEXT NOT NULL,
  public_key TEXT NOT NULL, contributor TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER);
CREATE INDEX fleet_devices_org ON fleet_devices (org);

-- The data key of one version, wrapped for one device (ephemeral ECDH public key + AES-KW output).
CREATE TABLE fleet_keys (org TEXT NOT NULL, version INTEGER NOT NULL, device TEXT NOT NULL, epk TEXT NOT NULL,
  wrapped TEXT NOT NULL, created INTEGER NOT NULL, created_by TEXT NOT NULL, PRIMARY KEY (org, version, device));
