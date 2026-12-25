-- 0027 introduced these flags solely for plan overflow. Keep the columns
-- for older readers, but release every gallery without touching its metadata.
UPDATE galleries SET read_only = 0 WHERE read_only <> 0;
UPDATE device_galleries SET read_only = 0 WHERE read_only <> 0;
