-- Phase 4: one work task per routine occurrence.
--
-- The behavior change lives in `fireRoutine`
-- (apps/api/lib/routines/scheduler.ts): the **task is created first**, then
-- the run is created with `work_task_id` pointing at it. A routine targets a
-- Bot — there is no `routines.group_id` — and every fire creates exactly one
-- `work_task`.
--
-- No column is added: `work_tasks.routine_id`, `work_tasks.conversation_id`
-- and `agent_runs.work_task_id` already exist (0023 and 0024), and the
-- unique `(routine_id, scheduled_for)` index on `agent_runs` (0017) stays the
-- idempotency anchor of an occurrence.
--
-- This migration adds the index the routine history reads by: the tasks of a
-- routine, newest first. It is additive — an index cannot change a result —
-- and it is safe to run on a live table (`create index if not exists`).
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   drop index if exists idx_work_tasks_routine_created;

CREATE INDEX IF NOT EXISTS idx_work_tasks_routine_created
    ON work_tasks (routine_id, created_at DESC) WHERE routine_id IS NOT NULL;

notify pgrst, 'reload schema';
