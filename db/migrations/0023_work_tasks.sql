-- Phase 2: work_tasks — the durable goal behind one or more runs.
--
-- A `work_task` is the goal (objective, brief, plan, status, result); an
-- `agent_runs` row is one execution attempt of it. The duplication rule holds:
-- this table stores nothing that `agent_runs` / `run_events` already store
-- (no model, no tokens, no event log, no timestamps of execution attempts).
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   drop table if exists work_tasks cascade;
--   (0024 drops `agent_runs.work_task_id` — run that rollback first)

CREATE TABLE IF NOT EXISTS work_tasks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

    -- The Bot this task is assigned to. Deleting a Bot must never erase work
    -- history, so the pointer is dropped, not the task (same rule as
    -- chat_approval_grants.agent_id and agent_groups.lead_agent_id).
    agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,

    -- Denormalized root of the task tree: NULL means "this row is a root".
    -- Children always store the root id, so workspace paths and history
    -- queries never have to walk the tree.
    root_task_id uuid REFERENCES work_tasks(id) ON DELETE SET NULL,

    -- Delegation parent. A revision is a new RUN on the same task, so the
    -- parent link never changes; children survive as orphans with history
    -- intact if a parent is ever removed.
    parent_task_id uuid REFERENCES work_tasks(id) ON DELETE SET NULL,

    -- Stage index within the parent's plan (stage-by-stage fan-out).
    stage smallint NOT NULL DEFAULT 0 CHECK (stage >= 0),

    -- Rare cross-task dependencies. Checked by the lead before it launches a
    -- child — there is no dependency scheduler in the database.
    depends_on uuid[] NOT NULL DEFAULT '{}'::uuid[],

    -- Server-derived idempotency key (see apps/api/lib/work-tasks/store.ts):
    -- sha256(user_id | agent_id | thread_id | client_request_id). Unique per
    -- user so a retried creation returns the existing row instead of a
    -- duplicate task.
    idempotency_key text,

    conversation_id uuid REFERENCES threads(id) ON DELETE SET NULL,
    routine_id uuid REFERENCES routines(id) ON DELETE SET NULL,

    objective text NOT NULL,
    brief jsonb NOT NULL DEFAULT '{}'::jsonb,
    plan jsonb NOT NULL DEFAULT '[]'::jsonb,
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','running','awaiting_approval','awaiting_review',
                          'completed','failed','cancelled','skipped')),
    result jsonb,
    completion_criteria jsonb NOT NULL DEFAULT '{}'::jsonb,
    revision_count int NOT NULL DEFAULT 0 CHECK (revision_count >= 0),
    started_at timestamptz,
    finished_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_work_tasks_user_status_updated
    ON work_tasks (user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_tasks_agent_live
    ON work_tasks (agent_id, status)
    WHERE agent_id IS NOT NULL
      AND status IN ('pending','running','awaiting_approval','awaiting_review');
CREATE INDEX IF NOT EXISTS idx_work_tasks_parent
    ON work_tasks (parent_task_id) WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_tasks_root
    ON work_tasks (root_task_id) WHERE root_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_tasks_stage
    ON work_tasks (parent_task_id, stage) WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_tasks_depends_on
    ON work_tasks USING gin (depends_on);
CREATE INDEX IF NOT EXISTS idx_work_tasks_conversation
    ON work_tasks (conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_tasks_routine
    ON work_tasks (routine_id) WHERE routine_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_tasks_idempotency
    ON work_tasks (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- updated_at is maintained by the shared trigger function (0018 defines it;
-- it is reused here, never redefined).
DROP TRIGGER IF EXISTS work_tasks_set_updated_at ON work_tasks;
CREATE TRIGGER work_tasks_set_updated_at
    BEFORE UPDATE ON work_tasks
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- RLS -----------------------------------------------------------------------
-- These rows are execution state, not user-editable configuration: the user
-- owns them, but only the server writes them. Clients get SELECT only.
ALTER TABLE work_tasks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS work_tasks_select_own ON work_tasks;
CREATE POLICY work_tasks_select_own ON work_tasks
    FOR SELECT USING (user_id = auth.uid());

-- No insert/update/delete policies exist on purpose. The grant-level revoke
-- below is what actually stops a client: with Supabase's default privileges
-- `authenticated` holds DML on every public table, and a policy alone would
-- still let a client write a forged status, result or brief.
REVOKE INSERT, UPDATE, DELETE ON TABLE work_tasks FROM authenticated, anon;
GRANT SELECT ON TABLE work_tasks TO authenticated, anon;

notify pgrst, 'reload schema';
