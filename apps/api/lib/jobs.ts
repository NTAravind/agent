import { randomUUID } from "node:crypto";

import { supabaseAdmin } from "@/lib/supabase/server";
import type { ApprovalMode } from "@/lib/agent/dispatch";

/**
 * Job type constants matching the jobs table check constraint.
 */
export const JOB_TYPE = {
  AGENT_RUN: "agent_run",
  APPROVAL_RESUME: "approval_resume",
  RUN_RESUME: "run_resume",
  CHAT_COMPLETED: "chat_completed",
  VAULT_CHANGED: "vault_changed",
  DASHBOARD_REFRESH: "dashboard_refresh",
  ROUTINE_TICK: "routine_tick",
  REMINDER_TICK: "reminder_tick",
  APPROVAL_SWEEP: "approval_sweep",
} as const;

export type JobType = (typeof JOB_TYPE)[keyof typeof JOB_TYPE];

// Re-export ApprovalMode for job payloads
export type { ApprovalMode };

/**
 * Enqueue functions for each job type.
 * These replace the previous Inngest send() calls throughout the codebase.
 */

export async function enqueueAgentRun(input: {
  runId: string;
  userId: string;
  agentId?: string;
  goal: string;
  threadId?: string;
  preferredModel?: string;
  tz?: string;
  routineId?: string;
  groupId?: string;
  approvalMode?: ApprovalMode;
}): Promise<{ jobId: string }> {
  const runAt = new Date();
  const { data, error } = await supabaseAdmin().rpc("enqueue_job", {
    p_type: JOB_TYPE.AGENT_RUN,
    p_payload: {
      runId: input.runId,
      userId: input.userId,
      agentId: input.agentId,
      goal: input.goal,
      threadId: input.threadId,
      preferredModel: input.preferredModel,
      tz: input.tz,
      routineId: input.routineId,
      groupId: input.groupId,
      approvalMode: input.approvalMode,
    },
    p_user_id: input.userId,
    p_run_at: runAt,
    p_unique_key: `agent_run:${input.runId}`,
    p_run_id: input.runId,
  });

  if (error) {
    throw new Error(`Could not enqueue agent run: ${error.message}`);
  }

  return { jobId: data };
}

export async function enqueueApprovalResume(input: {
  approvalId: string;
  runId: string;
  userId: string;
  decision: "approve" | "deny";
}): Promise<{ jobId: string }> {
  const runAt = new Date();
  const { data, error } = await supabaseAdmin().rpc("enqueue_job", {
    p_type: JOB_TYPE.APPROVAL_RESUME,
    p_payload: {
      approvalId: input.approvalId,
      runId: input.runId,
      userId: input.userId,
      decision: input.decision,
    },
    p_user_id: input.userId,
    p_run_at: runAt,
    p_unique_key: `approval_resume:${input.runId}:${input.approvalId}`,
    p_run_id: input.runId,
  });

  if (error) {
    throw new Error(`Could not enqueue approval resume: ${error.message}`);
  }

  return { jobId: data };
}

export async function enqueueRunResume(input: {
  runId: string;
  userId: string;
}): Promise<{ jobId: string }> {
  const runAt = new Date();
  const { data, error } = await supabaseAdmin().rpc("enqueue_job", {
    p_type: JOB_TYPE.RUN_RESUME,
    p_payload: {
      runId: input.runId,
      userId: input.userId,
    },
    p_user_id: input.userId,
    p_run_at: runAt,
    p_unique_key: `run_resume:${input.runId}:${Date.now()}`,
    p_run_id: input.runId,
  });

  if (error) {
    throw new Error(`Could not enqueue run resume: ${error.message}`);
  }

  return { jobId: data };
}

export async function enqueueChatCompleted(input: {
  threadId: string;
  userId: string;
  messageId: string;
}): Promise<{ jobId: string }> {
  const runAt = new Date();
  const { data, error } = await supabaseAdmin().rpc("enqueue_job", {
    p_type: JOB_TYPE.CHAT_COMPLETED,
    p_payload: {
      threadId: input.threadId,
      userId: input.userId,
      messageId: input.messageId,
    },
    p_user_id: input.userId,
    p_run_at: runAt,
    p_unique_key: `chat_completed:${input.threadId}:${input.messageId}`,
  });

  if (error) {
    throw new Error(`Could not enqueue chat completed: ${error.message}`);
  }

  return { jobId: data };
}

export async function enqueueVaultChanged(input: {
  userId: string;
  ref?: string;
}): Promise<{ jobId: string }> {
  const runAt = new Date();
  const { data, error } = await supabaseAdmin().rpc("enqueue_job", {
    p_type: JOB_TYPE.VAULT_CHANGED,
    p_payload: {
      userId: input.userId,
      ref: input.ref,
    },
    p_user_id: input.userId,
    p_run_at: runAt,
    p_unique_key: `vault_changed:${input.userId}:${input.ref ?? "default"}:${Date.now()}`,
  });

  if (error) {
    throw new Error(`Could not enqueue vault changed: ${error.message}`);
  }

  return { jobId: data };
}

