-- reader-floor: 1
-- Older writers leave a v2 checkpoint. The owner rebuilds outdated derived rows in batches.
ALTER TABLE archive_effects_metadata ADD COLUMN projection_version integer NOT NULL DEFAULT 2;
