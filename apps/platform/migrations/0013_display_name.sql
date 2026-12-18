-- A display name the person chooses ("the operator"), shown in the dashboard's top bar and greeting instead of
-- their email. Optional; NULL shows the email. Set with PUT /v1/me/name.
ALTER TABLE owners ADD COLUMN name TEXT;
