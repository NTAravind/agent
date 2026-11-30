import { runAgent, type RunAgentInput } from "@/lib/agent/graph";
import { runSupervisor } from "@/lib/agent/supervisor";
import { runGroup } from "@/lib/agent/group";
import { selectRunDispatch, resolveApprovalMode } from "@/lib/agent/dispatch";
import { listPendingByRunTree } from "@/lib/approvals";
import { updateRun } from "@/lib/agent/runs";
import { supabaseAdmin } from "@/lib/supabase/server";
import { syncRunTask } from "@/lib/work-tasks/run-sync";

/**
 * Reconciles the run's work task on a resume entry (data-model §6.3).
 *
 * Whatever happened while the run was parked, the task converges *before*
 * the run continues: the reconciler derives the status from durable state,
 * so a retry or a crash recovery recomputes the same value. Best-effort — a
 * task-sync failure must never block the resume itself.
 */
export async function reconcileTaskOnResume(
  runId: string,
  sync: (input: { runId: string; phase: "resume" }) => Promise<unknown> = syncRunTask,
): Promise<void> {
  try {
    await sync({ runId, phase: "resume" });
  } catch (error) {
    console.warn("[agent/execute] work-task sync failed on resume:", error);
  }
}

/**
 * Entry point for every durable agent run — picks the graph for the run's
 * agent. Supervisor agents fan out to specialist children (delegate → fan_out
 * → verify → merge); everything else runs the single-agent research graph.
 * Lives outside graph.ts so the single graph never imports the supervisor.
 */
export async function executeRun(
  input: RunAgentInput,
): Promise<{ status: string; result?: string }> {
  const { data: run } = await supabaseAdmin()
    .from("agent_runs")
    .select("agent_id, group_id, parent_run_id")
    .eq("id", input.runId)
    .eq("user_id", input.userId)
    .maybeSingle();

  const runRow = run as {
    agent_id?: string | null;
    group_id?: string | null;
    parent_run_id?: string | null;
  } | null;
  const groupId = runRow?.group_id ?? null;
  const agentId = runRow?.agent_id ?? null;
  const parentRunId = runRow?.parent_run_id ?? null;

  let isSupervisor = false;
  if (agentId) {
    const { data: agent } = await supabaseAdmin()
      .from("agents")
      .select("is_supervisor")
      .eq("id", agentId)
      .eq("user_id", input.userId)
      .maybeSingle();
    isSupervisor = Boolean(
      agent && (agent as { is_supervisor?: boolean }).is_supervisor,
    );
  }

  const kind = selectRunDispatch({
    groupId,
    parentRunId,
    agentId,
    isSupervisor,
  });
  // A delegated child always runs in `deny` (ADR §7, Phase 3B) — including
  // on a resume, which used to fall back to `gate` and could park it.
  const approvalMode = resolveApprovalMode({
    kind,
    isChild: Boolean(parentRunId),
    requested: input.approvalMode,
  });
  if (kind === "group" && groupId) {
    return runGroup({ ...input, groupId });
  }
  if (kind === "group-member") {
    // A member turn is always the existing single-agent graph, even when the
    // member itself is a Supervisor agent. Approval-gated group turns must not
    // silently switch to Supervisor's auto-deny child policy.
    return runAgent({ ...input, approvalMode });
  }
  if (kind === "supervisor") {
    return runSupervisor({ ...input, approvalMode });
  }
  return runAgent({ ...input, approvalMode });
}

/**
 * Resume entry for the `run/resumed` event (POST /api/runs/:id/resume and
 * agent wake). Idempotent: a duplicate event, or a run that finished or was
 * cancelled while the event was in flight, reports the status that won instead
 * of re-invoking the graph. The graph itself flips paused → running
 * (`beginResume`) and continues from its checkpoint.
 */
export async function resumeExecution(input: {
  runId: string;
  userId: string;
}): Promise<{ status: string; result?: string }> {
  const { data: run } = await supabaseAdmin()
    .from("agent_runs")
    .select("status, goal, model, routine_id")
    .eq("id", input.runId)
    .eq("user_id", input.userId)
    .maybeSingle();
  if (!run) return { status: "cancelled" };

  // A resume reconciles the run's task on entry — before the resume decides
  // what to do with the parked run (and before it can return early).
  await reconcileTaskOnResume(input.runId);

  const row = run as {
    status: string;
    goal: string;
    model: string | null;
    routine_id?: string | null;
  };
  if (row.status !== "paused") return { status: row.status };

  // A run paused while parked on an approval must NOT be graph-resumed:
  // `invoke(null)` would resume the interrupt with an undefined value and the
  // tool gate would read the still-pending row as denied. Restore the parked
  // status instead — the approval decision itself resumes the graph later.
  const pending = await listPendingByRunTree(input.runId, input.userId);
  const undecided = pending.filter(
    (approval) =>
      !approval.expires_at ||
      new Date(approval.expires_at).getTime() > Date.now(),
  );
  if (undecided.length > 0) {
    await updateRun(input.runId, { status: "awaiting_approval" });
    return { status: "awaiting_approval" };
  }

  // A routine-fired run keeps its approval policy across a resume: the
  // routine's `approval_mode` decides whether a sensitive call parks the run.
  let approvalMode: RunAgentInput["approvalMode"];
  if (row.routine_id) {
    const { data: routine } = await supabaseAdmin()
      .from("routines")
      .select("approval_mode")
      .eq("id", row.routine_id)
      .eq("user_id", input.userId)
      .maybeSingle();
    const mode = (routine as { approval_mode?: string } | null)?.approval_mode;
    approvalMode = mode === "deny" ? "deny" : "gate";
  }

  return await executeRun({
    runId: input.runId,
    userId: input.userId,
    goal: row.goal,
    preferredModel: row.model ?? undefined,
    resume: true,
    approvalMode,
  });
}
