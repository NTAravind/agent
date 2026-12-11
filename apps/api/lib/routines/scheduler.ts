import type { Routine } from "@agent/shared";
import { TaskBriefSchema } from "@agent/shared";

import { insertMessage } from "@/lib/chat/persist";
import { enqueueAgentRun, enqueueChatCompleted } from "@/lib/jobs";
import { routineApprovalMode } from "@/lib/agent/dispatch";
import { postTaskCompleteCard } from "@/lib/agent/task-complete";
import { sendPush } from "@/lib/push";
import {
  advanceRoutine,
  listDueRoutines,
  recordRoutineFailure,
} from "@/lib/routines/store";
import { computeNextRuns } from "@/lib/routines/schedule";
import {
  notExecutedItems,
  routinePushBody,
  routineRunUrl,
  runSummaryLine,
} from "@/lib/routines/history";
import { supabaseAdmin } from "@/lib/supabase/server";
import { syncRunTask } from "@/lib/work-tasks/run-sync";
import { createWorkTask } from "@/lib/work-tasks/store";

/**
 * The routine scheduler (Phase 10).
 *
 * A single `routine/tick` cron (every minute) picks up the routines whose
 * next run is due. For each one it creates the run row (idempotent through
 * the unique `(routine_id, scheduled_for)` index), inserts the trigger
 * message into the bound thread and hands the run to Inngest.
 *
 * Guardrails:
 * - Overlapping runs are skipped (the previous run is still going).
 * - A missed run fires once — the next run is computed from the *scheduled*
 *   instant, so the scheduler never backfills every missed occurrence.
 * - One-shot routines complete after firing.
 * - Three consecutive failures auto-pause the routine, with an explanation
 *   in the thread.
 */

/** Run statuses that mean "still going" — a routine skips an occurrence
 * while one of its runs is in one of these. A finished run (`succeeded`,
 * `failed`, `cancelled`) is not live, so it never blocks the next fire. */
export const LIVE_RUN_STATUSES = ["queued", "running", "awaiting_approval"];

/** How many consecutive failures auto-pause a routine. */
export const MAX_CONSECUTIVE_FAILURES = 3;

export type RoutineTickResult = {
  due: number;
  fired: number;
  skipped: number;
  failed: number;
  errors: string[];
};

/** The trigger message part that marks a routine-fired message. */
export function routineTriggerPart(routine: Routine) {
  return {
    type: "routine-trigger",
    source: "routine",
    routine_id: routine.id,
    routine_name: routine.name,
  };
}

/** True when a message was inserted by a routine (never a human message). */
export function isRoutineTriggerMessage(parts: unknown): boolean {
  if (!Array.isArray(parts)) return false;
  return parts.some(
    (part) =>
      Boolean(part) &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "routine-trigger",
  );
}

/** The text a routine run posts when it finishes (or fails). */
export function routineResultText(routineName: string, answer: string): string {
  return `**${routineName}**\n\n${answer}`;
}

/**
 * The marker of a booked routine outcome (Phase 4, step 5).
 *
 * The outcome of one occurrence is booked **once**: the answer in the thread,
 * the failure streak, the memory extraction and the push. A retried
 * bookkeeping step must not repeat them — above all it must not send a
 * second push.
 *
 * The marker is a `run_events` row (an existing table — the history needs no
 * new table): the first booking writes it, every later one finds it and
 * stops. The check and the write are one step of the same handler, and
 * Inngest runs the steps of one run in order, so a retry never races
 * another booking of the same occurrence.
 */
export const OUTCOME_BOOKED_EVENT = "routine_outcome";

/**
 * Claims the outcome of one occurrence.
 *
 * Returns true when this call is the one that books the outcome, and false
 * when the outcome was already booked (a retry).
 */
export async function claimRoutineOutcome(
  runId: string,
  status: string,
  client: ReturnType<typeof supabaseAdmin> = supabaseAdmin(),
): Promise<boolean> {
  const { data: existing } = await client
    .from("run_events")
    .select("id")
    .eq("run_id", runId)
    .eq("type", OUTCOME_BOOKED_EVENT)
    .limit(1);
  if (existing && existing.length > 0) return false;

  const { error } = await client.from("run_events").insert({
    run_id: runId,
    type: OUTCOME_BOOKED_EVENT,
    payload: { status },
  });
  // A failed marker write must not block the outcome — the push may then be
  // sent twice, which is better than never telling the user.
  if (error) {
    console.warn("[routines] could not claim the routine outcome:", error.message);
    return true;
  }
  return true;
}

