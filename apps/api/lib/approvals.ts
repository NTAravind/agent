import type { Approval, ApprovalStatus, ProposalFlag } from "@agent/shared";

import { approvalInputDigest } from "@/lib/approval-digest";
import type { ApprovalGateStore } from "@/lib/approval-gate";
import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * Approvals for sensitive tools (ARCHITECTURE.md section 4): nothing sensitive
 * runs without an explicit decision. Created by the agent's tool-gate node,
 * decided by the user from the approval card, resumed via `approval/decided`.
 *
 * Approvals expire (default 24h): an expired approval is treated as a denial,
 * so a forgotten card can never act silently.
 *
 * An approval is bound to the exact call it approves. `args_digest` is the
 * canonical SHA-256 of the tool arguments (the same digest the ordinary-chat
 * grants use), so approving `write_note(path=a)` never authorizes
 * `write_note(path=b)`. `consumed_at` marks the single execution one approval
 * authorizes; it is written after a successful execution, never by the gate.
 */

/** The approval row as the API reads it. */
export type ApprovalRow = {
  id: string;
  user_id: string;
  run_id: string;
  tool_name: string | null;
  args: unknown;
  /** Canonical digest of `args`; NULL for rows created before the binding. */
  args_digest: string | null;
  reason: string | null;
  status: ApprovalStatus;
  /** Set after the approved call executed — one decision, one execution. */
  consumed_at: string | null;
  decided_at: string | null;
  created_at: string;
  expires_at: string | null;
  /** Verification flagged this item (Phase 3B) — never decidable inline. */
  flagged: boolean;
  /** The typed flags (Phase 3C, A2) — why the row is flagged. */
  flags?: ProposalFlag[];
};

/** The Supabase client the approval reads/writes use (injectable in tests). */
export type ApprovalClient = ReturnType<typeof supabaseAdmin>;

/** The columns every approval read returns. */
export const APPROVAL_COLUMNS =
  "id, user_id, run_id, tool_name, args, args_digest, reason, status, consumed_at, decided_at, batch_id, created_at, expires_at, flagged, flags";


/** Tools that ALWAYS require approval before execution. */
export const SENSITIVE_TOOLS = new Set([
  "write_note",
  "delete_task",
  "delete_event",
  "delete_routine",
  // The Review Files decision (Phase 5A, step 4): keeping a file is the
  // user's decision. The row the review batch raised is the approval — the
  // gate resolves it by the exact arguments and the keep runs once.
  "workspace_keep_file",
  // Dashboard tool (Phase 13.2): removing a widget is a destructive action
  // that requires explicit user approval.
  "remove_dashboard_widget",
]);

/** Tools that require approval ONLY when targeting user-created items. */
export const CONDITIONAL_APPROVAL_TOOLS = new Set(["update_task", "update_event"]);

/**
 * Pure approval decision (Phase 9).
 *
 * - Sensitive tools always require approval.
 * - Conditional tools (edits) require approval only when the target item
 *   was created by the user; agent-created items can be edited freely.
 * - A target that cannot be verified (no id, or the row is gone) requires
 *   approval — the gate never silently proceeds on an unknown target.
 */
export function needsApproval(
  toolName: string,
  args: Record<string, unknown>,
  createdBy: string | null | undefined,
): boolean {
  if (SENSITIVE_TOOLS.has(toolName)) return true;
  if (!CONDITIONAL_APPROVAL_TOOLS.has(toolName)) return false;

  const id = args.id as string | undefined;
  if (!id) return true; // malformed call — err on the side of caution
  if (!createdBy) return true; // unknown target — err on the side of caution
  return createdBy === "user";
}

/**
 * Checks if a tool call requires approval, including conditional checks
 * based on the target item's `created_by` field.
 *
 * If an agentId is provided and the agent has a global permission (row with
 * approval_requires = false), returns false (no per-call approval needed).
 * Returns true if per-call approval is required.
 */
export async function requiresApproval(
  userId: string,
  toolName: string,
  args: Record<string, unknown>,
  agentId?: string | null,
): Promise<boolean> {
  // Check global agent permission first (once is enough pattern)
  // - hasPermission === true: approval_requires = false, no approval needed
  // - hasPermission === false/null: fall through to per-call approval logic
  if (agentId) {
    const hasPermission = await checkAgentToolPermission(agentId, toolName);
    if (hasPermission === true) {
      // Agent has permission with approval_requires = false (once is enough)
      return false;
    }
    // hasPermission === false or null - fall through to per-call logic
  }

  if (SENSITIVE_TOOLS.has(toolName)) return true;
  if (!CONDITIONAL_APPROVAL_TOOLS.has(toolName)) return false;

  const id = args.id as string | undefined;
  if (!id) return true; // malformed, err on side of caution

  const table = toolName === "update_task" ? "tasks" : "calendar_events";
  const { data } = await supabaseAdmin()
    .from(table)
    .select("created_by")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();

  return needsApproval(toolName, args, data?.created_by);
}

