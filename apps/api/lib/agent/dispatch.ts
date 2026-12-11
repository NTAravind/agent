export type RunDispatchKind = "group" | "group-member" | "supervisor" | "agent";

/**
 * Approval mode for run execution (Phase 4, Q3).
 * Controls how sensitive tool calls are handled during execution.
 */
export type ApprovalMode = "gate" | "deny" | "queue";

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
 * The approval mode a **routine-fired** run executes with (Phase 4, Q3).
 *
 * A routine is unattended: there is nobody to ask, and a parked routine
 * blocks every later occurrence of its own schedule. So:
 *
 * - `queue` → **"queue"**: a sensitive call is skipped and recorded as
 *   `not_executed`; the run continues and never parks;
 * - `deny` → **"deny"**: the call becomes a proposal (unchanged);
 * - anything else (including a missing mode) → **"queue"**, because an
 *   unattended run must never park.
 *
 * The fire path and the **resume** path both go through this function, so a
 * resumed routine run behaves exactly like the one that started it.
 */
export function routineApprovalMode(mode: string | null | undefined): "deny" | "queue" {
  return mode === "deny" ? "deny" : "queue";
}

/**
 * The approval mode a run executes with (ADR §7, amended Phase 3B and 4).
 *
 * A **delegated child** always runs in `deny` — no exceptions: its sensitive
 * calls become proposals, never parks, whatever event resumed it (a wake and
 * a manual resume used to be able to flip a child back to `gate`). A group
 * member turn is not a delegated child: it keeps the caller's mode so its
 * approvals still park. Everything else keeps the caller's mode — a routine
 * passes its own `approval_mode` (`queue` for an unattended run, `deny` when
 * the user asked for auto-deny) — defaulting to `gate`.
 */
export function resolveApprovalMode(input: {
  kind: RunDispatchKind;
  isChild: boolean;
  requested?: "gate" | "deny" | "queue" | null;
}): "gate" | "deny" | "queue" {
  // A group member is a child run too, but a conversational turn — it keeps
  // the caller's mode so its approvals still park.
  if (input.isChild && input.kind !== "group-member") return "deny";
  return input.requested ?? "gate";
}
