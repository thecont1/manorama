-- Additive rollout: old code may still read these columns until deployment.
-- Disarm its expiry sweep before retiring the old retention implementation.
ALTER TABLE galleries ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1));
ALTER TABLE device_galleries ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1));
-- Old-worker inserts use updated_at as their arrival-time fallback until the new Worker deploys.
ALTER TABLE device_galleries ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN camera_roll_trial_revoked_at TEXT;

UPDATE galleries SET retention = 'retained', expires_at = NULL;
UPDATE device_galleries SET created_at = updated_at;

-- Chronology spans cloud rows and per-device mirrors. Immutable identities
-- break timestamp ties, with cloud before device at the same instant.
WITH ranked AS (
  SELECT owner_id, kind, row_key,
    ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY COALESCE(julianday(created_at), 0), kind, stable_id, row_key) AS rank
  FROM (
    SELECT owner_id, 'cloud' AS kind, slug AS row_key, COALESCE(id, slug) AS stable_id, created_at FROM galleries
    UNION ALL
    SELECT owner_id, 'device', id, id, COALESCE(NULLIF(created_at, ''), updated_at) FROM device_galleries
  )
)
UPDATE galleries SET read_only = (
  SELECT rank FROM ranked WHERE ranked.owner_id = galleries.owner_id AND kind = 'cloud' AND row_key = galleries.slug
) > CASE WHEN (SELECT tier FROM users WHERE account_id = galleries.owner_id) = 'pro' THEN 99 ELSE 9 END;

WITH ranked AS (
  SELECT owner_id, kind, row_key,
    ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY COALESCE(julianday(created_at), 0), kind, stable_id, row_key) AS rank
  FROM (
    SELECT owner_id, 'cloud' AS kind, slug AS row_key, COALESCE(id, slug) AS stable_id, created_at FROM galleries
    UNION ALL
    SELECT owner_id, 'device', id, id, COALESCE(NULLIF(created_at, ''), updated_at) FROM device_galleries
  )
)
UPDATE device_galleries SET read_only = (
  SELECT rank FROM ranked WHERE ranked.owner_id = device_galleries.owner_id AND kind = 'device' AND row_key = device_galleries.id
) > CASE WHEN (SELECT tier FROM users WHERE account_id = device_galleries.owner_id) = 'pro' THEN 99 ELSE 9 END;
