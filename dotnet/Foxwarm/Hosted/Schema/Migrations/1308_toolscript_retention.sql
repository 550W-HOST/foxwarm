-- reader-floor: 1
-- Older writers don't set finished_at. The tenant sweep fills it from the opaque record.
ALTER TABLE toolscript_runs ADD COLUMN finished_at double precision;
CREATE INDEX toolscript_runs_finished ON toolscript_runs (tenant_id, finished_at, run_id)
    WHERE status IN ('completed','failed','cancelled') OR (status='waiting' AND grant_deadline IS NOT NULL);
DO $$ BEGIN
    EXECUTE format('GRANT DELETE ON toolscript_runs TO %I', current_setting('foxwarm.app_role'));
END $$;
