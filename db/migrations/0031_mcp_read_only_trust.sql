-- Phase 3C, Part C: the trusted read-only signal for MCP tools.
--
-- MCP tools default to approval-required (the spec rule). That default made
-- unattended runs useless: a harmless inbox read in a cron routine was
-- auto-denied, because the routine had nobody to ask.
--
-- The default is narrowed in exactly two cases:
--
--   1. the user set this tool's approval for this agent
--      (`agent_mcp_tool_permissions.approval_required`) — already stored;
--   2. the server is on the VERIFIED catalog (`mcp_servers.is_verified`),
--      the tool carries the server's own `readOnlyHint` annotation, AND the
--      existing risk classifier agrees the tool is low risk.
--
-- This migration adds what case (2) needs: the server's annotations, cached
-- at discovery. They are untrusted claims — a claim, never a decision — but
-- the trusted signal has to point at something the server actually said, and
-- it has to survive the discovery so a later run can re-derive the
-- classifier's verdict without asking the server again.
--
-- The old catalog default (`mcp_tools.approval_required_default`) was
-- derived from the tool's NAME and DESCRIPTION alone. A remote server writes
-- its own prose, so that is not a signal: a tool called "read_messages" may
-- be anything. Every row that cannot show a read-only annotation therefore
-- falls back to "approval required" here, until the next discovery stores
-- the annotation. The rows are re-discovered on the next connect/refresh.
--
-- The column is additive and idempotent; the backfill only touches rows that
-- carry no read-only annotation, so re-running it never re-arms a trusted
-- row.
--
-- The second column is the user's *explicit* decision. Attaching an
-- integration seeds a permission row per tool with the catalog default, so
-- the mere existence of a row cannot mean "the user chose this" — it would
-- freeze every decision the server could otherwise make. `approval_override`
-- says "the user chose": NULL = no choice (the server may decide), TRUE =
-- the user requires approval, FALSE = the user marked the tool no-approval.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   alter table mcp_tools drop column if exists annotations;
--   alter table agent_mcp_tool_permissions drop column if exists approval_override;
--   -- (the defaults stay as they are; re-discovery restores them)

ALTER TABLE mcp_tools
    ADD COLUMN IF NOT EXISTS annotations jsonb;

COMMENT ON COLUMN mcp_tools.annotations IS
  'The server''s MCP tool annotations (readOnlyHint, destructiveHint, …), cached at discovery. Untrusted claims — the server may lie. Only a verified server''s readOnlyHint, together with the risk classifier, may lower the approval default.';

ALTER TABLE agent_mcp_tool_permissions
    ADD COLUMN IF NOT EXISTS approval_override boolean;

COMMENT ON COLUMN agent_mcp_tool_permissions.approval_override IS
  'The user''s explicit decision about this tool: TRUE = approval required, FALSE = no approval, NULL = no choice (the server decides). Rows seeded from the catalog default carry NULL.';

-- A row whose approval differs from the catalog default was changed by the
-- user: keep that decision as an explicit override. A row that merely
-- mirrors the default was seeded by the attach route — it is not a user
-- decision, so it gets no override and the trusted signal may speak for it.
-- (This runs before the defaults below are reset, so it compares against
-- the defaults the rows were seeded with.)
UPDATE agent_mcp_tool_permissions p
SET approval_override = p.approval_required
FROM mcp_tools t
WHERE p.mcp_tool_id = t.id
  AND p.approval_override IS NULL
  AND p.approval_required IS DISTINCT FROM t.approval_required_default;

-- A name or a description is not a signal: every row without a read-only
-- annotation goes back to approval-required.
UPDATE mcp_tools
SET approval_required_default = true
WHERE approval_required_default = false
  AND coalesce(annotations ->> 'readOnlyHint', 'false') <> 'true';

notify pgrst, 'reload schema';
