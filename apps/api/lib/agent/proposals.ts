import { ProposedActionsSchema, type ProposedAction } from "@agent/shared";

import { approvalInputDigest } from "@/lib/approval-digest";
import { MAX_CORPUS_TARGETS, MAX_TARGETS_PER_RUN } from "@/lib/agent/targets";
import { ceilingAllows } from "@/lib/policy/tools";
import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * Proposals: what a delegated child asks the lead to do (Phase 3B, D-B,
 * ADR §7 amended — a child always runs in `deny`).
 *
 * A child never executes a sensitive external action and never parks on a
 * human. Its gate records the call as a **proposal** — the exact tool and
 * args it would run — and the child keeps working. The lead collects the
 * proposals of the round, raises **one** digest-bound batch approval, and
 * executes what the human approves. Approval for one call never authorizes
 * another: every proposal carries the same canonical `args_digest` Phase 2
 * approvals bind to (`lib/approval-digest.ts`).
 *
 * The rules this module owns (all pure unless stated):
 *
 * - **acceptance** — a proposal is accepted only when the tool is inside the
 *   stored ceiling (the brief's grant, which already intersects the parent's)
 *   and the args validate against the tool's schema; otherwise it is rejected
 *   and the caller records a `run_events` entry;
 * - **dedupe** — one `(tool, args_digest)` is one proposal, no matter how
 *   many children (or how many rounds) ask for it;
 * - **cap** — one root task accumulates at most `MAX_PROPOSALS_PER_ROOT`
 *   distinct proposals (the child cap T = 25), so a batch can never grow
 *   without bound;
 * - **storage** — `storeProposedActions` (the only side-effecting function)
 *   writes `work_task.result.proposed_actions` on success, replacing whatever
 *   the task held: a revised or failed attempt's proposals are never stored,
 *   so only a child's final successful attempt counts.
 */

/** The cap on distinct proposals one root task may accumulate (T = 25). */
export const MAX_PROPOSALS_PER_ROOT = 25;

/**
 * A schema that can validate a tool's args.
 *
 * Built-in and group tools carry a zod schema. MCP tools arrive as a JSON
 * schema with no server-side validator (the AI SDK passes those through
 * unvalidated too), so `schemaFor` returns null for them and their args are
 * accepted as-is — noted as a gap in the phase report.
 */
export type ProposalArgSchema = {
  safeParse(value: unknown): {
    success: boolean;
    error?: { issues?: Array<{ message?: string }> };
  };
};

/** Why a call could not become a proposal. */
export type ProposalRejectionReason = "outside_ceiling" | "invalid_args";

export type ProposalBuildResult =
  | { ok: true; proposal: ProposedAction }
  | { ok: false; reason: ProposalRejectionReason; detail: string };

/**
 * Builds the proposal for one sensitive call, or says why it cannot be one.
 *
 * The ceiling check is deliberately repeated here even though the gate
 * partitions by ceiling first: the proposal is the artifact that later gets
 * executed by the lead, so it must carry its own proof of acceptance.
 */
export function buildProposal(input: {
  tool: string;
  args: Record<string, unknown>;
  /** The tool's args schema when the server has one. */
  schema?: ProposalArgSchema | null;
  /** Server-written rationale — the model never supplies it. */
  rationale: string;
  childTaskId?: string | null;
  childRunId: string;
  /** The stored delegation ceiling (the brief's grant). */
  ceiling?: readonly string[] | null;
}): ProposalBuildResult {
  if (!ceilingAllows(input.ceiling, input.tool)) {
    return {
      ok: false,
      reason: "outside_ceiling",
      detail: `${input.tool} is outside the stored delegation ceiling`,
    };
  }
  if (input.schema) {
    const parsed = input.schema.safeParse(input.args);
    if (!parsed.success) {
      const detail =
        parsed.error?.issues?.map((issue) => issue.message).join("; ") ??
        "arguments do not match the tool schema";
      return { ok: false, reason: "invalid_args", detail: detail.slice(0, 300) };
    }
  }
  return {
    ok: true,
    proposal: {
      tool: input.tool,
      args: input.args,
      // The canonical Phase 2 digest: the approval the lead raises binds to
      // exactly this, so approving one call can never authorize another.
      args_digest: approvalInputDigest(input.args),
      rationale: input.rationale,
      child_task_id: input.childTaskId ?? null,
      child_run_id: input.childRunId,
    },
  };
}

