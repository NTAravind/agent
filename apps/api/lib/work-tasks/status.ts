import {
  LIVE_WORK_TASK_STATUSES,
  isLegalTransition,
  type WorkTaskActor,
  type WorkTaskStatus,
} from "@agent/shared";

import {
  IllegalTransitionError,
  RevisionLimitError,
  WorkTaskAccessError,
  WorkTaskNotFoundError,
  type TaskRunState,
  type WorkTaskRow,
  type WorkTaskStore,
} from "@/lib/work-tasks/types";
import { supabaseWorkTaskStore } from "@/lib/work-tasks/store";

/**
 * The single writer of `work_tasks.status`.
 *
 * Nothing else may write the status, `started_at`, `finished_at` or
 * `revision_count` — the state machine lives in `packages/shared`
 * (`WORK_TASK_TRANSITIONS`) and only this module applies it. The write is
 * **one conditional update**: `WHERE id = ? AND status = ANY(expectedFrom)`.
 * That makes every transition safe to retry:
 *
 * - The update matched → the transition was applied.
 * - The update matched nothing and the task is already in the target status →
 *   an idempotent no-op (the same call again).
 * - The update matched nothing and the task moved on → a stale expectation:
 *   a no-op, never an error (the caller decides what to do with the state it
 *   did not get).
 *
 * The actor decides *who* may make the transition; the table decides *which*
 * transitions exist. A client can never write (the actor is rejected before
 * anything is read, and the table grants clients SELECT only anyway).
 */

/** The revision budget of a task when the brief does not say otherwise. */
export const DEFAULT_MAX_REVISIONS_PER_TASK = 2;

/** The transitions that start a new run on the same task (a revision). */
const REVISION_TRANSITIONS: ReadonlyArray<{
  from: WorkTaskStatus;
  to: WorkTaskStatus;
}> = [
  { from: "failed", to: "running" },
  { from: "awaiting_review", to: "running" },
];

/** True when the transition starts a new run on the same task. */
export function isRevisionTransition(
  from: WorkTaskStatus,
  to: WorkTaskStatus,
): boolean {
  return REVISION_TRANSITIONS.some(
    (entry) => entry.from === from && entry.to === to,
  );
}

/** The revision budget of a task (the brief's cap, or the default). */
export function maxRevisionsFor(task: {
  brief?: unknown;
  completion_criteria?: unknown;
}): number {
  const brief = (task.brief ?? {}) as Record<string, unknown>;
  const caps = (brief.caps ?? {}) as Record<string, unknown>;
  const criteria = (task.completion_criteria ?? {}) as Record<string, unknown>;
  const candidates = [
    caps.max_revisions,
    caps.max_revisions_per_task,
    criteria.max_revisions,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0) {
      return candidate;
    }
  }
  return DEFAULT_MAX_REVISIONS_PER_TASK;
}

/** What one transition did. */
export type TransitionResult = {
  /** The task after the call (the freshest row the store knows). */
  task: WorkTaskRow;
  /** True when this call changed the status. */
  applied: boolean;
  /** Why nothing changed (when `applied` is false). */
  reason: "applied" | "already" | "stale";
};

/** What one transition was asked to do. */
export type TransitionWorkTaskInput = {
  taskId: string;
  to: WorkTaskStatus;
  /** The source statuses the caller expects (`WHERE status = ANY(...)`). */
  expectedFrom: WorkTaskStatus[];
  actor: WorkTaskActor;
  /** The run that acts — required by the `lead` and `child` actors. */
  runId?: string | null;
  /** The user that acts — required by the `user` actor. */
  userId?: string | null;
  /** Overrides the revision budget (the brief's cap by default). */
  maxRevisions?: number;
};

/** What the acting party may do, resolved from its own context. */
type Authority = {
  /** The user filter for the read (null for the internal actors). */
  userId: string | null;
  /** The task the acting run owns (lead / child actors). */
  runTaskId: string | null;
};

/**
 * Resolves the acting party's authority — and rejects the actors that may
 * never write at all.
 */