export async function enqueueDashboardRefresh(input: {
  userId: string;
  dashboardId: string;
  refreshRunId: string;
}): Promise<{ jobId: string }> {
  const runAt = new Date();
  const { data, error } = await supabaseAdmin().rpc("enqueue_job", {
    p_type: JOB_TYPE.DASHBOARD_REFRESH,
    p_payload: {
      userId: input.userId,
      dashboardId: input.dashboardId,
      refreshRunId: input.refreshRunId,
    },
    p_user_id: input.userId,
    p_run_at: runAt,
    p_unique_key: `dashboard_refresh:${input.dashboardId}:${input.refreshRunId}`,
  });

  if (error) {
    throw new Error(`Could not enqueue dashboard refresh: ${error.message}`);
  }

  return { jobId: data };
}

/**
 * Enqueue a cron-style job (for scheduled tasks like reminder tick, routine tick, approval sweep).
 * Uses a fixed run_at in the past so it's immediately due.
 */
export async function enqueueDueJob(input: {
  type: JobType;
  payload?: Record<string, unknown>;
  userId?: string;
  runId?: string;
  uniqueKey?: string;
}): Promise<{ jobId: string }> {
  const runAt = new Date(Date.now() - 1000); // Due immediately
  const { data, error } = await supabaseAdmin().rpc("enqueue_job", {
    p_type: input.type,
    p_payload: input.payload ?? {},
    p_user_id: input.userId ?? null,
    p_run_at: runAt,
    p_unique_key: input.uniqueKey ?? null,
    p_run_id: input.runId ?? null,
  });

  if (error) {
    throw new Error(`Could not enqueue job: ${error.message}`);
  }

  return { jobId: data };
}

/**
 * Job row type for the worker.
 */
export type Job = {
  id: string;
  type: JobType;
  payload: Record<string, unknown>;
  user_id: string | null;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  run_at: string;
  created_at: string;
  updated_at: string;
  attempt_count: number;
  max_attempts: number;
  last_error: string | null;
  unique_key: string | null;
  next_wake_at: string | null;
  run_id: string | null;
};

/**
 * Claim a job for execution by setting its status to 'running'.
 * Uses optimistic locking via unique constraint on id + status='pending'.
 */
export async function claimJob(jobId: string): Promise<Job | null> {
  const { data, error } = await supabaseAdmin()
    .from("jobs" as const)
    .update({ status: "running" })
    .eq("id", jobId)
    .eq("status", "pending")
    .select("*")
    .single();

  if (error) {
    // Job was already claimed or doesn't exist
    if (error.code === "PGRST116" || error.code === "23505") {
      return null;
    }
    throw new Error(`Could not claim job: ${error.message}`);
  }

  return data as Job | null;
}

/**
 * Mark a job as completed with an optional result.
 */
export async function completeJob(jobId: string, result?: Record<string, unknown>): Promise<void> {
  await supabaseAdmin()
    .from("jobs" as const)
    .update({
      status: "completed",
      updated_at: new Date().toISOString(),
      ...(result ? { result } : {}),
    })
    .eq("id", jobId);
}

/**
 * Mark a job as failed with an error message.
 */
export async function failJob(jobId: string, error: string): Promise<void> {
  const { error: updateError } = await supabaseAdmin()
    .from("jobs" as const)
    .update({
      status: "failed",
      last_error: error,
      attempt_count: 1,
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId);

  // Don't throw - just log
  if (updateError) {
    console.warn(`[jobs] Could not update job ${jobId}:`, updateError.message);
  }
}

/**
 * Get the next due jobs (pending jobs where run_at <= now).
 * Returns at most limit jobs, ordered by run_at.
 */
export async function getDueJobs(limit = 10): Promise<Job[]> {
  const { data, error } = await supabaseAdmin()
    .from("jobs" as const)
    .select("*")
    .eq("status", "pending")
    .lte("run_at", new Date().toISOString())
    .order("run_at", { ascending: true })
    .limit(limit);

  if (error) {
    throw new Error(`Could not get due jobs: ${error.message}`);
  }

  return (data ?? []) as Job[];
}

/**
 * Get all pending jobs (for calculating next_wake_at).
 */
export async function getPendingJobs(): Promise<Job[]> {
  const { data, error } = await supabaseAdmin()
    .from("jobs" as const)
    .select("*")
    .eq("status", "pending")
    .order("run_at", { ascending: true });

  if (error) {
    throw new Error(`Could not get pending jobs: ${error.message}`);
  }

  return (data ?? []) as Job[];
}

/**
 * Calculate the next wake time from pending jobs.
 * Returns null if no pending jobs remain.
 */
export function calculateNextWake(jobs: Job[]): Date | null {
  if (jobs.length === 0) return null;
  const nextJob = jobs[0];
  return new Date(nextJob.run_at);
}

/**
 * Delete a job (mark as cancelled or remove).
 */
export async function deleteJob(jobId: string): Promise<void> {
  await supabaseAdmin().from("jobs").delete().eq("id", jobId);
}

/**
 * Reset a job back to pending for retry.
 */
export async function resetJob(jobId: string): Promise<void> {
  await supabaseAdmin()
    .from("jobs" as const)
    .update({
      status: "pending",
      attempt_count: 0,
      last_error: null,
      run_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId);
}