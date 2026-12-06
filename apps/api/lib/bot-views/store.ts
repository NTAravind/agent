import { APPROVAL_COLUMNS } from "@/lib/approvals";
import { supabaseAdmin } from "@/lib/supabase/server";
import { WORK_TASK_COLUMNS } from "@/lib/work-tasks/store";
import type { WorkTaskRow } from "@/lib/work-tasks/types";
import type {
  BotViewAgent,
  BotViewApproval,
  BotViewEvent,
  BotViewRun,
  BotViewStore,
} from "@/lib/bot-views/types";

/**
 * The Supabase-backed storage of the Bot views (Phase 6A).
 *
 * Every read filters on `user_id` — the service role bypasses RLS, so the
 * filter is the **only** thing that keeps one account's rows away from
 * another. A row of another account is simply never selected, and a request
 * for it answers 404 (never 403 — the caller learns nothing about it).
 */

const RUN_COLUMNS =
  "id, user_id, agent_id, work_task_id, parent_run_id, status, goal, result, created_at, finished_at";

const EVENT_COLUMNS = "id, run_id, type, payload, created_at";

export const supabaseBotViewStore: BotViewStore = {
  async listTasks({ userId, agentId, status, rootOnly, limit, offset }) {
    let query = supabaseAdmin()
      .from("work_tasks")
      .select(WORK_TASK_COLUMNS)
      .eq("user_id", userId);
    if (agentId) query = query.eq("agent_id", agentId);
    if (status) query = query.eq("status", status);
    if (rootOnly) query = query.is("root_task_id", null);

    // One row more than the page needs: the extra row is what tells the
    // caller that another page follows.
    const { data, error } = await query
      .order("created_at", { ascending: false })
      .range(offset, offset + limit);
    if (error) {
      throw new Error(`Could not list the work tasks: ${error.message}`);
    }
    return (data ?? []) as WorkTaskRow[];
  },

  async getTask(taskId, userId) {
    const { data } = await supabaseAdmin()
      .from("work_tasks")
      .select(WORK_TASK_COLUMNS)
      .eq("id", taskId)
      .eq("user_id", userId)
      .maybeSingle();
    return (data as WorkTaskRow | null) ?? null;
  },

  async listTasksByIds(taskIds, userId) {
    if (taskIds.length === 0) return [];
    const { data, error } = await supabaseAdmin()
      .from("work_tasks")
      .select(WORK_TASK_COLUMNS)
      .eq("user_id", userId)
      .in("id", taskIds);
    if (error) {
      throw new Error(`Could not list the work tasks: ${error.message}`);
    }
    return (data ?? []) as WorkTaskRow[];
  },

  async listTree(rootTaskId, userId) {
    const { data, error } = await supabaseAdmin()
      .from("work_tasks")
      .select(WORK_TASK_COLUMNS)
      .eq("user_id", userId)
      .or(`root_task_id.eq.${rootTaskId},id.eq.${rootTaskId}`)
      .order("created_at", { ascending: true });
    if (error) {
      throw new Error(`Could not list the task tree: ${error.message}`);
    }
    return (data ?? []) as WorkTaskRow[];
  },

  async listRuns({ userId, taskIds, runIds, agentId, limit }) {
    let query = supabaseAdmin()
      .from("agent_runs")
      .select(RUN_COLUMNS)
      .eq("user_id", userId);
    if (taskIds && taskIds.length > 0) query = query.in("work_task_id", taskIds);
    if (runIds && runIds.length > 0) query = query.in("id", runIds);
    if (agentId) query = query.eq("agent_id", agentId);

    query = query.order("created_at", { ascending: true });
    if (limit) query = query.limit(limit);

    const { data, error } = await query;
    if (error) {
      throw new Error(`Could not list the runs: ${error.message}`);
    }
    return (data ?? []) as BotViewRun[];
  },

  async listPendingApprovals(runIds) {
    if (runIds.length === 0) return [];
    const { data, error } = await supabaseAdmin()
      .from("approvals")
      .select(APPROVAL_COLUMNS)
      .in("run_id", runIds)
      .eq("status", "pending")
      .order("created_at", { ascending: true });
    if (error) {
      throw new Error(`Could not list the pending approvals: ${error.message}`);
    }
    return (data ?? []) as BotViewApproval[];
  },

  async listUserPendingApprovals(userId, limit) {
    const { data, error } = await supabaseAdmin()
      .from("approvals")
      .select(APPROVAL_COLUMNS)
      .eq("user_id", userId)
      .eq("status", "pending")
      .order("created_at", { ascending: true })
      .limit(limit);
    if (error) {
      throw new Error(`Could not list the pending approvals: ${error.message}`);
    }
    return (data ?? []) as BotViewApproval[];
  },

  async listEvents(runIds, limit) {
    if (runIds.length === 0) return [];
    const { data, error } = await supabaseAdmin()
      .from("run_events")
      .select(EVENT_COLUMNS)
      .in("run_id", runIds)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) {
      throw new Error(`Could not list the run events: ${error.message}`);
    }
    return (data ?? []) as BotViewEvent[];
  },

  async getAgent(agentId, userId) {
    const { data } = await supabaseAdmin()
      .from("agents")
      .select("id, name, avatar")
      .eq("id", agentId)
      .eq("user_id", userId)
      .maybeSingle();
    return (data as BotViewAgent | null) ?? null;
  },

  async listAgents(agentIds, userId) {
    if (agentIds.length === 0) return [];
    const { data, error } = await supabaseAdmin()
      .from("agents")
      .select("id, name, avatar")
      .eq("user_id", userId)
      .in("id", agentIds);
    if (error) {
      throw new Error(`Could not list the agents: ${error.message}`);
    }
    return (data ?? []) as BotViewAgent[];
  },

  async countAgentFiles(agentId, userId) {
    const { data, error } = await supabaseAdmin()
      .from("workspace_files")
      .select("status")
      .eq("user_id", userId)
      .eq("created_by_agent", agentId)
      .in("status", ["kept", "pending_review"]);
    if (error) {
      throw new Error(`Could not count the workspace files: ${error.message}`);
    }
    const rows = (data ?? []) as Array<{ status: string }>;
    return {
      kept: rows.filter((row) => row.status === "kept").length,
      pendingReview: rows.filter((row) => row.status === "pending_review").length,
    };
  },

  async countAgentRoutines(agentId, userId) {
    const { count, error } = await supabaseAdmin()
      .from("routines")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("agent_id", agentId);
    if (error) {
      throw new Error(`Could not count the routines: ${error.message}`);
    }
    return count ?? 0;
  },
};
