import type {
  TaskBrief,
  WorkspaceManifestEntry,
  WorkTaskStatus,
} from "@agent/shared";

import { stageWaves, type DelegationChild, type DelegationPlan } from "@/lib/agent/delegation";
import { renderManifestSection } from "@/lib/workspace/manifest";
import {
  DELEGATION_CAPS,
  checkDepth,
  type CapViolation,
} from "@/lib/policy/caps";

/**
 * The runtime of a delegation (ADR §2, checklist 3.2/3.5/3.6/3.7).
 *
 * The supervisor graph owns the delegation; this module owns the *rules* of
 * running one, with every side effect injected. That split is what makes the
 * rules provable without a database, a model or a network:
 *
 * - the stages run **one after another**; a stage starts only when every
 *   child of the earlier stages is terminal;
 * - within a stage the children run in **waves of at most four**, in parallel;
 * - a child that fails is **revised** (a new run on the same task) while the
 *   revision budget allows; when it is spent the child fails for good;
 * - a child whose **prerequisite** did not succeed is **skipped** — it is
 *   never run, and the merge states the gap;
 * - a **paused** child pauses the lead (the fan-out is not checkpointed, so
 *   the resume re-runs it and picks every child up by its index);
 * - every cap is a **fail-fast**: the cap is reported as a run event and the
 *   delegation stops — it never hangs.
 *
 * The status of a child task is never written here: `moveTask` goes through
 * the Phase 2 single writer (`lib/work-tasks/status.ts`).
 */

/** One child of the delegation, as the runtime sees it. */
export type RuntimeChild = DelegationChild;

/** How a child ended. */
export type ChildOutcomeStatus =
  | "succeeded"
  | "failed"
  | "skipped"
  | "cancelled"
  | "paused";

/** What one child produced. */
export type ChildOutcome = {
  /** The child's index in the plan (`stage * B + position`). */
  index: number;
  stage: number;
  position: number;
  agentId: string;
  name: string;
  /** The child's work task. */
  taskId: string;
  /** The run of the last attempt (empty for a skipped child). */
  runId: string;
  status: ChildOutcomeStatus;
  /** The child's answer (empty when it produced none). */
  answer: string;
  /** How many revisions the child consumed. */
  revisions: number;
  /**
   * The **workspace manifest** the child produced (Phase 5A) — the files it
   * wrote, as paths and metadata. It is what the next stage receives; the
   * bytes never travel with it.
   */
  manifest: WorkspaceManifestEntry[];
  /** Why it failed (when it did). */
  error?: string;
};

/** The run of one attempt, as the runtime sees it. */
export type ChildRunHandle = {
  runId: string;
  /** False when the run already existed (a retry). */
  created: boolean;
  /** The run's status. */
  status: string;
  /** The answer of a finished run. */
  answer?: string;
  /** The workspace manifest of a finished run (Phase 5A). */
  manifest?: WorkspaceManifestEntry[];
};

/** The collaborators of the delegation runtime. */
export type DelegationRuntimeDeps = {
  /** The lead's own depth (0 = the lead itself). */
  depth: number;
  /** The task the children hang under. */
  parentTaskId: string;
  /** The root of the task tree. */
  rootTaskId: string;
  /** Creates the child task — or returns the one that already exists. */
  ensureChildTask: (
    child: RuntimeChild,
    context: { dependsOn: string[] },
  ) => Promise<{ taskId: string; created: boolean }>;
  /** Creates the run of one attempt — or returns the one that already exists. */
  ensureChildRun: (input: {
    child: RuntimeChild;
    taskId: string;
    attempt: number;
    /**
     * The **workspace manifest** the earlier stages produced (Phase 5A) —
     * what the child's brief carries. Paths and metadata only.
     */
    manifest: WorkspaceManifestEntry[];
  }) => Promise<ChildRunHandle>;
  /** Runs one attempt of a child. */
  runChild: (input: {
    child: RuntimeChild;
    taskId: string;
    runId: string;
    attempt: number;
    resume: boolean;
    /** The manifest the earlier stages produced (Phase 5A). */
    manifest: WorkspaceManifestEntry[];
  }) => Promise<{ status: string; result?: string; manifest?: WorkspaceManifestEntry[] }>;
  /**
   * Moves a child task's status — always through the Phase 2 writer.
   *
   * `limited` is true when the writer refused because the revision budget is
   * spent; `applied` is false when the transition was a no-op.
   */
  moveTask: (input: {
    taskId: string;
    to: WorkTaskStatus;
    expectedFrom: WorkTaskStatus[];
  }) => Promise<{ applied: boolean; limited: boolean }>;
  /** Appends an event to the lead's timeline. */
  event: (payload: Record<string, unknown>) => Promise<void>;
  /** The parallel cap (default: the delegation cap). */
  maxParallel?: number;
  /** The revision budget of one child (default: the delegation cap). */
  maxRevisions?: number;
  /** The depth cap (default: the delegation cap). */
  maxDepth?: number;
};