/**
 * Represents the permission status for an agent-tool combination.
 */
export type AgentToolPermission = {
  /** True = approval_required = false (no approval needed, "once is enough") */
  approved: boolean;
  /** The permission row if one exists */
  permission: {
    id: string;
    agent_id: string;
    tool_name: string;
    approval_requires: boolean;
    created_at: string;
    updated_at: string;
  } | null;
};

/**
 * Checks if an agent has a global permission for a tool.
 * Returns:
 *   - true: Agent has permission with approval_requires = false (permission granted)
 *   - false: Agent has permission but approval_requires = true (not granted)
 *   - null: No permission row exists (need to check per-call logic)
 */
export async function checkAgentToolPermission(
  agentId: string,
  toolName: string,
): Promise<boolean | null> {
  const { data } = await supabaseAdmin()
    .from("agent_tool_permissions")
    .select("approval_requires")
    .eq("agent_id", agentId)
    .eq("tool_name", toolName)
    .maybeSingle();

  if (!data) return null;
  // approval_requires = false means the agent can use the tool without per-call approval
  return data.approval_requires === false;
}

/**
 * Gets or creates a global permission for an agent-tool pair.
 * Call with approvalRequires = false when you want "once is enough" behavior.
 */
export async function ensureAgentToolPermission(
  userId: string,
  agentId: string,
  toolName: string,
  approvalRequires: boolean,
): Promise<void> {
  // First, check if we need to update an existing row
  const { data: existing, error: findError } = await supabaseAdmin()
    .from("agent_tool_permissions")
    .select("id, approval_requires")
    .eq("agent_id", agentId)
    .eq("tool_name", toolName)
    .maybeSingle();

  if (findError) {
    console.warn("[approvals] could not check agent tool permission:", findError.message);
  }

  if (existing) {
    // Row exists - update if the value changed
    if (existing.approval_requires !== approvalRequires) {
      const { error } = await supabaseAdmin()
        .from("agent_tool_permissions")
        .update({ approval_requires: approvalRequires })
        .eq("agent_id", agentId)
        .eq("tool_name", toolName);
      if (error) {
        console.warn("[approvals] could not update agent tool permission:", error.message);
      }
    }
    return;
  }

  // No row exists - create a new one
  // Ownership is enforced by RLS policy (agent must belong to user)
  const { error } = await supabaseAdmin()
    .from("agent_tool_permissions")
    .insert({
      agent_id: agentId,
      tool_name: toolName,
      approval_requires: approvalRequires,
    });

  if (error) {
    // Handle ownership error gracefully - log but don't throw
    console.warn("[approvals] could not create agent tool permission:", error.message);
  }
}

/**
 * Gets all tools that an agent has granted permanent permission for.
 * Returns the set of tool names where approval_requires = false.
 */
export async function listAgentToolPermissions(
  userId: string,
  agentId: string,
): Promise<{ tool_name: string; approval_requires: boolean }[]> {
  // Verify ownership through the agents table
  const { data: agent, error: agentError } = await supabaseAdmin()
    .from("agents")
    .select("user_id")
    .eq("id", agentId)
    .maybeSingle();

  if (agentError || !agent || agent.user_id !== userId) {
    return [];
  }

  const { data } = await supabaseAdmin()
    .from("agent_tool_permissions")
    .select("tool_name, approval_requires")
    .eq("agent_id", agentId);

  return (data ?? []) as { tool_name: string; approval_requires: boolean }[];
}

/**
 * Deletes a global agent-tool permission.
 * After deletion, the tool will again require per-call approval.
 */
export async function removeAgentToolPermission(
  userId: string,
  agentId: string,
  toolName: string,
): Promise<boolean> {
  const { error } = await supabaseAdmin()
    .from("agent_tool_permissions")
    .delete()
    .eq("agent_id", agentId)
    .eq("tool_name", toolName);

  if (error) {
    console.warn("[approvals] could not delete agent tool permission:", error.message);
    return false;
  }
  return true;
}

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Creates a pending approval bound to the exact arguments of the call.
 *
 * The digest is computed server-side from the arguments — the model never
 * supplies it. At most one open approval may exist per exact call
 * (`0026`: partial unique on `(run_id, tool_name, args_digest) where status =
 * 'pending'`); a concurrent creator that loses the race gets the existing row
 * back instead of a duplicate.
 */
