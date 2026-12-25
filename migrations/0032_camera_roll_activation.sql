-- An account birthday is not Camera Roll use. No historical scan event was
-- recorded, so offer a first activation to Free accounts without a revocation.
-- Never infer a scan from a gallery, a device registration or a page visit.
ALTER TABLE users ADD COLUMN camera_roll_trial_started_at TEXT;
