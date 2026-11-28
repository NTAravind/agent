-- Phase 2: link a run to the work task it executes.
--
-- The column is nullable on purpose: existing runs have no task, and a run
-- must never be forced to have one. Never add it NOT NULL and never give it a
-- volatile default — `agent_runs` is the hot table.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   alter table agent_runs drop column if exists work_task_id;

ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS work_task_id uuid
    REFERENCES work_tasks(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_agent_runs_work_task
    ON agent_runs (work_task_id, created_at) WHERE work_task_id IS NOT NULL;

notify pgrst, 'reload schema';
