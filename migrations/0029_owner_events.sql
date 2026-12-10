-- Owner-side lifecycle events only. No URLs, titles, or media names —
-- `provider` and `detail` are enums, `at` is a timestamp. These power the
-- action queues (stalled, never-shared, source trouble, new paid) and the
-- funnel's shared/returned steps; they never describe what was shared.
CREATE TABLE owner_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(account_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (
    'gallery_created','gallery_deleted','link_shared',
    'source_scan_failed','tier_changed','cap_reached','device_registered')),
  provider TEXT,                     -- dropbox|gdrive|icloud|gphotos|mega|ente|proton|local
  detail TEXT,                       -- enum only: error class, 'free->pro', 'webhook'
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_owner_events_kind_at ON owner_events(kind, at);
CREATE INDEX idx_owner_events_account ON owner_events(account_id, at);
