-- One aggregate per UTC day, traffic class and operator flag. No identifiers.
CREATE TABLE IF NOT EXISTS service_samples (
  day TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('free','pro','media','shared')),
  operator INTEGER NOT NULL CHECK (operator IN (0,1)),
  samples INTEGER NOT NULL,
  estimated_requests INTEGER NOT NULL,
  PRIMARY KEY(day, bucket, operator)
) WITHOUT ROWID;
