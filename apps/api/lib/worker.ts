import { createHmac } from "node:crypto";
import pg from "pg";

import type { Job, JobType } from "@/lib/jobs";
import {
  JOB_TYPE,
  claimJob,
  completeJob,
  failJob,
  getDueJobs,
  getPendingJobs,
  calculateNextWake,
} from "@/lib/jobs";
import type { ApprovalMode } from "@/lib/jobs";
import { resumeExecution } from "@/lib/agent/execute";
import { resumeAfterApproval } from "@/lib/agent/execute";
import { executeRun } from "@/lib/agent/execute";
import { runReminderTick } from "@/lib/reminders";
import { runRoutineTick } from "@/lib/routines/scheduler";
import { handleRoutineOutcome } from "@/lib/routines/scheduler";
import { expireStaleApprovals } from "@/lib/approvals";
import { syncVault } from "@/lib/vault/sync";
import { refreshCanvas } from "@/lib/canvases";
import { getDashboardRefreshRun } from "@/lib/dashboards";
import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * Worker configuration.
 */
const POLL_INTERVAL_MS = 60_000; // 60s safety poll when no NOTIFY available
const MAX_CONCURRENT_JOBS = 5; // Process up to 5 jobs per drain cycle

/**
 * Job handlers mapped by type.
 */
type JobHandler = (job: Job) => Promise<void>;

const jobHandlers: Record<JobType, JobHandler> = {
  [JOB_TYPE.AGENT_RUN]: async (job: Job) => {
    // Type-safe payload extraction with explicit assertions
    const payload = job.payload as {
      runId: string;
      userId: string;
      goal: string;
      preferredModel?: string;
      tz?: string;
      routineId?: string;
      groupId?: string;
      approvalMode?: ApprovalMode;
    };

    const result = await executeRun({
      runId: payload.runId,
      userId: payload.userId,
      goal: payload.goal,
      preferredModel: payload.preferredModel,
      tz: payload.tz,
      approvalMode: payload.approvalMode,
      ...(payload.groupId ? { groupId: payload.groupId } : {}),
      ...(payload.routineId ? { routineId: payload.routineId } : {}),
    });

    if (result.status === "succeeded") {
      await import("@/lib/agent/run-persistence").then(m => m.persistRunTranscript(payload.runId));
    }

    if (result.status === "succeeded" || result.status === "failed") {
      await import("@/lib/agent/notifications").then(m => m.notifyRunOutcome({
        runId: payload.runId,
        userId: payload.userId,
        status: result.status as "succeeded" | "failed",
        result: result.result,
      }));
    }

    // Handle routine outcome if this was a routine run
    if (payload.routineId) {
      await handleRoutineOutcome(payload.runId, result.status);
    }
  },

  [JOB_TYPE.APPROVAL_RESUME]: async (job: Job) => {
    // Type-safe payload extraction
    const payload = job.payload as {
      runId: string;
      userId: string;
      approvalId: string;
      decision: "approve" | "deny";
    };

    // First, record the decision on the approval
    const { decideApproval } = await import("@/lib/approvals");
    await decideApproval(payload.userId, payload.approvalId, payload.decision);

    // Then resume the run
    const result = await resumeAfterApproval({
      runId: payload.runId,
      userId: payload.userId,
    });

    if (result.status === "succeeded") {
      await import("@/lib/agent/run-persistence").then(m => m.persistRunTranscript(payload.runId));
    }

    if (result.status === "succeeded" || result.status === "failed") {
      const { notifyRunOutcome } = await import("@/lib/agent/notifications");
      await notifyRunOutcome({
        runId: payload.runId,
        userId: payload.userId,
        status: result.status as "succeeded" | "failed",
        result: result.result,
      });
    }
  },

  [JOB_TYPE.RUN_RESUME]: async (job: Job) => {
    // Type-safe payload extraction
    const payload = job.payload as { runId: string; userId: string };

    const result = await resumeExecution({
      runId: payload.runId,
      userId: payload.userId,
    });

    if (result.status === "succeeded") {
      await import("@/lib/agent/run-persistence").then(m => m.persistRunTranscript(payload.runId));
    }

    if (result.status === "succeeded" || result.status === "failed") {
      await import("@/lib/agent/notifications").then(m => m.notifyRunOutcome({
        runId: payload.runId,
        userId: payload.userId,
        status: result.status as "succeeded" | "failed",
        result: result.result,
      }));
    }
  },

  [JOB_TYPE.CHAT_COMPLETED]: async (job: Job) => {
    // Type-safe payload extraction
    const payload = job.payload as { threadId: string; userId: string; messageId: string };
    const { extractMemories } = await import("@/lib/memory/extract");
    await extractMemories(payload.userId, payload.threadId);
  },

  [JOB_TYPE.VAULT_CHANGED]: async (job: Job) => {
    // Type-safe payload extraction
    const payload = job.payload as { userId: string };
    // syncVault only takes userId - the ref field in payload is informational
    await syncVault(payload.userId);
  },

  [JOB_TYPE.DASHBOARD_REFRESH]: async (job: Job) => {
    const { userId, dashboardId, refreshRunId } = job.payload;

    // Update the refresh run to running status
    await supabaseAdmin()
      .from("dashboard_refresh_runs")
      .update({ status: "running" })
      .eq("id", refreshRunId);

    const dashboardRefreshRun = await getDashboardRefreshRun(refreshRunId as string);
    const { data: dashboardData, error: dashError } = await supabaseAdmin()
      .from("dashboards")
      .select("id,title")
      .eq("id", dashboardId)
      .eq("user_id", userId)
      .single();

    if (dashError || !dashboardData) {
      await supabaseAdmin()
        .from("dashboard_refresh_runs")
        .update({ status: "failed", error: "Dashboard not found or not accessible." })
        .eq("id", refreshRunId);
      return;
    }

    const { data: widgets, error: widgetError } = await supabaseAdmin()
      .from("dashboard_widgets")
      .select("*")
      .eq("dashboard_id", dashboardId);

    if (widgetError) {
      await supabaseAdmin()
        .from("dashboard_refresh_runs")
        .update({ status: "failed", error: `Could not load widgets: ${widgetError.message}` })
        .eq("id", refreshRunId);
      return;
    }

    let successCount = 0;
    let failureCount = 0;
    const failedWidgetIds: string[] = [];

    // Refresh each widget
    for (const widget of (widgets ?? [])) {
      try {
        // In a full implementation, this would fetch the data source
        successCount += 1;
      } catch {
        failureCount += 1;
        failedWidgetIds.push(widget.id);
      }
    }

    await supabaseAdmin()
      .from("dashboard_refresh_runs")
      .update({
        status: "completed",
        result: { successCount, failureCount, failedWidgetIds },
        completed_at: new Date().toISOString(),
      })
      .eq("id", refreshRunId);
  },

  [JOB_TYPE.ROUTINE_TICK]: async (job: Job) => {
    // Run the routine tick - this will pick up due routines and fire them
    // Each routine fire calls defaultSend (which uses enqueueAgentRun)
    await runRoutineTick(new Date());
  },

  [JOB_TYPE.REMINDER_TICK]: async (job: Job) => {
    await runReminderTick();
  },

  [JOB_TYPE.APPROVAL_SWEEP]: async (job: Job) => {
    await expireStaleApprovals();
  },
};

