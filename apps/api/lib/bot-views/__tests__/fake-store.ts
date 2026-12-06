import type {
  BotViewAgent,
  BotViewApproval,
  BotViewEvent,
  BotViewRun,
  BotViewStore,
} from "@/lib/bot-views/types";
import type { WorkTaskRow } from "@/lib/work-tasks/types";

/**
 * The in-memory stand-in for the Bot views' storage (the tests' seam).
 *
 * The fake **honours the ownership rules** the production store enforces: a
 * row of another account is never returned. That is what makes the
 * cross-user tests meaningful — the view never gets the chance to leak a row
 * it was not given.
 */

export const USER_A = "11111111-1111-4111-8111-111111111111";
export const USER_B = "22222222-2222-4222-8222-222222222222";

export type FakeStoreOptions = {
  tasks?: WorkTaskRow[];
  runs?: BotViewRun[];
  approvals?: BotViewApproval[];
  events?: BotViewEvent[];
  agents?: Array<BotViewAgent & { user_id?: string }>;
  /** How many routines the Bot owns. */
  routineCount?: number;
  /** How many files the Bot wrote. */
  fileCounts?: { kept: number; pendingReview: number };
};

export type FakeStore = {
  store: BotViewStore;
  /** Every call the view made — the tests assert on the arguments. */
  calls: Array<{ method: string; args: unknown[] }>;
};

/** A work-task row with sane defaults. */
export function taskRow(overrides: Partial<WorkTaskRow> = {}): WorkTaskRow {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    user_id: USER_A,
    agent_id: "44444444-4444-4444-8444-444444444444",
    root_task_id: null,
    parent_task_id: null,
    stage: 0,
    depends_on: [],
    idempotency_key: "key-1",
    conversation_id: null,
    routine_id: null,
    objective: "Write the report",
    brief: {},
    plan: [],
    status: "running",
    result: null,
    completion_criteria: {},
    revision_count: 0,
    started_at: "2026-12-06T10:00:00.000Z",
    finished_at: null,
    created_at: "2026-12-06T10:00:00.000Z",
    updated_at: "2026-12-06T10:05:00.000Z",
    ...overrides,
  };
}

/** A run row with sane defaults. */
export function runRow(overrides: Partial<BotViewRun> = {}): BotViewRun {
  return {
    id: "55555555-5555-4555-8555-555555555555",
    user_id: USER_A,
    agent_id: "44444444-4444-4444-8444-444444444444",
    work_task_id: "33333333-3333-4333-8333-333333333333",
    parent_run_id: null,
    status: "running",
    goal: "Draft the report",
    result: null,
    created_at: "2026-12-06T10:00:00.000Z",
    finished_at: null,
    ...overrides,
  };
}

/** An approval row with sane defaults. */
export function approvalRow(overrides: Partial<BotViewApproval> = {}): BotViewApproval {
  return {
    id: "66666666-6666-4666-8666-666666666666",
    user_id: USER_A,
    run_id: "55555555-5555-4555-8555-555555555555",
    batch_id: null,
    tool_name: "send_email",
    args: { to: "alice@example.com" },
    args_digest: "digest-1",
    reason: "Send the outreach email",
    status: "pending",
    expires_at: "2026-12-07T10:00:00.000Z",
    created_at: "2026-12-06T10:00:00.000Z",
    flagged: false,
    flags: null,
    ...overrides,
  };
}

/** A timeline event with sane defaults. */
export function eventRow(overrides: Partial<BotViewEvent> = {}): BotViewEvent {
  return {
    id: 1,
    run_id: "55555555-5555-4555-8555-555555555555",
    type: "node_start",
    payload: { message: "The lead started the round" },
    created_at: "2026-12-06T10:01:00.000Z",
    ...overrides,
  };
}

/** A Bot row with sane defaults. */
export function agentRow(
  overrides: Partial<BotViewAgent & { user_id?: string }> = {},
): BotViewAgent & { user_id?: string } {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    name: "Researcher",
    avatar: { type: "emoji", value: "🦉" },
    user_id: USER_A,
    ...overrides,
  };
}

