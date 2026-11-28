-- Phase 3: the delegation roster (ADR §5).
--
-- A supervisor's specialist pool = the roster rows for its owner_agent_id.
-- The roster is a *capability relation* ("this lead may delegate to these
-- Bots"), deliberately NOT `group_members` (a conversation membership) — see
-- ADR §5 for the reasoning.
--
-- Transitional default (Q19): a supervisor with NO roster rows keeps the
-- legacy open pool (every non-supervisor Bot of the user, oldest first).
-- Adding any row switches the supervisor to the restricted pool. The roster
-- UI arrives in Phase 6; until then the rows are written by the server.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   drop table if exists agent_roster;

CREATE TABLE IF NOT EXISTS agent_roster (
    -- The lead that may delegate.
    owner_agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,

    -- The Bot the lead may delegate to. Supervisors are never in a pool
    -- (nesting is blocked), but the check below keeps a self-reference out.
    agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,

    created_at timestamptz NOT NULL DEFAULT now(),

    PRIMARY KEY (owner_agent_id, agent_id),

    CONSTRAINT agent_roster_no_self CHECK (owner_agent_id <> agent_id)
);

-- The reverse lookup ("which leads may delegate to this Bot?") — the pool
-- lookup itself is covered by the primary key.
CREATE INDEX IF NOT EXISTS agent_roster_member ON agent_roster (agent_id);

-- RLS -----------------------------------------------------------------------
-- The pool is read server-side; clients get SELECT for the roster UI
-- (Phase 6). Writes stay with the server (service role), so a client can
-- never widen a lead's delegation pool.
ALTER TABLE agent_roster ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_roster_select_own ON agent_roster;
CREATE POLICY agent_roster_select_own ON agent_roster
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM agents a
            WHERE a.id = agent_roster.owner_agent_id
              AND a.user_id = auth.uid()
        )
    );

-- No insert/update/delete policies: the roster is server-managed for now.
REVOKE INSERT, UPDATE, DELETE ON TABLE agent_roster FROM authenticated, anon;
GRANT SELECT ON TABLE agent_roster TO authenticated, anon;

notify pgrst, 'reload schema';
