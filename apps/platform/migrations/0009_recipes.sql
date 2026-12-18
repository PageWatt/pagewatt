-- Saved prompt-job templates ("my recipes"), per organization. A recipe is a PromptDraft (JSON data,
-- never code): instruction, output mode, labels or schema, model.
CREATE TABLE IF NOT EXISTS recipes (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL,
  name TEXT NOT NULL,
  draft TEXT NOT NULL,
  created INTEGER NOT NULL,
  created_by TEXT
);
CREATE INDEX IF NOT EXISTS recipes_org ON recipes (org, created);
