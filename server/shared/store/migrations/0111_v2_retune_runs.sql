-- #1750: one row per run of G11's retune driver, in the research store beside v2_trials. Every grid
-- point's result is research output here; only counted_trial is a counted trial (G11 ruling 5)
CREATE TABLE IF NOT EXISTS v2_retune_runs (
  band            INTEGER PRIMARY KEY CHECK (band > 0),
  as_of           TEXT NOT NULL,
  settled_trades  INTEGER NOT NULL,
  grid            TEXT NOT NULL CHECK (json_valid(grid)),
  selected        TEXT NOT NULL,
  counted_trial   INTEGER NOT NULL REFERENCES v2_trials (trial),
  recorded_at     TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS v2_retune_runs_no_update
BEFORE UPDATE ON v2_retune_runs
BEGIN
  SELECT RAISE(ABORT, 'v2_retune_runs is append-only');
END;

CREATE TRIGGER IF NOT EXISTS v2_retune_runs_no_delete
BEFORE DELETE ON v2_retune_runs
BEGIN
  SELECT RAISE(ABORT, 'v2_retune_runs is append-only');
END;

CREATE TRIGGER IF NOT EXISTS v2_retune_runs_no_replace
BEFORE INSERT ON v2_retune_runs
WHEN EXISTS (SELECT 1 FROM v2_retune_runs WHERE band = NEW.band)
BEGIN
  SELECT RAISE(ABORT, 'v2_retune_runs is append-only');
END;
