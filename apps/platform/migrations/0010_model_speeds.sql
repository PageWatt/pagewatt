-- Estimated reference speeds of models without a bench measurement (any Hugging Face model, SPEC §5.1).
-- One row per model.sha256: work units and busy seconds summed over accepted tasks. Usable for market
-- prices once tasks >= ESTIMATE_MIN_TASKS (flagged "estimated"); confirmed = 1 when the admin accepts it.
CREATE TABLE IF NOT EXISTS model_speeds (
  model TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  unit TEXT NOT NULL,
  units REAL NOT NULL DEFAULT 0,
  seconds REAL NOT NULL DEFAULT 0,
  tasks INTEGER NOT NULL DEFAULT 0,
  confirmed INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL
);
