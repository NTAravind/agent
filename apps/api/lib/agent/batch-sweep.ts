import { inngest } from "@/lib/inngest/client";
import { approvalDecided } from "@/lib/inngest/events";
import {
  summarizeBatch,
  supabaseApprovalBatchStore,
  supabaseBatchDecisionStore,
  type ApprovalBatchStore,
  type BatchApprovalRow,
} from "@/lib/agent/approval-batch";
import { claimParkedRunForResume } from "@/lib/agent/runs";
import { supabaseAdmin } from "@/lib/supabase/server";
import {
  purgeExpiredWorkspaceFiles,
  type WorkspacePurgeResult,
} from "@/lib/workspace/service";

/**
 * The batch expiry sweep (follow-up step 2).
 *
 * A batch nobody decides within its 24 h TTL must not leave the parent
 * parked forever. **One cron** (`approval-sweep`, every 5 minutes) walks the
 * runs still parked in `awaiting_approval`, and for each one:
 *
 * - reads the run's batches (`findRunBatches` — non-batch runs have none and
 *   are skipped, so Phase 2 single approvals keep their own TTL rules);
 * - skips it while **any** of its batches still has an item pending
 *   **within** its TTL — a partially decided, unexpired batch is untouched,
 *   and a run that waits on two batches (the action batch and the Review
 *   Files batch of Phase 5A) is never resumed while one of them is open;
 * - otherwise the batches are decided on paper (an item past its TTL counts
 *   `expired`, which is a denial): it **expires whatever is still pending**
 *   (one conditional write — `status = 'pending'` only), **claims** the run
 *   (`awaiting_approval → running`, atomically) and resumes it through the
 *   same `approval/decided` event the decision endpoint sends.
 *
 * The same tick also **purges the expired workspace files** (Phase 5A,
 * step 4): every `temp` / `pending_review` file whose TTL passed is thrown
 * away — the row is marked `discarded` first, the object removed second, so
 * a crash in between never leaves a visible row pointing at a missing
 * object. The purge is idempotent: a file that is already discarded is never
 * touched again.
 *
 * Idempotence: a second tick finds the run no longer parked (the claim
 * moved it on) and does nothing; the conditional expire write cannot
 * re-decide a row; the claim refuses a run anything else already resumed,
 * cancelled or paused. Expired items count as denied — merge reports them
 * as `skipped` through the ordinary `roundDecisionReport`.
 */

/** One run the sweep considers: parked and owned by a user. */
export type SweepRun = { id: string; user_id: string };

/** The injectable side effects (tests supply all of them). */
export type ApprovalSweepDeps = {
  /** Runs currently parked awaiting an approval decision. */
  listParkedRuns?: () => Promise<SweepRun[]>;
  /** The run's batch rows (default: Supabase, batch rows only). */
  store?: ApprovalBatchStore;
  /** Durably closes still-pending rows of a decided batch (default: Supabase). */
  expirePending?: (ids: string[], now: Date) => Promise<void>;
  /** `awaiting_approval → running`, exactly once (default: Supabase). */
  claimRun?: (runId: string) => Promise<boolean>;
  /** Sends the resume event (default: Inngest `approval/decided`). */
  sendResume?: (input: {
    runId: string;
    userId: string;
    approvalId: string;
    decision: "approve" | "deny";
  }) => Promise<void>;
  /**
   * Throws away the expired workspace files (Phase 5A, step 4). Default:
   * the workspace service. A failure never stops the sweep.
   */
  purgeFiles?: () => Promise<WorkspacePurgeResult>;
  now?: Date;
};

export type ApprovalSweepResult = {
  /** Parked runs looked at. */
  scanned: number;
  /** Runs whose batch was decided and therefore resumed. */
  resumed: number;
  /** Runs left alone: no batch, or a batch still open within its TTL. */
  skipped: number;
  /** Pending rows written `expired` on close. */
  expired: number;
  /** The expired workspace files the sweep threw away. */
  purgedFiles: number;
};

const DEFAULT_LIST_LIMIT = 200;

async function listParkedRunsDefault(): Promise<SweepRun[]> {
  const { data, error } = await supabaseAdmin()
    .from("agent_runs")
    .select("id, user_id")
    .eq("status", "awaiting_approval")
    .order("created_at", { ascending: true })
    .limit(DEFAULT_LIST_LIMIT);
  if (error) throw new Error(`Could not list parked runs: ${error.message}`);
  return (data ?? []) as SweepRun[];
}