export async function createApproval(input: {
  userId: string;
  runId: string;
  toolName: string;
  args: unknown;
  reason?: string;
  /**
   * The decision batch this approval joins (Phase 3B). The lead raises one
   * batch per round of a delegated task; every item shares this id.
   */
  batchId?: string | null;
  ttlMs?: number;
}): Promise<Approval> {
  const expiresAt = new Date(Date.now() + (input.ttlMs ?? APPROVAL_TTL_MS)).toISOString();
  const argsDigest = approvalInputDigest(input.args);

  const { data, error } = await supabaseAdmin()
    .from("approvals")
    .insert({
      user_id: input.userId,
      run_id: input.runId,
      tool_name: input.toolName,
      args: input.args ?? null,
      args_digest: argsDigest,
      reason: input.reason ?? null,
      batch_id: input.batchId ?? null,
      status: "pending",
      expires_at: expiresAt,
    })
    .select(APPROVAL_COLUMNS)
    .single();

  if (error || !data) {
    // One open approval per exact call: a concurrent creator won the race.
    if (error?.code === "23505") {
      const existing = await findApprovalByDigest(
        input.runId,
        input.toolName,
        argsDigest,
        "pending",
      );
      if (existing) return existing as Approval;
    }
    throw new Error(`Could not create the approval: ${error?.message ?? "insert failed"}`);
  }

  return data as Approval;
}

/**
 * The approvals of one decision batch, oldest first (Phase 3B).
 *
 * One delegated round raises one batch: the lead raises one approval per
 * proposal, all sharing `batch_id`, and the mobile inbox shows them as one
 * card. Ordinary approvals (no batch) are not returned here.
 */
export async function listBatchApprovals(
  batchId: string,
  userId: string,
): Promise<Approval[]> {
  const { data } = await supabaseAdmin()
    .from("approvals")
    .select(APPROVAL_COLUMNS)
    .eq("batch_id", batchId)
    .eq("user_id", userId)
    .order("created_at", { ascending: true });

  return (data ?? []) as Approval[];
}

export async function getApproval(
  id: string,
  deps: { client?: ApprovalClient } = {},
): Promise<(Approval & { user_id: string }) | null> {
  const { data } = await (deps.client ?? supabaseAdmin())
    .from("approvals")
    .select(APPROVAL_COLUMNS)
    .eq("id", id)
    .maybeSingle();

  return (data as Approval & { user_id: string }) ?? null;
}


export async function listApprovals(
  userId: string,
  status: ApprovalStatus = "pending",
  limit = 50,
): Promise<Approval[]> {
  const { data } = await supabaseAdmin()
    .from("approvals")
    .select(APPROVAL_COLUMNS)
    .eq("user_id", userId)
    .eq("status", status)
    .order("created_at", { ascending: false })
    .limit(limit);

  return (data ?? []) as Approval[];
}

export async function listPendingByRun(runId: string): Promise<Approval[]> {
  const { data } = await supabaseAdmin()
    .from("approvals")
    .select(APPROVAL_COLUMNS)
    .eq("run_id", runId)
    .eq("status", "pending")
    .order("created_at", { ascending: true });

  return (data ?? []) as Approval[];
}

/**
 * Pending approvals for a run and its direct child turns. A group parent's
 * approval is raised by the member child, so the parent timeline surfaces it
 * too (the child timeline remains the canonical detail view).
 */
export async function listPendingByRunTree(
  runId: string,
  userId: string,
): Promise<Approval[]> {
  const { data: children } = await supabaseAdmin()
    .from("agent_runs")
    .select("id")
    .eq("parent_run_id", runId)
    .eq("user_id", userId);
  const ids = [runId, ...((children ?? []) as Array<{ id: string }>).map((row) => row.id)];
  const { data } = await supabaseAdmin()
    .from("approvals")
    .select(APPROVAL_COLUMNS)
    .in("run_id", ids)
    .eq("status", "pending")
    .order("created_at", { ascending: true });

  return (data ?? []) as Approval[];
}

/**
 * The newest approval bound to exactly these arguments, newest first.
 *
 * The lookup key is `(run_id, tool_name, args_digest)`: an approval for
 * `write_note(path=a)` is never returned for `write_note(path=b)`.
 */
