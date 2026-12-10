-- The table that carries the owner-event collection boundary. The boundary
-- value is NOT written here: migration time only proves the table exists,
-- not that instrumentation is active — code deploys after migrations run,
-- and accounts created in that gap must stay outside never-shared
-- eligibility. The first owner-event write records the boundary instead;
-- until then the ops console treats collection as not yet started.
CREATE TABLE ops_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