/**
 * The identity of a proposal: the same action, not merely the same args.
 *
 * Digests are per-args (two tools with empty args share one), so dedupe and
 * the approval binding both key on `(tool, args_digest)` — the same pair the
 * Phase 2 partial unique index uses.
 */
export function proposalKey(proposal: {
  tool: string;
  args_digest: string;
}): string {
  return `${proposal.tool}|${proposal.args_digest}`;
}

/**
 * Accepts proposals in order: a `(tool, args_digest)` already taken is a
 * duplicate, and at most `budget` proposals are accepted (the cap).
 */
export function acceptProposals(
  incoming: readonly ProposedAction[],
  options: {
    /** Proposals already committed (other tasks of the same root). */
    taken?: readonly ProposedAction[];
    /** How many more proposals may be accepted (default: the root cap). */
    budget?: number;
  } = {},
): {
  accepted: ProposedAction[];
  duplicates: number;
  overCap: number;
} {
  const taken = new Set((options.taken ?? []).map(proposalKey));
  const budget = options.budget ?? MAX_PROPOSALS_PER_ROOT;
  const accepted: ProposedAction[] = [];
  let duplicates = 0;
  let overCap = 0;
  for (const proposal of incoming) {
    const key = proposalKey(proposal);
    if (taken.has(key)) {
      duplicates += 1;
      continue;
    }
    if (accepted.length >= Math.max(budget, 0)) {
      overCap += 1;
      continue;
    }
    taken.add(key);
    accepted.push(proposal);
  }
  return { accepted, duplicates, overCap };
}

/**
 * The checkpoint-state reducer for `proposedActions`.
 *
 * First digest wins and the state never exceeds the root cap. Re-running the
 * gate over the same pending calls (an Inngest retry, a resume) therefore
 * cannot duplicate a proposal.
 */
export function mergeProposalState(
  prev: readonly ProposedAction[] | undefined,
  next: readonly ProposedAction[] | undefined,
): ProposedAction[] {
  const { accepted } = acceptProposals([...(prev ?? []), ...(next ?? [])]);
  return accepted;
}

/**
 * Turns one round of a denied-mode run into proposals, keeping the calls
 * that need no approval on their way to execution.
 *
 * Injected: the sensitivity check, the schema lookup and the rationale — the
 * rules (acceptance, dedupe, the messages the model sees) are fixed here.
 * The caller appends the returned events and log lines; nothing parks.
 */
export async function processDeniedCalls<
  T extends { name: string; args: Record<string, unknown> },