/** What the delegation did. */
export type DelegationResult = {
  /** Every child of the plan, in plan order. */
  children: ChildOutcome[];
  /** True when a child parked — the lead has to pause too. */
  paused: boolean;
  /** The stages that were skipped because a prerequisite did not succeed. */
  skippedStages: number[];
  /** How many children succeeded. */
  succeeded: number;
  /** How many children failed for good. */
  failed: number;
  /** How many children were skipped. */
  skipped: number;
  /** The caps that stopped the delegation. */
  violations: CapViolation[];
};

/** The statuses that end a child's life. */
const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled"];

/** The status a child's run maps to. */
function outcomeStatus(status: string): ChildOutcomeStatus {
  if (status === "succeeded") return "succeeded";
  if (status === "cancelled") return "cancelled";
  if (status === "paused" || status === "awaiting_approval") return "paused";
  return "failed";
}

/**
 * Runs one delegation: the stages one after another, the children of a stage
 * in waves of at most four.
 */
export async function runDelegation(
  plan: DelegationPlan,
  deps: DelegationRuntimeDeps,
): Promise<DelegationResult> {
  const maxParallel = deps.maxParallel ?? DELEGATION_CAPS.maxParallelChildren;
  const maxRevisions = deps.maxRevisions ?? DELEGATION_CAPS.maxRevisionsPerTask;
  const maxDepth = deps.maxDepth ?? DELEGATION_CAPS.maxDelegationDepth;
  const violations: CapViolation[] = [];

  // 1. The depth cap: a delegation that would be too deep never starts.
  const depthViolation = checkDepth(deps.depth + 1, maxDepth);
  if (depthViolation) {
    violations.push(depthViolation);
    await deps.event({ node: "fan_out", violation: depthViolation });
    return {
      children: [],
      paused: false,
      skippedStages: [],
      succeeded: 0,
      failed: 0,
      skipped: 0,
      violations,
    };
  }

  const childrenOfStage = (stage: number) =>
    plan.children.filter((child) => child.stage === stage);

  // 2. The child tasks — created up front, so a stage that ends up skipped
  //    still has a task row (the lead can show *what* was skipped).
  const taskIds = new Map<number, string>();
  for (const child of plan.children) {
    const dependsOn = plan.stages[child.stage]?.dependsOnStages
      .flatMap((stage) => childrenOfStage(stage).map((earlier) => earlier.index))
      .map((index) => taskIds.get(index))
      .filter((id): id is string => Boolean(id)) ?? [];
    const { taskId } = await deps.ensureChildTask(child, { dependsOn });
    taskIds.set(child.index, taskId);
  }

  const outcomes: ChildOutcome[] = [];
  const skippedStages: number[] = [];
  /**
   * The **workspace manifest** the earlier stages produced (Phase 5A).
   *
   * It travels with the brief of the next stage: paths and metadata only —
   * the child reads the files itself through `ws_read`.
   */
  let carriedManifest: WorkspaceManifestEntry[] = [];

  // 3. Stage by stage.
  for (const [stage, stageDef] of plan.stages.entries()) {
    const children = childrenOfStage(stage);
    if (children.length === 0) continue;

    // A stage whose prerequisite did not succeed is skipped entirely.
    const dependencyIndexes = stageDef.dependsOnStages.flatMap((earlier) =>
      childrenOfStage(earlier).map((child) => child.index),
    );
    const blockedBy = dependencyIndexes.find((index) => {
      const outcome = outcomes.find((entry) => entry.index === index);
      return !outcome || outcome.status !== "succeeded";
    });

    if (blockedBy !== undefined) {
      skippedStages.push(stage);
      for (const child of children) {
        const taskId = taskIds.get(child.index) ?? "";
        await deps.moveTask({ taskId, to: "skipped", expectedFrom: ["pending"] });
        outcomes.push({
          index: child.index,
          stage: child.stage,
          position: child.position,
          agentId: child.agentId,
          name: child.name,
          taskId,
          runId: "",
          status: "skipped",
          answer: "",
          revisions: 0,
          manifest: [],
          error: "a prerequisite stage did not succeed",
        });
      }
      await deps.event({
        node: "fan_out",
        stage,
        skipped: true,
        blockedBy,
        reason: "a prerequisite stage did not succeed — this stage was skipped",
      });
      continue;
    }

    // 4. The waves of the stage — at most `maxParallel` children at a time.
    for (const wave of stageWaves(children, maxParallel)) {
      const settled = await Promise.allSettled(
        wave.map((child) =>
          runChildWithRevisions(child, taskIds, deps, maxRevisions, carriedManifest),
        ),
      );
      settled.forEach((entry, position) => {
        const child = wave[position];
        if (entry.status === "fulfilled") {
          outcomes.push(entry.value);
          return;
        }
        // The child's own run row and events carry the error detail.
        const taskId = taskIds.get(child.index) ?? "";
        outcomes.push({
          index: child.index,
          stage: child.stage,
          position: child.position,
          agentId: child.agentId,
          name: child.name,
          taskId,
          runId: "",
          status: "failed",
          answer: "",
          revisions: 0,
          manifest: [],
          error: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
        });
      });
    }

    // The manifest of this stage joins the carried manifest: the next stage
    // receives the paths of everything the earlier stages wrote.
    carriedManifest = [
      ...carriedManifest,
      ...outcomes
        .filter((outcome) => outcome.stage === stage && outcome.status === "succeeded")
        .flatMap((outcome) => outcome.manifest),
    ];
  }

  const succeeded = outcomes.filter((outcome) => outcome.status === "succeeded").length;
  const failed = outcomes.filter((outcome) => outcome.status === "failed").length;
  const skipped = outcomes.filter((outcome) => outcome.status === "skipped").length;

  return {
    children: outcomes,
    paused: outcomes.some((outcome) => outcome.status === "paused"),
    skippedStages,
    succeeded,
    failed,
    skipped,
    violations,
  };
}

