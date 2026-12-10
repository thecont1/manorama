-- Records when owner-event collection began in this deployment. The
-- timestamp is written by the migration itself, so it is the true
-- application time — never the migration's commit time, which is only a
-- lower bound. The ops console floors its never-shared classification at
-- this instant: readable history before it is not evidence that collection
-- existed.
CREATE TABLE ops_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO ops_meta (key, value)
VALUES ('events_collection_start', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
