-- Overnight app sign-in for private fleets (SPEC §6.5). A device enrolled from another app (the overnight
-- app on its own origin) gets a refresh secret from the member's dashboard session; it trades the secret
-- for short-lived fleet tokens. Only the secret's sha256 is stored. NULL for devices enrolled in the dashboard.
ALTER TABLE fleet_devices ADD COLUMN secret TEXT;