/** The default resume: the exact `approval/decided` path the POST uses. */
async function sendResumeDefault(input: {
  runId: string;
  userId: string;
  approvalId: string;
  decision: "approve" | "deny";
}): Promise<void> {
  await inngest.send(
    approvalDecided.create({
      approvalId: input.approvalId,
      runId: input.runId,
      userId: input.userId,
      decision: input.decision,
    }),
  );
}

/**
 * The batches of one run, oldest first — every batch it carries.
 *
 * A run may carry two: the action batch of a delegated round and the Review
 * Files batch of Phase 5A. The sweep needs both, so it never decides one
 * while the other waits for a human.
 */
async function batchesOfRun(
  store: ApprovalBatchStore,
  runId: string,
): Promise<BatchApprovalRow[][]> {
  const all = (await store.findRunBatches?.(runId)) ?? (await store.findRunBatch(runId));
  const groups = new Map<string, BatchApprovalRow[]>();
  for (const row of all) {
    const key = row.batch_id ?? "";
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}

/**
 * One sweep tick. Safe to run repeatedly and concurrently with a human
 * decision: every write is conditional and the run claim is atomic, so a
 * batch resumes exactly once no matter which path closed it first.
 */
export async function runApprovalSweep(
  deps: ApprovalSweepDeps = {},
): Promise<ApprovalSweepResult> {
  const listParkedRuns = deps.listParkedRuns ?? listParkedRunsDefault;
  const store = deps.store ?? supabaseApprovalBatchStore;
  const expirePending =
    deps.expirePending ??
    ((ids: string[], now: Date) =>
      supabaseBatchDecisionStore.writeDecisions(
        ids.map((id) => ({ id, status: "expired" as const })),
        now,
      ));
  const claimRun = deps.claimRun ?? claimParkedRunForResume;
  const sendResume = deps.sendResume ?? sendResumeDefault;
  const purgeFiles = deps.purgeFiles ?? (() => purgeExpiredWorkspaceFiles());
  const now = deps.now ?? new Date();

  const result: ApprovalSweepResult = {
    scanned: 0,
    resumed: 0,
    skipped: 0,
    expired: 0,
    purgedFiles: 0,
  };

  // The expired workspace files (Phase 5A): the same tick, the same cron.
  // Best-effort — a storage failure must never stop the approval sweep.
  try {
    const purged = await purgeFiles();
    result.purgedFiles = purged.discarded;
  } catch (error) {
    console.warn(
      "[batch-sweep] could not purge the expired workspace files:",
      error instanceof Error ? error.message : String(error),
    );
  }

  const runs = await listParkedRuns();
  result.scanned = runs.length;

  for (const run of runs) {
    const batches = await batchesOfRun(store, run.id);
    if (batches.length === 0) {
      // Not a batch-parked run (a Phase 2 single approval, or a run parked
      // for its own reasons): this sweep does not touch it.
      result.skipped += 1;
      continue;
    }

    const rows = batches.flat();
    const summaries = batches.map((batch) => summarizeBatch(batch, now));
    if (summaries.some((summary) => !summary.decided)) {
      // Some batch still has an unflagged item pending within its TTL — a
      // human may still be deciding. Leave the whole run parked.
      result.skipped += 1;
      continue;
    }

    // Decided on paper: close them durably. Only rows still `pending` move
    // (TTL-past items and leftover flagged items), so an already-closed
    // batch re-ticks as a no-op.
    const pending = rows.filter((row) => row.status === "pending");
    if (pending.length > 0) {
      await expirePending(
        pending.map((row) => row.id),
        now,
      );
      result.expired += pending.length;
    }

    // Claim the run before sending anything: whoever flips
    // awaiting_approval → running first owns the resume, so a double tick —
    // or a decision that landed in the same second — resumes once.
    const claimed = await claimRun(run.id);
    if (!claimed) continue;

    const first = rows.find((row) => row.status === "approved") ?? rows[0];
    await sendResume({
      runId: run.id,
      userId: run.user_id,
      approvalId: first.id,
      decision: first.status === "approved" ? "approve" : "deny",
    });
    result.resumed += 1;
  }

  return result;
}

/** Rows shaped the way the sweep reads them (re-exported for tests). */
export type SweepBatchRow = BatchApprovalRow;