/**
 * The client request id of a routine occurrence's work task.
 *
 * The **occurrence** — not the goal, not the clock — is the identity: the
 * same occurrence always resolves to the same task, so a retried fire reuses
 * the task it created the first time instead of creating a second one.
 */
export function routineTaskRequestId(
  routineId: string,
  scheduledFor: string,
): string {
  return `routine:${routineId}:${scheduledFor}`;
}

/**
 * Creates the work task of one routine occurrence (Phase 4, step 2).
 *
 * The task is the durable goal behind the run: it carries the routine's
 * prompt as its objective, the routine's thread as its conversation and the
 * routine's id — all from the server's own context, never from the model.
 *
 * The revision budget is **0**: an occurrence is one attempt. The *schedule*
 * is the retry mechanism (the next occurrence is a new task), so a failed
 * run must leave the task row `failed` instead of waiting for a lead-driven
 * revision that will never come (data-model §6.2).
 */
export async function createRoutineTask(
  routine: Routine,
  scheduledFor: string,
  store?: Parameters<typeof createWorkTask>[1],
): Promise<{ taskId: string; created: boolean }> {
  const { task, created } = await createWorkTask(
    {
      userId: routine.userId,
      objective: routine.prompt,
      agentId: routine.agentId,
      threadId: routine.threadId,
      conversationId: routine.threadId,
      routineId: routine.id,
      clientRequestId: routineTaskRequestId(routine.id, scheduledFor),
      brief: TaskBriefSchema.parse({
        objective: routine.prompt,
        caps: { max_revisions: 0 },
      }) as unknown as Record<string, unknown>,
      completionCriteria: {},
    },
    store,
  );
  return { taskId: task.id, created };
}

/**
 * Fires every routine that is due. Safe to call repeatedly: the unique
 * `(routine_id, scheduled_for)` index means an occurrence can only ever
 * create one run.
 */
