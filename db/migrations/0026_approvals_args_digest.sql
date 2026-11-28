-- Phase 2: bind a durable approval to the exact call it approves.
--
-- Before this migration an approval was keyed by (run_id, tool_name): one
-- approval for `write_note` unlocked every later write_note in that run,
-- whatever the arguments were. From now on the lookup key is
-- (run_id, tool_name, args_digest) where args_digest is the canonical
-- SHA-256 of the tool arguments — the same digest the ordinary chat path
-- already uses (apps/api/lib/chat/approval-grant.ts).
--
-- `consumed_at` marks the single execution one approval authorizes. It is
-- written after a successful tool_exec, never by the gate.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   drop index if exists idx_approvals_pending_unique;
--   drop index if exists idx_approvals_run_tool_digest;
--   alter table approvals drop column if exists args_digest;
--   alter table approvals drop column if exists consumed_at;

ALTER TABLE approvals
    ADD COLUMN IF NOT EXISTS args_digest text;

ALTER TABLE approvals
    ADD COLUMN IF NOT EXISTS consumed_at timestamptz;

-- The gate's lookup path.
CREATE INDEX IF NOT EXISTS idx_approvals_run_tool_digest
    ON approvals (run_id, tool_name, args_digest);

-- At most one OPEN approval per exact call. Once a row is approved, denied,
-- expired or consumed it leaves the index, so a fresh approval for the same
-- call can be created (a second identical call needs a new decision).
-- Legacy rows have a NULL digest; NULLs are distinct in a unique index, so
-- they never collide with each other or with a digest-bound row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_pending_unique
    ON approvals (run_id, tool_name, args_digest) WHERE status = 'pending';

notify pgrst, 'reload schema';