export async function findApprovalByDigest(
  runId: string,
  toolName: string,
  argsDigest: string,
  status?: ApprovalStatus,
): Promise<ApprovalRow | null> {
  let query = supabaseAdmin()
    .from("approvals")
    .select(APPROVAL_COLUMNS)
    .eq("run_id", runId)
    .eq("tool_name", toolName)
    .eq("args_digest", argsDigest);
  if (status) query = query.eq("status", status);

  const { data } = await query.order("created_at", { ascending: false }).limit(1);

  return ((data ?? [])[0] as ApprovalRow) ?? null;
}

/**
 * The newest approval without an argument digest, newest first.
 *
 * These are the rows created before the argument binding existed. They keep
 * the old `(run, tool)` lookup until their 24 h TTL drains them; a decided
 * legacy row may only authorize the call it was created for (the gate checks
 * the stored arguments against the call).
 */
export async function findLegacyApprovalForRunTool(
  runId: string,
  toolName: string,
): Promise<ApprovalRow | null> {
  const { data } = await supabaseAdmin()
    .from("approvals")
    .select(APPROVAL_COLUMNS)
    .eq("run_id", runId)
    .eq("tool_name", toolName)
    .is("args_digest", null)
    .order("created_at", { ascending: false })
    .limit(1);

  return ((data ?? [])[0] as ApprovalRow) ?? null;
}

/**
 * Marks an approved row as consumed — the single execution it authorizes.
 *
 * The write is conditional (`id` + `consumed_at IS NULL` + `status =
 * 'approved'`), so a retry that runs after a crash consumes the row exactly
 * once and never re-consumes it. Returns true when this call did the
 * consuming.
 */
export async function consumeApproval(id: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin()
    .from("approvals")
    .update({ consumed_at: new Date().toISOString() })
    .eq("id", id)
    .is("consumed_at", null)
    .eq("status", "approved")
    .select("id")
    .maybeSingle();

  if (error) {
    console.warn("[approvals] could not consume the approval:", error.message);
    return false;
  }
  return Boolean(data);
}


/**
 * The gate's view of the approval storage.
 *
 * The rules live in `lib/approval-gate` (pure, testable); this is the
 * Supabase-backed implementation the graph uses.
 */
export const supabaseApprovalGateStore: ApprovalGateStore = {
  findByDigest: ({ runId, toolName, argsDigest }) =>
    findApprovalByDigest(runId, toolName, argsDigest),
  findLegacy: ({ runId, toolName }) => findLegacyApprovalForRunTool(runId, toolName),
  create: async (input) =>
    (await createApproval({
      userId: input.userId,
      runId: input.runId,
      toolName: input.toolName,
      args: input.args,
      reason: input.reason,
    })) as ApprovalRow,
  expire: async (id) => {
    const { error } = await supabaseAdmin()
      .from("approvals")
      .update({ status: "expired", decided_at: new Date().toISOString() })
      .eq("id", id)
      .eq("status", "pending");
    if (error) {
      console.warn("[approvals] could not expire the approval:", error.message);
    }
  },
};

/**
 * Records the user's decision. Expired-at-decision-time approvals are stored
 * as expired (denied). Returns the effective status.
 *
 * A **batch item is refused here** (Phase 3B): it belongs to a batch and may
 * only be decided through `POST /api/approvals/batch/:batchId`, so no other
 * path can decide (or resume) part of a batch. The refusal is reported as
 * `blocked: "batch"` with no write.
 */
export async function decideApproval(
  userId: string,
  id: string,
  decision: "approve" | "deny",
  deps: { client?: ApprovalClient } = {},
): Promise<{
  status: ApprovalStatus;
  approval: (Approval & { user_id: string }) | null;
  blocked?: "batch";
}> {
  const approval = await getApproval(id, deps);
  if (!approval || approval.user_id !== userId) {
    return { status: "denied", approval: null };
  }

  if (approval.batch_id) {
    return { status: "denied", approval: null, blocked: "batch" };
  }

  const expired = approval.expires_at ? new Date(approval.expires_at).getTime() < Date.now() : false;
  const status: ApprovalStatus = expired ? "expired" : decision === "approve" ? "approved" : "denied";

  const { error } = await (deps.client ?? supabaseAdmin())
    .from("approvals")
    .update({ status, decided_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", userId)
    .eq("status", "pending");

  if (error) {
    console.warn("[approvals] could not record the decision:", error.message);
  }

  return { status, approval: { ...approval, status } };
}

export async function expireStaleApprovals(): Promise<void> {
  await supabaseAdmin()
    .from("approvals")
    .update({ status: "expired", decided_at: new Date().toISOString() })
    .eq("status", "pending")
    .lt("expires_at", new Date().toISOString());
}