export async function runRoutineTick(
  now = new Date(),
  deps: RoutineFireDeps = {},
): Promise<RoutineTickResult> {
  const result: RoutineTickResult = {
    due: 0,
    fired: 0,
    skipped: 0,
    failed: 0,
    errors: [],
  };

  let due: Routine[];
  try {
    due = await listDueRoutines(now);
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
    return result;
  }

  result.due = due.length;

  for (const routine of due) {
    try {
      const outcome = await fireRoutine(routine, now, {}, deps);
      if (outcome === "fired") result.fired += 1;
      else result.skipped += 1;
    } catch (error) {
      result.failed += 1;
      result.errors.push(
        `${routine.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return result;
}

/** The default dispatcher — worker. */
async function defaultSend(event: {
  runId: string;
  userId: string;
  goal: string;
  threadId?: string;
  agentId?: string;
  tz?: string;
  routineId: string;
  approvalMode?: "gate" | "deny" | "queue";
}): Promise<void> {
  await enqueueAgentRun(event);
}

/** The default memory-extraction dispatcher — worker. */
async function defaultSendMemory(event: {
  threadId: string;
  userId: string;
  messageId: string;
}): Promise<void> {
  await enqueueChatCompleted(event);
}

/**
 * The collaborators of one routine fire (injected in the unit tests — the
 * rules are about the **order** of the calls and the ids they carry, not
 * about the database).
 */
export type RoutineFireDeps = {
  /** The Supabase client (the live-run check and the run row). */
  client?: ReturnType<typeof supabaseAdmin>;
  /** The work-task creator of the occurrence. */
  createTask?: (
    routine: Routine,
    scheduledFor: string,
  ) => Promise<{ taskId: string; created: boolean }>;
  /** The thread writer (the trigger message). */
  insertMessage?: typeof insertMessage;
  /** The schedule advancer. */
  advance?: typeof advanceRoutine;
  /** The worker dispatcher. */
  send?: (event: {
    runId: string;
    userId: string;
    goal: string;
    threadId?: string;
    agentId?: string;
    tz?: string;
    routineId: string;
    approvalMode?: "gate" | "deny" | "queue";
  }) => Promise<void>;
  /** The outcome handler (a dispatch failure books the outcome). */
  handleOutcome?: (runId: string, status: string) => Promise<void>;
};

/**
 * Fires one routine: creates the task, then the run, posts the trigger
 * message and queues the run with the worker.
 */
async function fireRoutine(
  routine: Routine,
  now: Date,
  options: { advance?: boolean; scheduledFor?: string; allowOverlap?: boolean } = {},
  deps: RoutineFireDeps = {},
): Promise<"fired" | "skipped"> {
  const scheduledFor = options.scheduledFor ?? routine.nextRunAt ?? now.toISOString();
  const advance = options.advance !== false;
  const client = deps.client ?? supabaseAdmin();
  const createTask = deps.createTask ?? createRoutineTask;
  const writeMessage = deps.insertMessage ?? insertMessage;
  const advanceSchedule = deps.advance ?? advanceRoutine;
  const send = deps.send ?? defaultSend;
  const handleOutcome = deps.handleOutcome ?? handleRoutineOutcome;

  // Overlap: the previous run is still going — skip this occurrence and say
  // so in the thread.
  if (!options.allowOverlap && (await hasLiveRun(routine.id, client))) {
    await writeMessage(
      routine.userId,
      routine.threadId,
      "assistant",
      [
        {
          type: "text",
          text: `Skipped the ${routine.name} run — the previous one is still going.`,
        },
        routineTriggerPart(routine),
      ],
      null,
      { optional: true },
    );
    if (advance) {
      await advanceSchedule(routine.id, {
        nextRunAt: nextOccurrence(routine, scheduledFor),
        lastRunAt: scheduledFor,
      });
    }
    return "skipped";
  }

  // The work task is the durable goal behind the run (Phase 4, step 2). It is
  // created **first**: the run points at it, so a run never exists without the
  // task that explains it — and the task's status follows the run's.
  //
  // The client request id is the *occurrence*, so a retried fire of the same
  // occurrence reuses the task it created the first time (the idempotency
  // key is stable). That is the failure window: if the run insert below
  // fails, the task stays `pending` and the **next attempt of the same
  // occurrence reuses it** — the window is closed by reuse, never by a second
  // task and never by a duplicate run (the unique `(routine_id,
  // scheduled_for)` index still rejects the duplicate run).
  const { taskId } = await createTask(routine, scheduledFor);

  // The run row is the idempotency anchor: the unique (routine_id,
  // scheduled_for) index rejects a duplicate occurrence.
  const { data: run, error } = await client
    .from("agent_runs")
    .insert({
      user_id: routine.userId,
      goal: routine.prompt,
      thread_id: routine.threadId,
      agent_id: routine.agentId,
      routine_id: routine.id,
      scheduled_for: scheduledFor,
      status: "queued",
      model: null,
      tz: routine.tz,
      work_task_id: taskId,
    })
    .select("id")
    .single();

  if (error || !run) {
    // 23505 = unique violation → this occurrence already has a run.
    if (error && error.code === "23505") return "skipped";
    throw new Error(error?.message ?? "could not create the routine run");
  }

  // The trigger message: a user-role message marked as routine-sourced, so
  // the app renders a chip instead of a normal bubble.
  await writeMessage(
    routine.userId,
    routine.threadId,
    "user",
    [{ type: "text", text: routine.prompt }, routineTriggerPart(routine)],
    null,
    { optional: true },
  );

  // Advance the schedule from the *scheduled* instant — a missed occurrence
  // fires once and is never backfilled.
  const isOneShot = routine.schedule.frequency === "once";
  if (advance) {
    await advanceSchedule(routine.id, {
      nextRunAt: isOneShot ? null : nextOccurrence(routine, scheduledFor),
      lastRunAt: scheduledFor,
      ...(isOneShot ? { status: "completed" as const } : {}),
    });
  }

  try {
    await send({
      runId: run.id as string,
      userId: routine.userId,
      goal: routine.prompt,
      threadId: routine.threadId,
      ...(routine.agentId ? { agentId: routine.agentId } : {}),
      tz: routine.tz,
      routineId: routine.id,
      // A routine is **unattended** — there is nobody to ask. `queue` never
      // parks: a sensitive call is skipped and recorded as `not_executed`
      // (Phase 4, Q3). `deny` keeps its own behaviour (the call becomes a
      // proposal). Neither opens an approval row.
      approvalMode: routineApprovalMode(routine.approvalMode),
    });
  } catch (error) {
    // The run could not be dispatched (Inngest unreachable). The occurrence
    // is consumed, so book it as a failure — the streak auto-pauses the
    // routine after three tries instead of silently retrying forever.
    console.warn("[routines] could not queue the routine run:", error);
    await handleRoutineOutcome(run.id as string, "failed");
  }

  return "fired";
}

/**
 * Runs a routine right now ("Run now" in the routine sheet).
 *
 * A manual run does not shift the schedule: the next regular occurrence
 * stays where it was. It is queued even when a previous run is still going —
 * the user asked for it explicitly.
 */
export async function runRoutineNow(
  routine: Routine,
  now = new Date(),
  deps: RoutineFireDeps = {},
): Promise<{ runId: string | null; skipped: boolean }> {
  const client = deps.client ?? supabaseAdmin();
  const before = await client
    .from("agent_runs")
    .select("id")
    .eq("routine_id", routine.id)
    .order("created_at", { ascending: false })
    .limit(1);

  const outcome = await fireRoutine(
    routine,
    now,
    {
      advance: false,
      scheduledFor: now.toISOString(),
      allowOverlap: true,
    },
    deps,
  );

  const after = await client
    .from("agent_runs")
    .select("id")
    .eq("routine_id", routine.id)
    .order("created_at", { ascending: false })
    .limit(1);

  const runId = ((after.data ?? []) as Array<{ id?: string }>)[0]?.id ?? null;
  const previousId = ((before.data ?? []) as Array<{ id?: string }>)[0]?.id ?? null;

  return { runId: runId && runId !== previousId ? runId : null, skipped: outcome === "skipped" };
}

/** The next occurrence after the one that just fired. */
function nextOccurrence(routine: Routine, scheduledFor: string): string | null {
  return computeNextRuns(routine.schedule, routine.tz, new Date(scheduledFor), 1)[0] ?? null;
}

/** True when a run for this routine is still queued, running or parked.
 * The client is injectable for tests; the query itself (status IN live
 * statuses) is what decides — a finished run never comes back as live. */
export async function hasLiveRun(
  routineId: string,
  client: ReturnType<typeof supabaseAdmin> = supabaseAdmin(),
): Promise<boolean> {
  const { data } = await client
    .from("agent_runs")
    .select("id")
    .eq("routine_id", routineId)
    .in("status", LIVE_RUN_STATUSES)
    .limit(1);
  return Boolean(data?.length);
}

/**
 * The collaborators of the outcome bookkeeping (injected in the unit tests).
 */
export type RoutineOutcomeDeps = {
  /** The Supabase client (the run row, the routine row, the streak reset). */
  client?: ReturnType<typeof supabaseAdmin>;
  /** The thread writer (the outcome message). */
  insertMessage?: typeof insertMessage;
  /** The failure-streak writer. */
  recordFailure?: typeof recordRoutineFailure;
  /** The schedule advancer (the auto-pause). */
  advance?: typeof advanceRoutine;
  /** The task sync (the single writer's bridge). */
  syncTask?: (input: {
    runId: string;
    phase: "start" | "park" | "resume" | "success" | "failure" | "cancel";
  }) => Promise<unknown>;
  /** The completion card of the task. */
  postCard?: (runId: string) => Promise<void>;
  /** The memory-extraction dispatcher. */
  sendMemory?: (event: { threadId: string; userId: string; messageId: string }) => Promise<void>;
  /** The push sender. */
  push?: typeof sendPush;
  /**
   * The outcome claim (Phase 4, step 5) — it books the outcome once, so a
   * retried bookkeeping step never repeats the message, the streak or the
   * push. Defaults to the `run_events` marker.
   */
  claimOutcome?: (
    runId: string,
    status: string,
    client: ReturnType<typeof supabaseAdmin>,
  ) => Promise<boolean>;
};

/**
 * Keeps a routine occurrence's work task in step with its run (Phase 4,
 * step 2).
 *
 * The run's own status write already syncs the task; this is the safety net
 * for the paths that fail the run outside the graph (a dispatch failure, an
 * exhausted Inngest retry). It goes through the **single writer** — never a
 * direct status update — and it is idempotent: the second call derives the
 * same status and writes nothing.
 */
async function syncRoutineTask(
  runId: string,
  status: string,
  sync: RoutineOutcomeDeps["syncTask"],
): Promise<void> {
  if (status !== "succeeded" && status !== "failed") return;
  const syncTask = sync ?? syncRunTask;
  try {
    await syncTask({
      runId,
      phase: status === "failed" ? "failure" : "success",
    });
  } catch (error) {
    console.warn("[routines] could not sync the routine's task:", error);
  }
}

/**
 * Books the outcome of a routine run: resets the failure streak on success,
 * or counts the failure and auto-pauses after three.
 *
 * The user always learns what happened — the outcome is posted in the thread
 * and pushed to their devices. The booking happens **once**: a retried
 * bookkeeping step finds the marker and stops, so the answer is not posted
 * twice, the streak is not counted twice and **the push is not sent twice**.
 */
export async function handleRoutineOutcome(
  runId: string,
  status: string,
  deps: RoutineOutcomeDeps = {},
): Promise<void> {
  const client = deps.client ?? supabaseAdmin();
  const writeMessage = deps.insertMessage ?? insertMessage;
  const recordFailure = deps.recordFailure ?? recordRoutineFailure;
  const advanceSchedule = deps.advance ?? advanceRoutine;
  const postCard = deps.postCard ?? postTaskCompleteCard;
  const sendMemory = deps.sendMemory ?? defaultSendMemory;
  const push = deps.push ?? sendPush;
  const claim = deps.claimOutcome ?? claimRoutineOutcome;

  // The task follows the run: a failed occurrence leaves a `failed` task row,
  // a successful one a `completed` row. The completion card of the task is
  // posted into the routine thread **once** — the message id is derived from
  // the run id, so a retried outcome updates the same card.
  await syncRoutineTask(runId, status, deps.syncTask);
  await postCard(runId);

  const { data: run } = await client
    .from("agent_runs")
    .select("id, user_id, thread_id, routine_id, result")
    .eq("id", runId)
    .maybeSingle();

  const row = run as {
    user_id: string;
    thread_id: string | null;
    routine_id: string | null;
    result?: { answer?: string; not_executed?: unknown[] } | null;
  } | null;

  if (!row?.routine_id) return;

  const { data: routineRow } = await client
    .from("routines")
    .select("id, user_id, name, thread_id, approval_mode")
    .eq("id", row.routine_id)
    .maybeSingle();

  const routine = routineRow as {
    id: string;
    user_id: string;
    name: string;
    thread_id: string;
    approval_mode: string;
  } | null;

  if (!routine) return;
  const threadId = row.thread_id ?? routine.thread_id;

  // The outcome is booked once: a retry stops here — before the message, the
  // streak and the push.
  if (!(await claim(runId, status, client))) return;

  // What the user is told: the run's summary line and how many items the
  // unattended run proposed but did not execute (Q3).
  const summary = runSummaryLine(row.result);
  const notExecutedCount = notExecutedItems(row.result).length;

  if (status === "succeeded") {
    await client
      .from("routines")
      .update({ consecutive_failures: 0 })
      .eq("id", routine.id);

    const answer = row.result?.answer;
    if (answer) {
      await writeMessage(
        routine.user_id,
        threadId,
        "assistant",
        [{ type: "text", text: routineResultText(routine.name, answer) }],
        null,
        { optional: true },
      );
    }

    // Memory extraction runs like any other conversation — the trigger
    // message itself is skipped by the extractor.
    try {
      await sendMemory({
        threadId,
        userId: routine.user_id,
        messageId: `routine-${routine.id}`,
      });
    } catch (error) {
      console.warn("[routines] could not queue memory extraction:", error);
    }

    await push(routine.user_id, [
      {
        title: routine.name,
        body: routinePushBody(summary, notExecutedCount),
        data: {
          type: "routine",
          routineId: routine.id,
          threadId,
          runId,
          // One tap opens the run — its timeline, its children and the items
          // that were not executed.
          url: routineRunUrl(runId),
        },
      },
    ]);
    return;
  }

  if (status === "failed") {
    const failures = await recordFailure(routine.id);
    const paused = failures >= MAX_CONSECUTIVE_FAILURES;

    await writeMessage(
      routine.user_id,
      threadId,
      "assistant",
      [
        {
          type: "text",
          text: paused
            ? `The ${routine.name} routine failed ${failures} times in a row — it has been paused. Fix it from the Routines screen, then resume it.`
            : `The ${routine.name} routine failed (attempt ${failures} of ${MAX_CONSECUTIVE_FAILURES}). It will try again next time.`,
        },
        routineTriggerPart({ id: routine.id, name: routine.name } as Routine),
      ],
      null,
      { optional: true },
    );

    if (paused) {
      await advanceSchedule(routine.id, {
        nextRunAt: null,
        lastRunAt: new Date().toISOString(),
        status: "paused",
        consecutiveFailures: failures,
      });
    }

    await push(routine.user_id, [
      {
        title: `${routine.name} failed`,
        body: paused ? "The routine has been paused." : "The routine run failed.",
        data: {
          type: "routine",
          routineId: routine.id,
          threadId,
          runId,
          // One tap opens the run — its timeline shows where it stopped.
          url: routineRunUrl(runId),
        },
      },
    ]);
  }
}
