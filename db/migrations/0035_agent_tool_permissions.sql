-- Phase 1: persistent agent-tool permissions (once is enough).
--
-- Instead of per-call approvals with a 24-hour TTL, this table stores
-- per-agent persistent permissions for native tools (not MCP tools).
--
-- When an agent has a row for a tool, that permission is remembered
-- indefinitely — the user only needs to approve once.
--
-- The approval flow:
--   1. Before checking per-call approvals, check `agent_tool_permissions`
--   2. If an agent has `approval_requires = false`, approval is NOT needed ("once is enough")
--   3. If `approval_requires = true` or no row exists, fall back to the per-call approval system
--
-- This mirrors the MCP pattern in `agent_mcp_tool_permissions` but applies
-- to native tools like `write_note`, `update_task`, etc.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   drop table if exists agent_tool_permissions;

CREATE TABLE IF NOT EXISTS agent_tool_permissions (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references agents(id) on delete cascade,
  tool_name text not null,
  -- When approval_requires = false, the agent has permanent permission
  -- and can use this tool without the per-call approval gate.
  -- When approval_requires = true (default), the agent needs per-call approval.
  approval_requires boolean not null default true,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique (agent_id, tool_name)
);

CREATE INDEX IF NOT exists idx_agent_tool_permissions_agent
  on agent_tool_permissions (agent_id);

CREATE INDEX IF NOT exists idx_agent_tool_permissions_tool
  on agent_tool_permissions (tool_name);

-- RLS -----------------------------------------------------------------------
-- Only the agent's owner may read/write its permissions.
ALTER TABLE agent_tool_permissions enable row level security;

drop policy if exists agent_tool_permissions_select_own on agent_tool_permissions;
create policy agent_tool_permissions_select_own on agent_tool_permissions
  for select using (exists (
    select 1 from agents a
    where a.id = agent_tool_permissions.agent_id
      and a.user_id = auth.uid()
  ));

drop policy if exists agent_tool_permissions_insert_own on agent_tool_permissions;
create policy agent_tool_permissions_insert_own on agent_tool_permissions
  for insert with check (exists (
    select 1 from agents a
    where a.id = agent_tool_permissions.agent_id
      and a.user_id = auth.uid()
  ));

drop policy if exists agent_tool_permissions_update_own on agent_tool_permissions;
create policy agent_tool_permissions_update_own on agent_tool_permissions
  for update using (exists (
    select 1 from agents a
    where a.id = agent_tool_permissions.agent_id
      and a.user_id = auth.uid()
  ));

drop policy if exists agent_tool_permissions_delete_own on agent_tool_permissions;
create policy agent_tool_permissions_delete_own on agent_tool_permissions
  for delete using (exists (
    select 1 from agents a
    where a.id = agent_tool_permissions.agent_id
      and a.user_id = auth.uid()
  ));

-- Updated-at trigger
drop trigger if exists agent_tool_permissions_set_updated_at on agent_tool_permissions;
create trigger agent_tool_permissions_set_updated_at
  before update on agent_tool_permissions
  for each row execute function update_updated_at_column();

notify pgrst, 'reload schema';