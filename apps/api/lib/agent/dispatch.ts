export type RunDispatchKind = "group" | "group-member" | "supervisor" | "agent";

/**
 * Chooses the graph for a durable run.
 *
 * A group parent has a group id but no member agent. A group member turn also
 * has the group id, but is a child of that parent and must always resume the
 * existing single-agent graph—even when the member is configured as a
 * Supervisor agent.
 */
export function selectRunDispatch(input: {
  groupId: string | null;
  parentRunId: string | null;
  agentId: string | null;
  isSupervisor: boolean;
}): RunDispatchKind {
  if (input.groupId && input.parentRunId) return "group-member";
  if (input.groupId && !input.agentId) return "group";
  if (input.isSupervisor) return "supervisor";
  return "agent";
}

/**
 * The approval mode a run executes with (ADR §7, amended Phase 3B).
 *
 * A **delegated child** always runs in `deny` — no exceptions: its sensitive
 * calls become proposals, never parks, whatever event resumed it (a wake and
 * a manual resume used to be able to flip a child back to `gate`). A group
 * member turn is not a delegated child: it keeps the caller's mode so its
 * approvals still park. Everything else keeps the caller's mode — routines
 * pass their own `approval_mode` — defaulting to `gate`.
 */
export function resolveApprovalMode(input: {
  kind: RunDispatchKind;
  isChild: boolean;
  requested?: "gate" | "deny" | null;
}): "gate" | "deny" {
  // A group member is a child run too, but a conversational turn — it keeps
  // the caller's mode so its approvals still park.
  if (input.isChild && input.kind !== "group-member") return "deny";
  return input.requested ?? "gate";
}