>(input: {
  calls: readonly T[];
  /** The gate's sensitivity check (built-in + conditional + MCP). */
  needsApproval: (call: T) => Promise<boolean>;
  /** The tool's args schema when the server has one. */
  schemaFor: (tool: string) => ProposalArgSchema | null;
  /** Server-written rationale for this call. */
  rationaleFor: (call: T) => string;
  childTaskId: string | null;
  childRunId: string;
  /** The stored delegation ceiling. */
  ceiling?: readonly string[] | null;
}): Promise<{
  /** The calls that need no approval — they execute as usual. */
  approved: T[];
  /** The calls recorded as proposals. */
  proposals: ProposedAction[];
  /** The calls that could not be proposed. */
  rejected: Array<{ tool: string; reason: ProposalRejectionReason; detail: string }>;
  /** What the model is told (it never retries a recorded proposal). */
  logLines: string[];
  /** What the caller appends to `run_events`. */
  events: Array<{ type: "message" | "error"; payload: Record<string, unknown> }>;
}> {
  const approved: T[] = [];
  const proposals: ProposedAction[] = [];
  const rejected: Array<{
    tool: string;
    reason: ProposalRejectionReason;
    detail: string;
  }> = [];
  const logLines: string[] = [];
  const events: Array<{ type: "message" | "error"; payload: Record<string, unknown> }> = [];

  for (const call of input.calls) {
    if (!(await input.needsApproval(call))) {
      approved.push(call);
      continue;
    }

    const outcome = buildProposal({
      tool: call.name,
      args: call.args,
      schema: input.schemaFor(call.name),
      rationale: input.rationaleFor(call),
      childTaskId: input.childTaskId,
      childRunId: input.childRunId,
      ceiling: input.ceiling,
    });

    if (!outcome.ok) {
      rejected.push({ tool: call.name, reason: outcome.reason, detail: outcome.detail });
      logLines.push(
        `→ ${call.name} could not be recorded as a proposal (${outcome.reason}): do not retry it; achieve the task another way.`,
      );
      events.push({
        type: "error",
        payload: {
          tool: call.name,
          message: `proposal rejected — ${outcome.reason}`,
          detail: outcome.detail,
        },
      });
      continue;
    }

    proposals.push(outcome.proposal);
    logLines.push(
      `→ ${call.name} requires approval: recorded as a proposal, not executed. Your lead will decide whether to run it — do not retry it; achieve the task another way.`,
    );
    events.push({
      type: "message",
      payload: {
        tool: call.name,
        message: "recorded as a proposal, not executed",
        args_digest: outcome.proposal.args_digest,
      },
    });
  }

  return { approved, proposals, rejected, logLines, events };
}

/**
 * The durable side of proposal storage — injected in tests, Supabase by
 * default. A run with no task has nowhere to store proposals and is skipped.
 */
export type ProposalStore = {
  findRunTask(runId: string): Promise<{ taskId: string } | null>;
  loadTask(
    taskId: string,
  ): Promise<{ result: unknown; rootTaskId: string | null } | null>;
  /** The proposals already stored on the task's root scope, minus this task. */
  loadScopeProposals(
    scopeTaskId: string,
    excludeTaskId: string,
  ): Promise<ProposedAction[]>;
  /**
   * The targets the scope's children **observed** in raw tool output
   * (Phase 3C, A1) — the provenance corpus.
   */
  loadScopeTargets(
    scopeTaskId: string,
    excludeTaskId: string,
  ): Promise<string[]>;
  saveResult(taskId: string, result: unknown): Promise<void>;
};

function proposalsOfResult(result: unknown): ProposedAction[] {
  const actions = (result as { proposed_actions?: unknown } | null)?.proposed_actions;
  if (!Array.isArray(actions)) return [];
  const parsed = ProposedActionsSchema.safeParse(actions);
  return parsed.success ? parsed.data : [];
}

/**
 * The observed targets of one work task result (Phase 3C, A1). Only the
 * normalized candidates are kept — never a page body — and the list is
 * capped, so a task's result stays small.
 */
export function targetsOfResult(result: unknown): string[] {
  const targets = (result as { observed_targets?: unknown } | null)?.observed_targets;
  if (!Array.isArray(targets)) return [];
  return targets
    .filter((entry): entry is string => typeof entry === "string")
    .slice(0, MAX_TARGETS_PER_RUN);
}