/** Builds the fake store over the given rows. */
export function fakeStore(options: FakeStoreOptions = {}): FakeStore {
  const tasks = options.tasks ?? [];
  const runs = options.runs ?? [];
  const approvals = options.approvals ?? [];
  const events = options.events ?? [];
  const agents = options.agents ?? [];
  const calls: FakeStore["calls"] = [];

  const record = (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
  };

  const store: BotViewStore = {
    async listTasks({ userId, agentId, status, rootOnly, limit, offset }) {
      record("listTasks", { userId, agentId, status, rootOnly, limit, offset });
      let rows = tasks.filter((row) => row.user_id === userId);
      if (agentId) rows = rows.filter((row) => row.agent_id === agentId);
      if (status) rows = rows.filter((row) => row.status === status);
      if (rootOnly) rows = rows.filter((row) => row.root_task_id === null);
      rows = [...rows].sort((left, right) => right.created_at.localeCompare(left.created_at));
      return rows.slice(offset, offset + limit + 1);
    },

    async getTask(taskId, userId) {
      record("getTask", { taskId, userId });
      const row = tasks.find((entry) => entry.id === taskId);
      if (!row || row.user_id !== userId) return null;
      return row;
    },

    async listTasksByIds(taskIds, userId) {
      record("listTasksByIds", { taskIds, userId });
      return tasks.filter((row) => row.user_id === userId && taskIds.includes(row.id));
    },

    async listTree(rootTaskId, userId) {
      record("listTree", { rootTaskId, userId });
      return tasks.filter(
        (row) => row.user_id === userId && (row.root_task_id === rootTaskId || row.id === rootTaskId),
      );
    },

    async listRuns({ userId, taskIds, runIds, agentId, limit }) {
      record("listRuns", { userId, taskIds, runIds, agentId, limit });
      let rows = runs.filter((row) => row.user_id === userId);
      if (taskIds && taskIds.length > 0) {
        rows = rows.filter((row) => row.work_task_id !== null && taskIds.includes(row.work_task_id));
      }
      if (runIds && runIds.length > 0) {
        rows = rows.filter((row) => runIds.includes(row.id));
      }
      if (agentId) rows = rows.filter((row) => row.agent_id === agentId);
      rows = [...rows].sort((left, right) => left.created_at.localeCompare(right.created_at));
      return limit ? rows.slice(0, limit) : rows;
    },

    async listPendingApprovals(runIds) {
      record("listPendingApprovals", { runIds });
      return approvals.filter((row) => row.status === "pending" && runIds.includes(row.run_id));
    },

    async listUserPendingApprovals(userId, limit) {
      record("listUserPendingApprovals", { userId, limit });
      return approvals
        .filter((row) => row.user_id === userId && row.status === "pending")
        .sort((left, right) => left.created_at.localeCompare(right.created_at))
        .slice(0, limit);
    },

    async listEvents(runIds, limit) {
      record("listEvents", { runIds, limit });
      return events
        .filter((row) => runIds.includes(row.run_id))
        .sort((left, right) => right.created_at.localeCompare(left.created_at))
        .slice(0, limit);
    },

    async getAgent(agentId, userId) {
      record("getAgent", { agentId, userId });
      const row = agents.find((entry) => entry.id === agentId);
      if (!row) return null;
      // The fake only knows the caller's Bots — a Bot of another account is
      // missing, exactly like the production store's `user_id` filter.
      if (row.user_id && row.user_id !== userId) return null;
      return row;
    },

    async listAgents(agentIds, userId) {
      record("listAgents", { agentIds, userId });
      return agents.filter((row) => agentIds.includes(row.id));
    },

    async countAgentFiles(agentId, userId) {
      record("countAgentFiles", { agentId, userId });
      return options.fileCounts ?? { kept: 0, pendingReview: 0 };
    },

    async countAgentRoutines(agentId, userId) {
      record("countAgentRoutines", { agentId, userId });
      return options.routineCount ?? 0;
    },
  };

  return { store, calls };
}
