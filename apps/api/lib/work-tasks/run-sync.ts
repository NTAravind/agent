import { LIVE_WORK_TASK_STATUSES, type WorkTaskStatus } from "@agent/shared";

import { reconcileWorkTask, transitionWorkTask } from "@/lib/work-tasks/status";
import { supabaseWorkTaskStore } from "@/lib/work-tasks/store";
import {
  IllegalTransitionError,
  WorkTaskAccessError,
  WorkTaskNotFoundError,
  type WorkTaskStore,
} from "@/lib/work-tasks/types";

/**
 * The bridge between the run lifecycle and the work-task status writer
 * (data-model §6.3: every run transition — start, park, resume, finish,
 * fail — calls the reconciler).
 *
 * A run that has no task (`agent_runs.work_task_id IS NULL`, the case for
 * every run that exists today) is untouched: the sync reads the link once and
 * returns without touching the writer.
 *
 * Phases and what each does:
 *
 * | phase     | fired when the run…        | task effect                                  |
 * |-----------|----------------------------|----------------------------------------------|
 * | `start`   | begins executing           | derived (`pending → running`)                |
 * | `park`    | parks (`awaiting_approval` / `paused`) | derived (approval park or sleep)    |
 * | `resume`  | a resume entry starts      | re-derived on entry, before anything else    |
 * | `success` | finished with an answer    | derived, but only from the *undecided* states — a lead decision taken while the run was finishing is never overwritten |
 * | `failure` | failed                     | derived (`failed` only when revisions are exhausted; otherwise the lead decides) |
 * | `cancel`  | was cancelled by the user  | `cancelled`, actor `user`                    |
 *
 * Domain outcomes that are not writable (a terminal task, somebody else's
 * task) are reported as a no-op — never thrown — because a task sync must not
 * break the run it follows. Unexpected errors do propagate; the run-side
 * hooks catch them and log a `work_task_sync_failed` event.
 */

/** The run lifecycle moment a task sync is fired for. */
export type RunTaskSyncPhase =
  | "start"
  | "park"
  | "resume"
  | "success"
  | "failure"
  | "cancel";

/**
 * The source statuses the success sync may write from: the states that mean
 * "still being worked". `awaiting_review` is deliberately absent — it is a
 * decision point (the lead or a human accepted review), so a run succeeding
 * must not silently complete it.
 */
const UNDECIDED_ON_SUCCESS: readonly WorkTaskStatus[] = [
  "pending",
  "running",
  "awaiting_approval",
];

/** What one task sync did. */
export type RunTaskSyncResult = {
  /** The synced task — null when the run is not task-backed. */
  taskId: string | null;
  /** The status the writer derived or applied (null when nothing could be written). */
  target: WorkTaskStatus | null;
  /** True when this call changed the task. */
  applied: boolean;
  /** Why (the writer's/reconciler's reason, or the no-op reason). */
  reason: string;
};

const NO_TASK: RunTaskSyncResult = {
  taskId: null,
  target: null,
  applied: false,
  reason: "the run has no work task",
};

/**
 * Syncs the work task of one run with the run's lifecycle moment.
 *
 * Reads the run→task link through the store (`findRunTask`), then goes
 * through the single writer (`transitionWorkTask`) or the derived writer
 * (`reconcileWorkTask`) — never a direct status write.
 */
export async function syncRunTask(
  input: {
    runId: string;
    phase: RunTaskSyncPhase;
    /** The acting user — required by the `cancel` phase. */
    userId?: string;
  },
  store: WorkTaskStore = supabaseWorkTaskStore,
): Promise<RunTaskSyncResult> {
  const link = await store.findRunTask(input.runId);
  if (!link?.taskId) return NO_TASK;
  const taskId = link.taskId;

  if (input.phase === "cancel") {
    if (!input.userId) {
      throw new Error("syncRunTask: the cancel phase requires the acting user.");
    }
    try {
      const result = await transitionWorkTask(
        {
          taskId,
          to: "cancelled",
          expectedFrom: [...LIVE_WORK_TASK_STATUSES],
          actor: "user",
          userId: input.userId,
        },
        store,
      );
      return {
        taskId,
        target: "cancelled",
        applied: result.applied,
        reason: result.reason,
      };
    } catch (error) {
      // Already terminal, or not this user's task: nothing to cancel — and
      // never an error a cancel path should fail on.
      if (
        error instanceof IllegalTransitionError ||
        error instanceof WorkTaskAccessError ||
        error instanceof WorkTaskNotFoundError
      ) {
        return { taskId, target: null, applied: false, reason: error.message };
      }
      throw error;
    }
  }

  const derived = await reconcileWorkTask(
    taskId,
    store,
    input.phase === "success" ? { expectedFrom: UNDECIDED_ON_SUCCESS } : {},
  );

  // A run that failed **before its first node** leaves the task `pending`.
  // The reconciler may only write the transitions it owns, and
  // `pending → failed` is a **service** transition (the run lifecycle
  // observes the failure), so the writer applies it here — but only when the
  // derived status really is `failed` (no revision left). With revisions
  // left the lead still decides, exactly as before.
  if (!derived.applied && derived.target === "failed") {
    const task = await store.get(taskId);
    if (task?.status === "pending") {
      const result = await transitionWorkTask(
        {
          taskId,
          to: "failed",
          expectedFrom: ["pending"],
          actor: "service",
        },
        store,
      );
      return {
        taskId,
        target: "failed",
        applied: result.applied,
        reason: result.reason,
      };
    }
  }

  return {
    taskId,
    target: derived.target,
    applied: derived.applied,
    reason: derived.reason,
  };
}
