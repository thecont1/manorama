-- One row per owner per UTC day with any signed-in request, per surface.
-- Written from the same place that updates users.last_seen_at, as
-- INSERT OR IGNORE — the primary key makes repeat touches free. This is
-- the console's whole history layer: weekly actives, retention cohorts and
-- stickiness all fold over these rows. Metadata only: an account id, a day
-- and a surface enum. No URLs, titles or media names, ever.
CREATE TABLE account_activity_days (
  account_id TEXT NOT NULL REFERENCES users(account_id) ON DELETE CASCADE,
  day TEXT NOT NULL,                 -- 'YYYY-MM-DD' UTC
  surface TEXT NOT NULL CHECK (surface IN ('web','ios','android','mac','windows','linux')),
  PRIMARY KEY (account_id, day, surface)
);
CREATE INDEX idx_activity_day ON account_activity_days(day);