async function resolveAuthority(
  input: TransitionWorkTaskInput,
  store: WorkTaskStore,
): Promise<Authority> {
  if (input.actor === "client") {
    throw new WorkTaskAccessError(
      "client",
      "clients may read work tasks, but never write them",
    );
  }

  if (input.actor === "user") {
    if (!input.userId) {
      throw new WorkTaskAccessError("user", "the acting user is unknown");
    }
    return { userId: input.userId, runTaskId: null };
  }

  if (input.actor === "lead" || input.actor === "child") {
    if (!input.runId) {
      throw new WorkTaskAccessError(input.actor, "the acting run is unknown");
    }
    const run = await store.findRunTask(input.runId);
    if (!run) {
      throw new WorkTaskAccessError(input.actor, "the acting run does not exist");
    }
    return { userId: run.userId, runTaskId: run.taskId };
  }

  // `service` and `reconciler` are internal: the task id comes from the
  // server's own context, never from a request body.
  return { userId: null, runTaskId: null };
}

/**
 * True when `taskId` is a descendant of `ancestorId` (the parent chain is
 * walked upwards; the delegation depth is 2, so this walk is short).
 */
async function isDescendantOf(
  taskId: string,
  ancestorId: string,
  store: WorkTaskStore,
): Promise<boolean> {
  let current = await store.findParentTaskId(taskId);
  const seen = new Set<string>([taskId]);
  while (current && !seen.has(current)) {
    if (current === ancestorId) return true;
    seen.add(current);
    current = await store.findParentTaskId(current);
  }
  return false;
}

/**
 * Applies one transition to a work task.
 *
 * This is the only place that writes `status`, `started_at`, `finished_at`
 * and `revision_count`.
 */
export async function transitionWorkTask(
  input: TransitionWorkTaskInput,
  store: WorkTaskStore = supabaseWorkTaskStore,
): Promise<TransitionResult> {
  const authority = await resolveAuthority(input, store);

  const task = await store.get(input.taskId, authority.userId);
  if (!task) throw new WorkTaskNotFoundError(input.taskId);

  // The lead may act on its own task and on the tasks it delegated; a child
  // may act on its own task only.
  if (input.actor === "child") {
    if (!authority.runTaskId || authority.runTaskId !== task.id) {
      throw new WorkTaskAccessError(
        "child",
        "a child run may only change its own task",
      );
    }
  }
  if (input.actor === "lead") {
    const owns = authority.runTaskId === task.id;
    const delegates =
      authority.runTaskId !== null &&
      (await isDescendantOf(task.id, authority.runTaskId, store));
    if (!owns && !delegates) {
      throw new WorkTaskAccessError(
        "lead",
        "the run does not own this task and did not delegate it",
      );
    }
  }

  // The same transition again is a no-op — the timestamps never move.
  if (task.status === input.to) {
    return { task, applied: false, reason: "already" };
  }

  if (!isLegalTransition(task.status, input.to, input.actor)) {
    throw new IllegalTransitionError(task.status, input.to, input.actor);
  }

  // A revision is budgeted: the task may not restart forever.
  const revision = isRevisionTransition(task.status, input.to);
  const maxRevisions = input.maxRevisions ?? maxRevisionsFor(task);
  if (revision && task.revision_count >= maxRevisions) {
    throw new RevisionLimitError(task.revision_count, maxRevisions);
  }

  const now = new Date().toISOString();
  const updated = await store.updateStatus({
    taskId: task.id,
    to: input.to,
    expectedFrom: input.expectedFrom,
    ...(revision ? { revisionCount: task.revision_count + 1 } : {}),
    // `started_at` is set on the first `→ running` and never moved.
    ...(input.to === "running" && !task.started_at ? { startedAt: now } : {}),
    // `finished_at` is set on the first transition into a terminal status.
    ...(
      isTerminalTarget(input.to) && !task.finished_at
        ? { finishedAt: now }
        : {}
    ),
  });

  if (updated) {
    return { task: updated, applied: true, reason: "applied" };
  }

  // Nothing matched: either somebody else made the same transition, or the
  // source status moved on. Both are no-ops, never errors.
  const current = await store.get(task.id, authority.userId);
  if (current?.status === input.to) {
    return { task: current, applied: false, reason: "already" };
  }
  return { task: current ?? task, applied: false, reason: "stale" };
}

/** True when a status can never be left (except a user cancellation). */
function isTerminalTarget(status: WorkTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "skipped";
}

/** The status a task's durable state implies. */
export type DerivedStatus = {
  /** The status to write, or null when nothing should change. */
  target: WorkTaskStatus | null;
  /** Why (the reason is logged with the reconciliation). */
  reason: string;
};