/**
 * Runs one child, revising it while the revision budget allows.
 *
 * A revision is a **new run on the same task** — the task's own status moves
 * `failed → running` through the Phase 2 writer, which counts the revision
 * and refuses it when the budget is spent.
 */
async function runChildWithRevisions(
  child: RuntimeChild,
  taskIds: Map<number, string>,
  deps: DelegationRuntimeDeps,
  maxRevisions: number,
  /** The manifest the earlier stages produced (Phase 5A). */
  carriedManifest: WorkspaceManifestEntry[],
): Promise<ChildOutcome> {
  const taskId = taskIds.get(child.index) ?? "";
  let attempt = 0;
  let revisions = 0;
  let handle = await deps.ensureChildRun({
    child,
    taskId,
    attempt,
    manifest: carriedManifest,
  });
  let status = handle.status;
  let answer = handle.answer ?? "";
  let manifest = handle.manifest ?? [];

  const runAttempt = async (resume: boolean) => {
    const result = await deps.runChild({
      child,
      taskId,
      runId: handle.runId,
      attempt,
      resume,
      manifest: carriedManifest,
    });
    status = result.status;
    answer = result.result ?? "";
    manifest = result.manifest ?? [];
  };

  // A child whose run already finished (a retry) is never run again.
  if (!TERMINAL_RUN_STATUSES.includes(status)) {
    await runAttempt(status === "paused");
  }

  while (status === "failed" && revisions < maxRevisions) {
    // The attempt failed: the lead records it on the task.
    await deps.moveTask({
      taskId,
      to: "failed",
      expectedFrom: ["running", "pending", "awaiting_approval"],
    });
    // A revision is a new run on the same task.
    const revision = await deps.moveTask({ taskId, to: "running", expectedFrom: ["failed"] });
    if (!revision.applied) break;

    revisions += 1;
    attempt += 1;
    handle = await deps.ensureChildRun({
      child,
      taskId,
      attempt,
      manifest: carriedManifest,
    });
    status = handle.status;
    answer = handle.answer ?? "";
    manifest = handle.manifest ?? [];
    if (!TERMINAL_RUN_STATUSES.includes(status)) {
      await runAttempt(status === "paused");
    }
  }

  if (status === "failed") {
    // The child failed for good — the revisions are spent.
    await deps.moveTask({
      taskId,
      to: "failed",
      expectedFrom: ["running", "pending", "awaiting_approval"],
    });
  }

  return {
    index: child.index,
    stage: child.stage,
    position: child.position,
    agentId: child.agentId,
    name: child.name,
    taskId,
    runId: handle.runId,
    status: outcomeStatus(status),
    answer,
    revisions,
    manifest,
    ...(status === "failed" ? { error: "the specialist run failed" } : {}),
  };
}