/** The Supabase-backed store (service role; the status writer is untouched). */
export const supabaseProposalStore: ProposalStore = {
  findRunTask: async (runId) => {
    const { data } = await supabaseAdmin()
      .from("agent_runs")
      .select("work_task_id")
      .eq("id", runId)
      .maybeSingle();
    const taskId = (data as { work_task_id?: string | null } | null)?.work_task_id;
    return taskId ? { taskId } : null;
  },
  loadTask: async (taskId) => {
    const { data } = await supabaseAdmin()
      .from("work_tasks")
      .select("result, root_task_id")
      .eq("id", taskId)
      .maybeSingle();
    if (!data) return null;
    const row = data as { result: unknown; root_task_id: string | null };
    return { result: row.result, rootTaskId: row.root_task_id };
  },
  loadScopeProposals: async (scopeTaskId, excludeTaskId) => {
    const { data, error } = await supabaseAdmin()
      .from("work_tasks")
      .select("result")
      .eq("root_task_id", scopeTaskId)
      .neq("id", excludeTaskId)
      // Delegation order, so "proposal order" is the order the round raised
      // them in — the card and the execution read them the same way.
      .order("created_at", { ascending: true });
    if (error) throw new Error(`Could not read the root's proposals: ${error.message}`);
    const proposals: ProposedAction[] = [];
    for (const row of (data ?? []) as Array<{ result: unknown }>) {
      proposals.push(...proposalsOfResult(row.result));
    }
    return proposals;
  },
  loadScopeTargets: async (scopeTaskId, excludeTaskId) => {
    const { data, error } = await supabaseAdmin()
      .from("work_tasks")
      .select("result")
      .eq("root_task_id", scopeTaskId)
      .neq("id", excludeTaskId)
      .order("created_at", { ascending: true });
    if (error) throw new Error(`Could not read the root's observed targets: ${error.message}`);
    const targets: string[] = [];
    for (const row of (data ?? []) as Array<{ result: unknown }>) {
      for (const target of targetsOfResult(row.result)) {
        if (!targets.includes(target)) targets.push(target);
      }
      if (targets.length >= MAX_CORPUS_TARGETS) break;
    }
    return targets.slice(0, MAX_CORPUS_TARGETS);
  },
  saveResult: async (taskId, result) => {
    const { error } = await supabaseAdmin()
      .from("work_tasks")
      .update({ result })
      .eq("id", taskId);
    if (error) throw new Error(`Could not store the proposals: ${error.message}`);
  },
};

/**
 * Stores a finished attempt's proposals on its work task — the only write
 * point, reached only from a run's success path.
 *
 * Replace, not merge: whatever the task held came from an earlier attempt of
 * the same child, and only the final successful attempt counts. The root's
 * already-stored proposals dedupe and cap this write, so one root task never
 * accumulates more than `MAX_PROPOSALS_PER_ROOT` distinct proposals.
 *
 * The **observed targets** (Phase 3C, A1) are stored next to the proposals:
 * they are the candidates the attempt extracted from raw tool output, and
 * the provenance corpus the lead's batch checks a proposal's target against.
 * Only the candidates are stored — never a page body — and the list is
 * capped. A child that observed something without proposing anything still
 * stores its targets: the evidence belongs to the round, not to the
 * proposals.
 */
export async function storeProposedActions(input: {
  runId: string;
  proposals: readonly ProposedAction[];
  /** The targets this attempt observed in raw tool output. */
  observedTargets?: readonly string[];
  store?: ProposalStore;
}): Promise<{
  stored: ProposedAction[];
  skipped: boolean;
  duplicates: number;
  overCap: number;
}> {
  const store = input.store ?? supabaseProposalStore;
  const empty = { stored: [] as ProposedAction[], skipped: true, duplicates: 0, overCap: 0 };

  const observedTargets = (input.observedTargets ?? []).slice(0, MAX_TARGETS_PER_RUN);
  if (input.proposals.length === 0 && observedTargets.length === 0) return empty;

  const link = await store.findRunTask(input.runId);
  if (!link) return empty;
  const task = await store.loadTask(link.taskId);
  if (!task) return empty;

  // The cap's scope: the root of the tree (a root task scopes to itself).
  const scope = task.rootTaskId ?? link.taskId;
  const siblings = await store.loadScopeProposals(scope, link.taskId);
  const { accepted, duplicates, overCap } = acceptProposals(input.proposals, {
    taken: siblings,
    budget: Math.max(MAX_PROPOSALS_PER_ROOT - siblings.length, 0),
  });

  const current =
    task.result && typeof task.result === "object" && !Array.isArray(task.result)
      ? (task.result as Record<string, unknown>)
      : {};
  await store.saveResult(link.taskId, {
    ...current,
    proposed_actions: accepted,
    ...(observedTargets.length > 0 ? { observed_targets: observedTargets } : {}),
  });

  return { stored: accepted, skipped: false, duplicates, overCap };
}
