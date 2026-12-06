-- Phase 5A, step 1: the shared workspace — a private storage bucket and the
-- `workspace_files` table that describes what lives in it.
--
-- The workspace is the shared file space of one task (or one group run):
--
--   {user_id}/{root_id}/.temp/<relative>        — what the Bots are writing
--   {user_id}/{root_id}/artifacts/<relative>    — what the user kept
--
-- `root_id` is the root `work_tasks` id when the run belongs to a task, and
-- the top-level run id otherwise. Both are derived from the run context by
-- the server (`apps/api/lib/workspace/paths.ts`) — never from a model's
-- arguments.
--
-- Two rules make this table safe to expose:
--
--   1. **The bucket is private and strictly per-user.** The storage policies
--      mirror `0002:79-89` and `0011:12-22`: the first folder segment of the
--      object name must be the caller's own uid. Nothing is listable and no
--      cross-user path is readable.
--   2. **The rows are server-owned.** A client's SELECT is allowed (the app
--      shows what was kept), but INSERT/UPDATE/DELETE are revoked at the
--      grant level: `status = 'kept'` means the file passed the run-end
--      Review Files approval — a gated sensitive action — and a client-side
--      write would bypass that gate. A client-side delete would erase the
--      review trail.
--
-- The service role bypasses RLS, so the server writes every row and every
-- object; the client never receives storage credentials.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   set storage.allow_delete_query = 'true';   -- storage protects its own tables
--   drop table if exists workspace_files cascade;
--   delete from storage.buckets where id = 'workspace';
--   drop policy if exists workspace_read_own on storage.objects;

-- Private storage bucket for the workspace -----------------------------------
insert into storage.buckets (id, name, public)
values ('workspace', 'workspace', false)
on conflict (id) do nothing;

-- Read-only for the owner. There is deliberately **no** insert, update or
-- delete policy: every object is written and removed by the server, so a
-- client can neither forge a workspace object nor destroy one (a deletion
-- would erase the evidence of what the user kept).
drop policy if exists "workspace_read_own" on storage.objects;
create policy "workspace_read_own" on storage.objects for select
  to authenticated
  using (bucket_id = 'workspace' and auth.uid()::text = (storage.foldername(name))[1]);

-- The files ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS workspace_files (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

    -- The full object path `{user_id}/{root_id}/...`. Unique per user: one
    -- path is one file, and a write replaces the file at that path.
    path text NOT NULL,

    -- The Bot that wrote the file (NULL once the Bot is deleted).
    created_by_agent uuid REFERENCES agents(id) ON DELETE SET NULL,

    -- The task the file belongs to (NULL for a group-run root).
    work_task_id uuid REFERENCES work_tasks(id) ON DELETE SET NULL,

    -- The top-level run of the workspace (the group run, or the root run of
    -- a task). The root of the path is derived from this.
    group_run_id uuid REFERENCES agent_runs(id) ON DELETE SET NULL,

    -- The run that wrote the file.
    run_id uuid REFERENCES agent_runs(id) ON DELETE SET NULL,

    mime text NOT NULL DEFAULT 'text/plain',
    size bigint NOT NULL DEFAULT 0 CHECK (size >= 0),

    -- sha256 of the bytes. The review card shows it and the keep action is
    -- bound to it, so a file that changed under the user is visible.
    content_hash text NOT NULL DEFAULT '',

    -- temp        — written, not yet offered for review
    -- pending_review — offered on the Review Files card, waiting for a decision
    -- kept        — the user kept it (it lives under artifacts/)
    -- discarded   — the user (or the TTL) threw it away
    status text NOT NULL DEFAULT 'temp'
        CHECK (status IN ('temp','pending_review','kept','discarded')),

    -- The model-written description shown on the review card.
    description text,

    -- Inherited from the writer's privacy context. A member of a group run
    -- that is not allowed to see private files may not read a private file.
    private boolean NOT NULL DEFAULT true,

    -- A deliverable is shown first on the review card.
    deliverable boolean NOT NULL DEFAULT false,

    -- The temp TTL: set on `temp` and on `pending_review`, cleared on `kept`.
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT workspace_files_path_unique UNIQUE (user_id, path)
);

CREATE INDEX IF NOT EXISTS idx_workspace_files_root
    ON workspace_files (user_id, group_run_id, work_task_id);
CREATE INDEX IF NOT EXISTS idx_workspace_files_run
    ON workspace_files (run_id) WHERE run_id IS NOT NULL;
-- The purge sweep reads the rows whose TTL passed.
CREATE INDEX IF NOT EXISTS idx_workspace_files_expiry
    ON workspace_files (expires_at)
    WHERE status IN ('temp','pending_review') AND expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_files_status
    ON workspace_files (user_id, status);

-- updated_at is maintained by the shared trigger function (0018 defines it;
-- it is reused here, never redefined).
DROP TRIGGER IF EXISTS workspace_files_set_updated_at ON workspace_files;
CREATE TRIGGER workspace_files_set_updated_at
    BEFORE UPDATE ON workspace_files
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- RLS -----------------------------------------------------------------------
-- The user owns the rows and may read them; only the server writes them.
ALTER TABLE workspace_files ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_files_select_own ON workspace_files;
CREATE POLICY workspace_files_select_own ON workspace_files
    FOR SELECT USING (user_id = auth.uid());

-- No insert/update/delete policies exist on purpose — the grant-level revoke
-- below is what actually stops a client (see the work_tasks migration for
-- the same reasoning).
REVOKE INSERT, UPDATE, DELETE ON TABLE workspace_files FROM authenticated, anon;
GRANT SELECT ON TABLE workspace_files TO authenticated, anon;

notify pgrst, 'reload schema';