/**
 * The row a child task is created from.
 *
 * Pure, so the four links of checklist 3.2 are provable without a database:
 * the parent task, the root task, the stage and the dependencies — plus the
 * brief and the objective the child runs on.
 */
export function childTaskRow(
  child: RuntimeChild,
  context: {
    userId: string;
    parentTaskId: string;
    rootTaskId: string;
    dependsOn: string[];
    /** The plan of the parent — stored so the tree can be walked back. */
    plan?: unknown;
  },
): Record<string, unknown> {
  return {
    user_id: context.userId,
    agent_id: child.agentId,
    parent_task_id: context.parentTaskId,
    root_task_id: context.rootTaskId,
    stage: child.stage,
    depends_on: context.dependsOn,
    objective: child.brief.objective,
    brief: child.brief as unknown as Record<string, unknown>,
    plan: context.plan ?? {
      index: child.index,
      stage: child.stage,
      position: child.position,
      agentId: child.agentId,
    },
    completion_criteria: child.brief.completion_criteria,
  };
}

/**
 * The goal a child run is started with — the brief, rendered.
 *
 * The child never sees the parent's transcript: only its own brief.
 *
 * The **workspace manifest** (Phase 5A) is rendered as a list of paths and
 * metadata — the bytes are never in the prompt. The child reads a file
 * itself, through `ws_read`.
 */
export function renderBriefPrompt(
  brief: TaskBrief,
  manifest: readonly WorkspaceManifestEntry[] = [],
): string {
  const lines = [
    `Objective: ${brief.objective}`,
    brief.context.length > 0 ? "" : null,
    brief.context.length > 0 ? "Context:" : null,
    ...brief.context.map((entry) => `- ${entry}`),
    brief.items.length > 0 ? "" : null,
    brief.items.length > 0 ? "Items you cover:" : null,
    ...brief.items.map((item) => `- ${item}`),
    ...renderManifestSection(manifest),
    brief.skills.length > 0 ? "" : null,
    brief.skills.length > 0 ? `Skills you may load: ${brief.skills.join(", ")}` : null,
    Object.keys(brief.completion_criteria).length > 0 ? "" : null,
    Object.keys(brief.completion_criteria).length > 0
      ? `Done means: ${JSON.stringify(brief.completion_criteria)}`
      : null,
    "",
    "Work only on this objective. Report what you found, with sources, and say what you could not do.",
  ];
  return lines.filter((line): line is string => line !== null).join("\n");
}
