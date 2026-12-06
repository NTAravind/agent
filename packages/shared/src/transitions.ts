import { z } from "zod";

/**
 * The `work_tasks` status state machine — shared by the API writer and the
 * mobile read model, so the two can never drift.
 *
 * The table is **data**, not code: `WORK_TASK_TRANSITIONS` is the single
 * source of truth (data-model §6.1), and both sides read it. The API's single
 * writer (`apps/api/lib/work-tasks/status.ts`) is the only code that may
 * write `work_tasks.status`.
 *
 * Statuses: `pending → running → …`, with `awaiting_approval` and
 * `awaiting_review` as the two "waiting for somebody" states, and
 * `completed` / `failed` / `cancelled` / `skipped` as terminal states.
 */

/** Every status a work task can have. */
export const WorkTaskStatusSchema = z.enum([
  "pending",
  "running",
  "awaiting_approval",
  "awaiting_review",
  "completed",
  "failed",
  "cancelled",
  "skipped",
]);
export type WorkTaskStatus = z.infer<typeof WorkTaskStatusSchema>;

/**
 * Who is asking for the transition.
 *
 * - `service` — the automatic path (the gate, the run lifecycle). It only
 *   *observes* run state; it never decides an outcome.
 * - `reconciler` — the derived writer: it recomputes the status from durable
 *   state (`agent_runs`, pending approvals) and writes that.
 * - `lead` — the lead run of the task tree.
 * - `child` — a delegated child run; it may only finish **its own** task.
 * - `user` — the owner; may only cancel a live task (or accept a task that
 *   waits for review).
 * - `client` — an authenticated client: never allowed to write (RLS grants
 *   SELECT only — this actor exists so the writer can reject it explicitly).
 */
export const WorkTaskActorSchema = z.enum([
  "service",
  "reconciler",
  "lead",
  "child",
  "user",
  "client",
]);
export type WorkTaskActor = z.infer<typeof WorkTaskActorSchema>;

/**
 * The transition table: `from → to → the actors allowed to make it`.
 *
 * A missing entry means "illegal". A transition to the *same* status is not
 * in the table either: it is an idempotent no-op, handled by the writer
 * before the table is consulted.
 */
export const WORK_TASK_TRANSITIONS: Readonly<
  Record<WorkTaskStatus, Partial<Record<WorkTaskStatus, readonly WorkTaskActor[]>>>
> = {
  pending: {
    // The first run starts.
    running: ["service", "reconciler"],
    // The user gives up on it.
    cancelled: ["user"],
    // The lead decides this task is unnecessary before it starts.
    skipped: ["lead"],
    // The run failed **before its first node** (a routine or a delegated
    // child that never got going). The task never started, so there is
    // nothing to revise: the service records the failure (Phase 5A, step 0).
    failed: ["service"],
  },
  running: {
    // A run parked on an approval.
    awaiting_approval: ["service", "reconciler"],
    // The criteria are met, but the result waits for a human.
    awaiting_review: ["lead", "reconciler"],
    // The criteria are met and the verification passed.
    completed: ["lead", "child", "reconciler"],
    // The revisions are exhausted (or the leaf task failed).
    failed: ["lead", "child", "reconciler"],
    cancelled: ["user"],
  },
  awaiting_approval: {
    // A decision was made — approve **or** deny; the run continues either way.
    running: ["service", "reconciler"],
    completed: ["lead", "reconciler"],
    failed: ["lead", "reconciler"],
    cancelled: ["user"],
  },
  awaiting_review: {
    // A revision was requested: a new run on the same task.
    running: ["lead"],
    // The user (or the lead) accepted the result.
    completed: ["lead", "user", "reconciler"],
    // The result was rejected and no revisions are left.
    failed: ["lead"],
    cancelled: ["user"],
  },
  failed: {
    // A revision: a new run on the same task (revision_count + 1).
    running: ["lead"],
    cancelled: ["user"],
  },
  // Terminal.
  completed: {},
  cancelled: {},
  skipped: {},
};

/** The statuses that still have work left to do. */
export const LIVE_WORK_TASK_STATUSES: readonly WorkTaskStatus[] = [
  "pending",
  "running",
  "awaiting_approval",
  "awaiting_review",
];

/** The statuses a task can never leave. */
export const TERMINAL_WORK_TASK_STATUSES: readonly WorkTaskStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "skipped",
];

/** True when the task still has work left to do. */
export function isLiveWorkTaskStatus(status: WorkTaskStatus): boolean {
  return LIVE_WORK_TASK_STATUSES.includes(status);
}

/** True when the task can never change again (except a user cancellation). */
export function isTerminalWorkTaskStatus(status: WorkTaskStatus): boolean {
  return TERMINAL_WORK_TASK_STATUSES.includes(status);
}

/** The actors allowed to move a task from `from` to `to` (empty = illegal). */
export function allowedActorsFor(
  from: WorkTaskStatus,
  to: WorkTaskStatus,
): readonly WorkTaskActor[] {
  return WORK_TASK_TRANSITIONS[from]?.[to] ?? [];
}

/** True when `actor` may move a task from `from` to `to`. */
export function isLegalTransition(
  from: WorkTaskStatus,
  to: WorkTaskStatus,
  actor: WorkTaskActor,
): boolean {
  return allowedActorsFor(from, to).includes(actor);
}

/** The statuses reachable from `from` (for a given actor, or for all). */
export function nextWorkTaskStatuses(
  from: WorkTaskStatus,
  actor?: WorkTaskActor,
): WorkTaskStatus[] {
  const targets = Object.keys(WORK_TASK_TRANSITIONS[from] ?? {}) as WorkTaskStatus[];
  if (!actor) return targets;
  return targets.filter((to) => allowedActorsFor(from, to).includes(actor));
}