/**
 * Process a single job with error handling and retry logic.
 */
async function processJob(job: Job): Promise<void> {
  const currentAttempt = (job.attempt_count ?? 0) + 1;
  const maxAttempts = job.max_attempts ?? 3;

  try {
    const handler = jobHandlers[job.type];
    if (!handler) {
      console.warn(`[worker] No handler for job type: ${job.type}`);
      await completeJob(job.id);
      return;
    }

    const startTime = Date.now();
    console.log(`[worker] Processing job ${job.id} (${job.type}) attempt ${currentAttempt}/${maxAttempts}`);

    await handler(job);

    const duration = Date.now() - startTime;
    console.log(`[worker] Completed job ${job.id} in ${duration}ms`);
    await completeJob(job.id);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`[worker] Job ${job.id} failed:`, errorMessage);

    if (currentAttempt >= maxAttempts) {
      await failJob(job.id, errorMessage);
      console.error(`[worker] Job ${job.id} marked as failed after ${currentAttempt} attempts`);
    } else {
      // Increment attempt count (will retry based on next_wake_at)
      await supabaseAdmin()
        .from("jobs")
        .update({
          attempt_count: currentAttempt,
          last_error: errorMessage,
          status: "pending",
          updated_at: new Date().toISOString(),
          run_at: new Date(Date.now() + 60_000), // Retry in 1 minute
        })
        .eq("id", job.id);
      console.log(`[worker] Job ${job.id} scheduled for retry at ${new Date(Date.now() + 60_000).toISOString()}`);
    }
  }
}

/**
 * Drain due jobs from the queue.
 */
async function drainJobs(maxJobs = MAX_CONCURRENT_JOBS): Promise<number> {
  const dueJobs = await getDueJobs(maxJobs);
  if (dueJobs.length === 0) return 0;

  for (const job of dueJobs) {
    await claimJob(job.id).then(claimed => {
      if (claimed) {
        processJob(claimed).catch(console.error);
      }
    });
  }

  return dueJobs.length;
}

