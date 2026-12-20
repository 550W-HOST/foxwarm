-- reader-floor: 1
-- Additive: a Task may name a step in its creating Session's plan. Older readers ignore it.
ALTER TABLE tasks ADD COLUMN "planStep" text COLLATE "C";
CREATE INDEX tasks_plan_step ON tasks (tenant_id, "createdBySessionId", "planStep", "createdAt", id)
    WHERE "planStep" IS NOT NULL;
