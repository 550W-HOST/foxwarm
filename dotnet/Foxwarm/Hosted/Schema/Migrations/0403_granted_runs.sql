-- reader-floor: 1
-- As in file mode, grant keys live under grants/, outside older readers' ID
-- grammar. Leave owner NULL so their ordinary per-owner lists omit them too.
ALTER TABLE toolscript_runs ADD COLUMN grant_runner text COLLATE "C",
    ADD COLUMN grant_requester text COLLATE "C",
    ADD COLUMN grant_deadline double precision;
CREATE INDEX toolscript_runs_runner_latest ON toolscript_runs
    (tenant_id, grant_runner, updated_at DESC NULLS LAST, run_id ASC NULLS FIRST)
    WHERE grant_runner IS NOT NULL;
CREATE INDEX toolscript_runs_requester_latest ON toolscript_runs
    (tenant_id, grant_requester, updated_at DESC NULLS LAST, run_id ASC NULLS FIRST)
    WHERE grant_requester IS NOT NULL;