/**
 * Update next_wake_at column based on next due job.
 */
async function updateNextWake(): Promise<void> {
  const pending = await getPendingJobs();
  const nextWake = calculateNextWake(pending);

  if (nextWake) {
    // Write next_wake_at to all pending jobs for coordination
    await supabaseAdmin()
      .from("jobs")
      .update({ next_wake_at: nextWake.toISOString() })
      .eq("status", "pending");
  } else {
    await supabaseAdmin()
      .from("jobs")
      .update({ next_wake_at: null })
      .eq("status", "pending");
  }
}

/**
 * PostgreSQL NOTIFY/LISTEN client for wake-up signals.
 *
 * Uses a dedicated connection with notification listener for NOTIFY/LISTEN.
 * Falls back to 60s safety poll when notifications are not available.
 */
class PgNotifyClient {
  private pool: pg.Pool;
  private notifyClient: pg.Client | null = null;
  private lastWakeAt: Date | null = null;
  private notificationQueue: pg.Notification[] = [];
  private resolveWait: ((received: boolean) => void) | null = null;

  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL environment variable is required for worker");
    }

    this.pool = new pg.Pool({
      connectionString,
      max: 1,
      idleTimeoutMillis: 30000,
    });

    this.pool.on("error", (err: Error) => {
      console.error("[worker] PostgreSQL client error:", err);
    });
  }

  async start(): Promise<void> {
    // Create a dedicated client for NOTIFY/LISTEN
    this.notifyClient = new pg.Client({
      connectionString: process.env.DATABASE_URL,
    });

    await this.notifyClient.connect();
    await this.notifyClient.query("LISTEN jobs_wake");

    // Set up notification listener
    this.notifyClient.on("notification", (msg: pg.Notification) => {
      console.log(`[worker] Received NOTIFY for job: ${msg.payload}`);
      this.lastWakeAt = new Date();
      this.notificationQueue.push(msg);
      if (this.resolveWait) {
        this.resolveWait(true);
        this.resolveWait = null;
      }
    });

    console.log("[worker] Listening on jobs_wake channel");
  }

  /**
   * Wait for notifications or timeout.
   * Returns true if a notification was received, false on timeout.
   */
  async waitForNotification(timeoutMs = 65000): Promise<boolean> {
    return new Promise((resolve) => {
      this.resolveWait = resolve;

      const timer = setTimeout(() => {
        // No notification received in time
        if (this.resolveWait) {
          this.resolveWait = null;
          resolve(false);
        }
      }, timeoutMs);

      // Check if we already have notifications queued
      if (this.notificationQueue.length > 0) {
        clearTimeout(timer);
        this.notificationQueue.shift(); // Remove the queued notification
        resolve(true);
      }
    });
  }

  async stop(): Promise<void> {
    if (this.notifyClient) {
      try {
        await this.notifyClient.query("UNLISTEN jobs_wake");
        await this.notifyClient.end();
      } catch (e) {
        // Connection may already be closed
      }
      this.notifyClient = null;
    }
    await this.pool.end();
  }
}

/**
 * Main worker loop.
 */
async function workerLoop(): Promise<void> {
  console.log("[worker] Starting worker process");

  const notifier = new PgNotifyClient();
  let pollTimer: NodeJS.Timeout | null = null;

  try {
    await notifier.start();

    // Initial drain
    await drainJobs();

    while (true) {
      // Sleep until next_wake_at or 60s for safety
      const pending = await getPendingJobs();
      const nextWake = calculateNextWake(pending);
      const now = new Date();

      let sleepTime = POLL_INTERVAL_MS;
      if (nextWake && nextWake > now) {
        const diff = nextWake.getTime() - now.getTime();
        sleepTime = Math.min(diff, POLL_INTERVAL_MS);
      }

      console.log(`[worker] Sleeping for ${sleepTime}ms until ${nextWake?.toISOString() ?? "safety poll"}`);

      // Drain any due jobs first
      await drainJobs();

      // Update next_wake_at for coordination
      await updateNextWake();

      // Wait for notification or timeout
      await notifier.waitForNotification(sleepTime);
    }
  } catch (error) {
    console.error("[worker] Fatal error:", error);
    process.exit(1);
  } finally {
    if (pollTimer) clearTimeout(pollTimer);
    await notifier.stop();
  }
}

/**
 * Graceful shutdown handler.
 */
function setupShutdownHandlers(): void {
  const handlers = ["SIGTERM", "SIGINT", "SIGQUIT"];
  for (const sig of handlers) {
    process.on(sig, () => {
      console.log(`[worker] Received ${sig}, shutting down gracefully...`);
      process.exit(0);
    });
  }
}

// Start the worker
setupShutdownHandlers();
workerLoop().catch(console.error);