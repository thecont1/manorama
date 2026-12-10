-- How an account found manorama, written once at first account creation.
-- `via` is an enum; `campaign` is an allow-listed slug; `referrer_owner_id`
-- is the owner whose gallery end-card sent them — NULL for every other
-- path. The viewer page itself stays uninstrumented: attribution is only
-- recorded at the moment a visitor chooses to become an owner, which is
-- what keeps the "no view history" promise intact.
CREATE TABLE signup_attribution (
  account_id TEXT PRIMARY KEY REFERENCES users(account_id) ON DELETE CASCADE,
  via TEXT NOT NULL,                 -- 'gallery' | 'landing' | 'utm' | 'app_store' | 'direct'
  campaign TEXT,                     -- utm_campaign or landing variant, allow-listed
  referrer_owner_id TEXT,            -- owner whose gallery CTA was used, NULL otherwise
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The OAuth flow carries attribution the same way it carries `next`: the
-- start route stores it on the auth_flows row, the callback moves it into
-- the signed pending-account token, and the confirm step writes the row.
ALTER TABLE auth_flows ADD COLUMN via TEXT;
ALTER TABLE auth_flows ADD COLUMN ref_owner_slug TEXT;
ALTER TABLE auth_flows ADD COLUMN campaign TEXT;
