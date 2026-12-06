import { sendPush } from "@/lib/push";
import { supabaseAdmin } from "@/lib/supabase/server";

/** Notify the owner for top-level, non-routine agent tasks. */
export async function notifyRunOutcome(input: {
  runId: string;
  userId: string;
  status: "succeeded" | "failed";
  result?: string;
}): Promise<void> {
  const { data: run, error } = await supabaseAdmin()
    .from("agent_runs")
    .select("goal, thread_id, routine_id, parent_run_id, error")
    .eq("id", input.runId)
    .eq("user_id", input.userId)
    .maybeSingle();

  if (error || !run || run.routine_id || run.parent_run_id) return;

  const succeeded = input.status === "succeeded";
  const detail = succeeded
    ? input.result?.trim() || String(run.goal ?? "")
    : String(run.error ?? "The agent task failed.");

  try {
    await sendPush(input.userId, [{
      title: succeeded ? "Agent task complete" : "Agent task failed",
      body: detail.slice(0, 160),
      data: {
        type: "agent-run",
        runId: input.runId,
        ...(run.thread_id ? { threadId: run.thread_id } : {}),
        url: `/run?id=${input.runId}`,
      },
    }]);
  } catch (pushError) {
    // Notification delivery is best-effort and must not change the run result.
    console.warn("[agent/notifications] could not send run outcome push:", pushError);
  }
}

/** Resolve the owner for exhausted Inngest retries and notify after failure. */
export async function notifyFailedRun(runId: string): Promise<void> {
  const { data: run } = await supabaseAdmin()
    .from("agent_runs")
    .select("user_id")
    .eq("id", runId)
    .maybeSingle();
  if (run?.user_id) {
    await notifyRunOutcome({ runId, userId: run.user_id, status: "failed" });
  }
}

/**
 * One push for the whole batch the lead raised (Phase 3B) — never one per
 * item: the user gets a single "review these actions" notification and the
 * inbox shows one card. Best-effort like every other notification.
 */
export async function notifyBatchApproval(input: {
  userId: string;
  runId: string;
  batchId: string;
  /** How many items need a decision (flagged items are not included). */
  items: number;
  flagged?: number;
}): Promise<void> {
  await notifyBatch(input, {
    title:
      input.items === 1
        ? "1 action needs your approval"
        : `${input.items} actions need your approval`,
    body:
      input.flagged && input.flagged > 0
        ? `The agent wants to run ${input.items} sensitive call${input.items === 1 ? "" : "s"}; ${input.flagged} more were flagged for review.`
        : `The agent wants to run ${input.items} sensitive call${input.items === 1 ? "" : "s"}. They stay parked until you decide.`,
  });
}

/**
 * One push for the **Review Files** card (Phase 5A, step 4).
 *
 * The same shape as the action batch — one push for the whole batch, never
 * one per file — with the words the user expects: the files are temporary
 * until they are kept.
 */
export async function notifyReviewFiles(input: {
  userId: string;
  runId: string;
  batchId: string;
  /** How many files need a decision. */
  items: number;
}): Promise<void> {
  await notifyBatch(input, {
    title:
      input.items === 1
        ? "1 file needs your review"
        : `${input.items} files need your review`,
    body:
      input.items === 1
        ? "The agent wrote a file. Keep it or discard it — discarded files are deleted."
        : `The agent wrote ${input.items} files. Keep them or discard them — discarded files are deleted.`,
  });
}

/** The shared push of a decision batch. */
async function notifyBatch(
  input: { userId: string; runId: string; batchId: string },
  message: { title: string; body: string },
): Promise<void> {
  try {
    await sendPush(input.userId, [
      {
        title: message.title,
        body: message.body,
        data: {
          type: "approval-batch",
          batchId: input.batchId,
          runId: input.runId,
          // The app opens the run screen on a tap — the batch card lives
          // there, next to the run's timeline.
          url: `/run?id=${input.runId}`,
        },
      },
    ]);
  } catch (error) {
    // Notification delivery is best-effort and must not change the run result.
    console.warn("[agent/notifications] could not send batch approval push:", error);
  }
}
