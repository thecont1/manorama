-- Tier-rollout ranking reconciliation — the two ranking updates from
-- migration 0027, extracted so the required second pass can run on its own
-- after the new Worker is live and the old Writer has stopped. Idempotent
-- by construction: the ranking is a pure function of the rows present.
-- Run with: bunx wrangler d1 execute manorama --remote --file=scripts/tier-ranking-reconciliation.sql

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