/** True when the task's criteria say a human has to look at the result. */
function reviewRequired(task: {
  brief?: unknown;
  completion_criteria?: unknown;
}): boolean {
  const brief = (task.brief ?? {}) as Record<string, unknown>;
  const briefCriteria = (brief.completion_criteria ?? {}) as Record<string, unknown>;
  const criteria = (task.completion_criteria ?? {}) as Record<string, unknown>;
  return (
    briefCriteria.review_required === true || criteria.review_required === true
  );
}

/**
 * Derives the status of a task from its durable state (the runs of the task
 * and their pending approvals) — data-model §6.2.
 *
 * The derivation is pure: a retry or a crash recovery recomputes the same
 * value, so there is no "off by one" transition.
 */
export function deriveTaskStatus(input: {
  task: Pick<WorkTaskRow, "status" | "revision_count" | "brief" | "completion_criteria">;
  runs: TaskRunState[];
}): DerivedStatus {
  const runs = [...input.runs].sort((a, b) =>
    a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0,
  );

  if (runs.length === 0) {
    return { target: null, reason: "the task has no run yet" };
  }

  // A run parked on an approval lifts the whole task.
  if (runs.some((run) => run.status === "awaiting_approval")) {
    return { target: "awaiting_approval", reason: "a run is waiting for an approval" };
  }

  // A paused run is either an approval park or a sleep.
  const paused = runs.find((run) => run.status === "paused");
  if (paused) {
    return paused.pending_approvals > 0
      ? { target: "awaiting_approval", reason: "a paused run has pending approvals" }
      : { target: "running", reason: "a run is paused (sleep)" };
  }

  // Any live run keeps the task live.
  if (runs.some((run) => run.status === "queued" || run.status === "running")) {
    return { target: "running", reason: "a run is still working" };
  }

  // Every run is terminal: the newest run decides.
  const latest = runs[0];
  if (latest.status === "succeeded") {
    return reviewRequired(input.task)
      ? { target: "awaiting_review", reason: "the result waits for a review" }
      : { target: "completed", reason: "the run succeeded" };
  }
  if (latest.status === "failed") {
    const max = maxRevisionsFor(input.task);
    if (input.task.revision_count < max) {
      // The lead decides whether to retry — the reconciler never revives a
      // failed task on its own (data-model §6.2).
      return {
        target: null,
        reason: `the run failed and ${max - input.task.revision_count} revision(s) are left — the lead decides`,
      };
    }
    return { target: "failed", reason: "the run failed and no revisions are left" };
  }
  // Cancelled: only when no other run of the task is live — true here.
  return { target: "cancelled", reason: "every run of the task was cancelled" };
}

/** What one reconciliation did. */
export type ReconcileResult = {
  task: WorkTaskRow;
  applied: boolean;
  /** The derived target (null when nothing had to change). */
  target: WorkTaskStatus | null;
  /** Why. */
  reason: string;
};

/**
 * Recomputes a task's status from its durable state and writes it.
 *
 * The reconciler only writes what it may decide (the derived, automatic
 * statuses). A decision that belongs to the lead — reviving a failed task —
 * is reported, not taken.
 *
 * `options.expectedFrom` narrows the source statuses the derived write may
 * start from (default: every live status). The run-success sync uses it so a
 * decision the lead already took while the run was finishing
 * (`awaiting_review` on gaps, `failed` on an unusable result) is never
 * overwritten by the raw derive: the conditional update simply matches
 * nothing and the writer reports a stale no-op.
 */
export async function reconcileWorkTask(
  taskId: string,
  store: WorkTaskStore = supabaseWorkTaskStore,
  options: {
    expectedFrom?: readonly WorkTaskStatus[];
  } = {},
): Promise<ReconcileResult> {
  const task = await store.get(taskId);
  if (!task) throw new WorkTaskNotFoundError(taskId);

  const runs = await store.listTaskRuns(taskId);
  const derived = deriveTaskStatus({ task, runs });

  if (!derived.target) {
    return { task, applied: false, target: null, reason: derived.reason };
  }

  try {
    const result = await transitionWorkTask(
      {
        taskId,
        to: derived.target,
        expectedFrom: [...(options.expectedFrom ?? LIVE_WORK_TASK_STATUSES)],
        actor: "reconciler",
      },
      store,
    );
    return {
      task: result.task,
      applied: result.applied,
      target: derived.target,
      reason: derived.reason,
    };
  } catch (error) {
    if (error instanceof IllegalTransitionError) {
      // The derived target needs a decision the reconciler may not take.
      return {
        task,
        applied: false,
        target: derived.target,
        reason: `${derived.reason} — the ${error.actor} has to decide`,
      };
    }
    throw error;
  }
}
