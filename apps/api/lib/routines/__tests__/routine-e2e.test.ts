import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { jsonSchema, tool, type Tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { MemorySaver } from "@langchain/langgraph";

import { __setCheckpointerForTests } from "@/lib/agent/checkpointer";
import { executeRun } from "@/lib/agent/execute";
import { postTaskCompleteCard } from "@/lib/agent/task-complete";
import { persistRunTranscript } from "@/lib/agent/run-persistence";
import {
  __setAgentMcpLoaderForTests,
  type LoadedMcpTool,
  type McpToolRuntime,
} from "@/lib/mcp/tools-loader";
import { __setModelFactoryForTests } from "@/lib/models/resolver";
import { listRoutineRunHistory } from "@/lib/routines/history";
import {
  handleRoutineOutcome,
  runRoutineTick,
  type RoutineFireDeps,
} from "@/lib/routines/scheduler";
import { __setSupabaseAdminForTests } from "@/lib/supabase/server";

/**
 * Phase 4, step 6 — the whole routine occurrence, end to end and fully
 * deterministic.
 *
 * This is not a re-implementation of the flow: the **production** code runs
 * here. The routine scheduler fires the occurrence, the supervisor graph
 * delegates, the specialist children run the single-agent graph, the shared
 * gate decides what may run, the unattended round books the proposals, and
 * the outcome handler posts the summary and pushes it. Only the three
 * boundaries are stood in for:
 *
 * 1. **the database** — an in-memory PostgREST-shaped client (the production
 *    queries run against it unchanged);
 * 2. **the model** — a scripted mock model behind the provider layer, so no
 *    provider is ever called;
 * 3. **the tools** — mock MCP tools (a read the server vouches for, and a
 *    sensitive send), so no MCP server and no live web is involved.
 *
 * The story it proves:
 *
 * - a supervisor routine fires → it creates a **work task first**, then the
 *   run, and the run points at the task;
 * - the Research stage calls a **mock MCP read** that only the Phase 3C read
 *   rule lets through — it runs, and the timeline says why it needed no
 *   decision;
 * - the Outreach stage proposes **two mock sends** — the gate records them
 *   and executes neither;
 * - the round finishes **without parking**: no approval row, no
 *   `awaiting_approval`, and the proposals are recorded as `not_executed`;
 * - the summary is posted into the routine thread and the push is sent
 *   **once**;
 * - the **next occurrence** fires: a second task, a second run.
 */

// --- The cast ----------------------------------------------------------------

const USER = "11111111-1111-4111-8111-111111111111";
const THREAD = "22222222-2222-4222-8222-222222222222";
const ROUTINE = "33333333-3333-4333-8333-333333333333";
const LEAD = "44444444-4444-4444-8444-444444444444";
const RESEARCHER = "55555555-5555-4555-8555-555555555555";
const OUTREACHER = "66666666-6666-4666-8666-666666666666";
const SKILL = "77777777-7777-4777-8777-777777777777";

const OCCURRENCE = "2026-12-06T09:00:00.000Z";
const NEXT_OCCURRENCE = "2026-12-07T09:00:00.000Z";

const GOAL = "check email, summarize job mails, propose follow-ups";
const RESEARCH_OBJECTIVE = "Read the job mails and summarize what they say.";
const OUTREACH_OBJECTIVE = "Propose two follow-up replies to the job mails.";

/** The read the server vouches for (Phase 3C, Part C). */
const READ_TOOL = "mcp_gmail_list_messages";
/** The sensitive send — a child may only propose it. */
const SEND_TOOL = "mcp_gmail_send_email";

/** The summary the lead writes (the mock model). */
const SUMMARY =
  "Two job mails: an offer from Acme and an interview invitation. Two follow-ups are proposed but were not executed.";

// --- The in-memory database ---------------------------------------------------

type Row = Record<string, unknown>;

type FakeResult = {
  data: unknown;
  error: { code?: string; message: string } | null;
};

/** The unique indexes the real database enforces. */
const UNIQUE_KEYS: Record<string, string[][]> = {
  agent_runs: [["routine_id", "scheduled_for"], ["idempotency_key"]],
  work_tasks: [["user_id", "idempotency_key"]],
  messages: [["id"]],
};

function compare(a: unknown, b: unknown): number {
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

/** Parses PostgREST's `or` filter (`col.eq.value,col2.eq.value`). */
function parseOr(filter: string): (row: Row) => boolean {
  const parts = filter.split(",").map((part) => part.trim());
  const clauses = parts.map((part) => {
    const [column, operator, ...rest] = part.split(".");
    const value = rest.join(".");
    return (row: Row) => {
      if (operator === "eq") return String(row[column]) === value;
      if (operator === "neq") return String(row[column]) !== value;
      if (operator === "is") return value === "null" ? row[column] === null : row[column] === value;
      return true;
    };
  });
  return (row) => clauses.some((clause) => clause(row));
}

/**
 * The in-memory database.
 *
 * It is deliberately small: it stores rows, applies the filters the
 * production code writes, and enforces the unique indexes the flows depend
 * on. Nothing here decides anything about the product — the decisions all
 * belong to the production code under test.
 */
class FakeDb {
  private readonly tables = new Map<string, Row[]>();
  private sequence = 0;

  constructor(seed: Record<string, Row[]>) {
    for (const [table, rows] of Object.entries(seed)) {
      this.tables.set(table, rows.map((row) => ({ ...row })));
    }
  }

  rows(table: string): Row[] {
    const existing = this.tables.get(table);
    if (existing) return existing;
    const created: Row[] = [];
    this.tables.set(table, created);
    return created;
  }

  /** A fresh uuid for a row the database would generate. */
  nextId(): string {
    this.sequence += 1;
    return `00000000-0000-4000-8000-${String(this.sequence).padStart(12, "0")}`;
  }

  /** A monotonic timestamp — every inserted row sorts after the previous one. */
  nextTimestamp(): string {
    this.sequence += 1;
    return new Date(Date.UTC(2026, 11, 6, 9, 0, 0) + this.sequence * 1000).toISOString();
  }

  insert(table: string, row: Row): { row: Row } | { error: FakeResult["error"] } {
    const rows = this.rows(table);
    for (const key of UNIQUE_KEYS[table] ?? []) {
      const values = key.map((column) => row[column]);
      if (values.some((value) => value === null || value === undefined)) continue;
      const taken = rows.some((other) =>
        key.every((column, index) => other[column] === values[index]),
      );
      if (taken) {
        return {
          error: {
            code: "23505",
            message: `duplicate key value violates unique constraint "${table}_${key.join("_")}_key"`,
          },
        };
      }
    }
    const stored: Row = {
      id: row.id ?? this.nextId(),
      created_at: row.created_at ?? this.nextTimestamp(),
      updated_at: row.updated_at ?? this.nextTimestamp(),
      ...row,
    };
    if (table === "work_tasks" && stored.status === undefined) stored.status = "pending";
    rows.push(stored);
    return { row: stored };
  }
}

/** The PostgREST-shaped client over the in-memory database. */
function fakeClient(db: FakeDb) {
  return {
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = [];
      const orders: Array<[string, boolean]> = [];
      let limit: number | null = null;
      let insertRows: Row[] | null = null;
      let updatePatch: Row | null = null;
      let deleting = false;

      const matching = (): Row[] => {
        const rows = db.rows(table).filter((row) =>
          filters.every((filter) => filter(row)),
        );
        const sorted = [...rows];
        for (const [column, ascending] of [...orders].reverse()) {
          sorted.sort((a, b) => compare(a[column], b[column]) * (ascending ? 1 : -1));
        }
        return limit === null ? sorted : sorted.slice(0, limit);
      };

      const apply = (): FakeResult => {
        if (insertRows) {
          const inserted: Row[] = [];
          for (const row of insertRows) {
            const outcome = db.insert(table, row);
            if ("error" in outcome) return { data: null, error: outcome.error };
            inserted.push(outcome.row);
          }
          return { data: inserted, error: null };
        }
        if (updatePatch) {
          const updated = matching();
          for (const row of updated) {
            Object.assign(row, updatePatch, { updated_at: db.nextTimestamp() });
          }
          return { data: updated, error: null };
        }
        if (deleting) {
          const rows = matching();
          const tableRows = db.rows(table);
          for (const row of rows) {
            const index = tableRows.indexOf(row);
            if (index >= 0) tableRows.splice(index, 1);
          }
          return { data: null, error: null };
        }
        return { data: matching(), error: null };
      };

      const chain = {
        select() {
          return chain;
        },
        insert(row: Row | Row[]) {
          insertRows = Array.isArray(row) ? row : [row];
          return chain;
        },
        update(patch: Row) {
          updatePatch = patch;
          return chain;
        },
        upsert(row: Row) {
          insertRows = [row];
          return chain;
        },
        delete() {
          deleting = true;
          return chain;
        },
        eq(column: string, value: unknown) {
          filters.push((row) => row[column] === value);
          return chain;
        },
        neq(column: string, value: unknown) {
          filters.push((row) => row[column] !== value);
          return chain;
        },
        in(column: string, values: readonly unknown[]) {
          const set = new Set(values);
          filters.push((row) => set.has(row[column]));
          return chain;
        },
        lte(column: string, value: unknown) {
          filters.push((row) => compare(row[column], value) <= 0);
          return chain;
        },
        gte(column: string, value: unknown) {
          filters.push((row) => compare(row[column], value) >= 0);
          return chain;
        },
        gt(column: string, value: unknown) {
          filters.push((row) => compare(row[column], value) > 0);
          return chain;
        },
        not(column: string, operator: string, value: unknown) {
          filters.push((row) =>
            operator === "is"
              ? value === null
                ? row[column] !== null
                : row[column] === value
              : row[column] !== value,
          );
          return chain;
        },
        or(filter: string) {
          filters.push(parseOr(filter));
          return chain;
        },
        order(column: string, options?: { ascending?: boolean }) {
          orders.push([column, options?.ascending !== false]);
          return chain;
        },
        limit(count: number) {
          limit = count;
          return chain;
        },
        range(from: number, to: number) {
          limit = to - from + 1;
          return chain;
        },
        maybeSingle() {
          const result = apply();
          if (result.error) return Promise.resolve(result);
          const rows = (result.data ?? []) as Row[];
          return Promise.resolve({ data: rows[0] ?? null, error: null });
        },
        single() {
          const result = apply();
          if (result.error) return Promise.resolve(result);
          const rows = (result.data ?? []) as Row[];
          if (rows.length === 0) {
            return Promise.resolve({
              data: null,
              error: { message: "JSON object requested, multiple (or no) rows returned" },
            });
          }
          return Promise.resolve({ data: rows[0], error: null });
        },
        then(
          onfulfilled?: ((value: FakeResult) => unknown) | null,
          onrejected?: ((reason: unknown) => unknown) | null,
        ) {
          return Promise.resolve(apply()).then(onfulfilled, onrejected);
        },
      };
      return chain;
    },
  };
}

// --- The mocked model --------------------------------------------------------

/** Flattens an AI SDK prompt into the text the mock reads. */
function promptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return JSON.stringify(prompt ?? "");
  return prompt
    .map((message) => {
      const content = (message as { content?: unknown }).content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content
          .map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
          .join("\n");
      }
      return JSON.stringify(content ?? "");
    })
    .join("\n");
}

const MOCK_USAGE = {
  inputTokens: { total: 12, noCache: 12, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 8, text: 8, reasoning: undefined },
};

/**
 * The scripted model.
 *
 * It answers by looking at the prompt — the same way a real model would — so
 * the test does not depend on the order in which the graph happens to call
 * it. The one piece of state it keeps is how many tool rounds each child has
 * already used; the delegate prompt resets it, so every occurrence of the
 * routine behaves exactly like the first one.
 */
function mockModel() {
  const toolRounds = new Map<string, number>();

  const delegationPlan = {
    stages: [
      { name: "Read the job mails", dependsOnStages: [] },
      { name: "Propose follow-ups", dependsOnStages: [0] },
    ],
    delegations: [
      {
        agentId: RESEARCHER,
        objective: RESEARCH_OBJECTIVE,
        stage: 0,
        context: ["The routine asks for a summary of the job mails."],
        allowedTools: [READ_TOOL],
        skills: [],
        completionCriteria: { mails_read: 2 },
      },
      {
        agentId: OUTREACHER,
        objective: OUTREACH_OBJECTIVE,
        stage: 1,
        context: ["Two job mails are waiting for a reply."],
        allowedTools: [SEND_TOOL],
        skills: ["personalized-outreach"],
        completionCriteria: { followups: 2 },
      },
    ],
  };

  return new MockLanguageModelV4({
    doGenerate: async (options) => {
      const text = promptText(options.prompt);
      const json = options.responseFormat?.type === "json";

      if (json) {
        // The lead's delegation plan.
        if (text.includes("supervisor of a research team")) {
          toolRounds.clear();
          return {
            content: [{ type: "text", text: JSON.stringify(delegationPlan) }],
            finishReason: { unified: "stop", raw: undefined },
            usage: MOCK_USAGE,
            warnings: [],
          };
        }
        // The child's plan.
        if (text.includes("Break this goal into")) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ steps: ["Read the sources", "Summarize them"] }),
              },
            ],
            finishReason: { unified: "stop", raw: undefined },
            usage: MOCK_USAGE,
            warnings: [],
          };
        }
        // The child's self-assessment.
        if (text.includes("next step, or 'finish'")) {
          return {
            content: [
              { type: "text", text: JSON.stringify({ action: "finish", note: "The goal is answered." }) },
            ],
            finishReason: { unified: "stop", raw: undefined },
            usage: MOCK_USAGE,
            warnings: [],
          };
        }
        throw new Error(`the mock model got an unexpected structured prompt: ${text.slice(0, 120)}`);
      }

      // The child's tool round.
      if (text.includes("Execute ONLY this step:")) {
        const isResearch = text.includes(RESEARCH_OBJECTIVE);
        const isOutreach = text.includes(OUTREACH_OBJECTIVE);
        const key = isResearch ? "research" : isOutreach ? "outreach" : "other";
        const round = (toolRounds.get(key) ?? 0) + 1;
        toolRounds.set(key, round);

        if (round === 1 && isResearch) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call-read-1",
                toolName: READ_TOOL,
                input: JSON.stringify({ folder: "inbox" }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: undefined },
            usage: MOCK_USAGE,
            warnings: [],
          };
        }
        if (round === 1 && isOutreach) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call-send-1",
                toolName: SEND_TOOL,
                input: JSON.stringify({ to: "hr@example.com", subject: "Follow-up", body: "Hello" }),
              },
              {
                type: "tool-call",
                toolCallId: "call-send-2",
                toolName: SEND_TOOL,
                input: JSON.stringify({ to: "ta@example.com", subject: "Follow-up", body: "Hello" }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: undefined },
            usage: MOCK_USAGE,
            warnings: [],
          };
        }
        return {
          content: [{ type: "text", text: "The step is done: two job mails, an offer and an interview." }],
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
          warnings: [],
        };
      }

      // The independent verifier.
      if (text.includes("independent verifier")) {
        return {
          content: [{ type: "text", text: "VERDICT: OK\nNo material issues." }],
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
          warnings: [],
        };
      }

      // The lead's final report.
      if (text.includes("supervisor merging cross-checked specialist research")) {
        return {
          content: [{ type: "text", text: SUMMARY }],
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
          warnings: [],
        };
      }

      // The child's final answer.
      if (text.includes("research agent writing the final report")) {
        return {
          content: [
            {
              type: "text",
              text: "Two job mails: an offer from Acme and an interview invitation.",
            },
          ],
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
          warnings: [],
        };
      }

      throw new Error(`the mock model got an unexpected prompt: ${text.slice(0, 120)}`);
    },
  });
}

// --- The mocked tools --------------------------------------------------------

function loadedTool(overrides: Partial<LoadedMcpTool> & Pick<LoadedMcpTool, "name" | "externalToolId">): LoadedMcpTool {
  return {
    connectionId: "connection-1",
    serverId: "server-1",
    serverSlug: "gmail",
    serverName: "Gmail",
    provider: "composio",
    description: "A tool.",
    inputSchema: { type: "object", properties: {} },
    riskLevel: "low",
    approvalRequired: false,
    approvalBasis: "verified-read-only",
    approvalReason: "verified read-only tool",
    ...overrides,
  };
}

/** The mock MCP runtime of one Bot. */
function mcpRuntime(
  entries: LoadedMcpTool[],
  executed: string[],
): McpToolRuntime {
  const tools = new Map(entries.map((entry) => [entry.name, entry]));
  const declarations: Record<string, Tool> = {};
  for (const entry of entries) {
    declarations[entry.name] = tool({
      description: entry.description,
      inputSchema: jsonSchema(entry.inputSchema),
    }) as Tool;
  }
  return {
    tools,
    declarations,
    approvalRequired: new Set(
      entries.filter((entry) => entry.approvalRequired).map((entry) => entry.name),
    ),
    handles: (name) => tools.has(name),
    requiresApproval: (name) => tools.get(name)?.approvalRequired === true,
    execute: async (name, args) => {
      executed.push(`${name}:${JSON.stringify(args)}`);
      if (name === READ_TOOL) {
        return {
          messages: [
            { subject: "Your offer", from: "hr@acme.example" },
            { subject: "Interview slot", from: "ta@acme.example" },
          ],
        };
      }
      return { sent: true, to: args.to };
    },
  };
}

// --- The world ---------------------------------------------------------------

type World = {
  db: FakeDb;
  client: ReturnType<typeof fakeClient>;
  model: ReturnType<typeof mockModel>;
  /** The tools that really ran (the mock server records every call). */
  executedTools: string[];
  /** The pushes the outcome handler sent. */
  pushes: Array<Array<{ title: string; body: string; data: Record<string, unknown> }>>;
  /** The Inngest events the scheduler dispatched. */
  dispatched: Array<{ runId: string; approvalMode?: string; routineId?: string }>;
};

function buildWorld(): World {
  const db = new FakeDb({
    routines: [
      {
        id: ROUTINE,
        user_id: USER,
        agent_id: LEAD,
        thread_id: THREAD,
        name: "Morning mails",
        prompt: GOAL,
        schedule: { frequency: "daily", time: "09:00" },
        rrule: null,
        tz: "UTC",
        source_text: null,
        status: "active",
        approval_mode: "queue",
        next_run_at: OCCURRENCE,
        last_run_at: null,
        consecutive_failures: 0,
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
    ],
    threads: [
      {
        id: THREAD,
        user_id: USER,
        title: "Morning mails",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
    ],
    agents: [
      {
        id: LEAD,
        user_id: USER,
        name: "Lead",
        role: "Team lead",
        model: null,
        is_supervisor: true,
        created_at: "2026-12-01T00:00:00.000Z",
      },
      {
        id: RESEARCHER,
        user_id: USER,
        name: "Emilan",
        role: "Email receptionist",
        model: null,
        is_supervisor: false,
        created_at: "2026-12-01T00:00:01.000Z",
      },
      {
        id: OUTREACHER,
        user_id: USER,
        name: "Giti",
        role: "Outreach specialist",
        model: null,
        is_supervisor: false,
        created_at: "2026-12-01T00:00:02.000Z",
      },
    ],
    agent_roster: [],
    skills: [
      {
        id: SKILL,
        user_id: USER,
        slug: "personalized-outreach",
        name: "Personalized Outreach",
        description: "Write a follow-up that is worth reading.",
        enabled: true,
      },
    ],
    agent_skills: [{ agent_id: OUTREACHER, skill_id: SKILL, enabled: true }],
    agent_runs: [],
    work_tasks: [],
    messages: [],
    run_events: [],
    approvals: [],
    memories: [],
  });

  return {
    db,
    client: fakeClient(db),
    model: mockModel(),
    executedTools: [],
    pushes: [],
    dispatched: [],
  };
}

/** The mock MCP runtime of one Bot (the researcher reads, the outreach sends). */
function runtimeForAgent(world: World, agentId: string): McpToolRuntime {
  if (agentId === RESEARCHER) {
    return mcpRuntime(
      [
        loadedTool({
          name: READ_TOOL,
          externalToolId: "list_messages",
          description: "List the mails in a folder.",
          inputSchema: {
            type: "object",
            properties: { folder: { type: "string" } },
            required: ["folder"],
          },
        }),
      ],
      world.executedTools,
    );
  }
  if (agentId === OUTREACHER) {
    return mcpRuntime(
      [
        loadedTool({
          name: SEND_TOOL,
          externalToolId: "send_email",
          description: "Send an email.",
          riskLevel: "high",
          approvalRequired: true,
          approvalBasis: "high-risk",
          approvalReason: "high-risk tool — always needs approval",
          inputSchema: {
            type: "object",
            properties: {
              to: { type: "string" },
              subject: { type: "string" },
              body: { type: "string" },
            },
            required: ["to", "subject", "body"],
          },
        }),
      ],
      world.executedTools,
    );
  }
  // The lead has no remote tools of its own.
  return mcpRuntime([], world.executedTools);
}

/**
 * The Inngest boundary.
 *
 * The scheduler hands the run to Inngest; here the "queue" runs the round
 * synchronously and then books the outcome exactly like the Inngest function
 * does (execute → transcript → task card → routine outcome).
 */
function fireDeps(world: World): RoutineFireDeps {
  return {
    send: async (event) => {
      world.dispatched.push({
        runId: event.runId,
        approvalMode: event.approvalMode,
        routineId: event.routineId,
      });
      const result = await executeRun({
        runId: event.runId,
        userId: event.userId,
        goal: event.goal,
        ...(event.tz ? { tz: event.tz } : {}),
        ...(event.approvalMode ? { approvalMode: event.approvalMode } : {}),
      });
      if (result.status === "succeeded") {
        await persistRunTranscript(event.runId);
      }
      if (result.status === "succeeded" || result.status === "failed") {
        await postTaskCompleteCard(event.runId);
      }
      await handleRoutineOutcome(event.runId, result.status, {
        push: (async (_userId: string, payload: Array<{ title: string; body: string; data: Record<string, unknown> }>) => {
          world.pushes.push(payload);
          return { sent: payload.length, failed: 0, errors: [] };
        }) as never,
        sendMemory: async () => {},
      });
    },
  };
}

/** The rows of one table. */
function rowsOf(world: World, table: string): Row[] {
  return world.db.rows(table);
}

// --- The test ----------------------------------------------------------------

describe("a routine occurrence, end to end", () => {
  let world: World;
  const restores: Array<() => void> = [];

  before(async () => {
    world = buildWorld();
    restores.push(__setSupabaseAdminForTests(world.client as never));
    restores.push(__setModelFactoryForTests(() => world.model as never));
    restores.push(
      __setAgentMcpLoaderForTests(async (_userId: string, agentId: string) =>
        runtimeForAgent(world, agentId),
      ),
    );
    restores.push(__setCheckpointerForTests(new MemorySaver()));

    const tick = await runRoutineTick(new Date(OCCURRENCE), fireDeps(world));
    assert.equal(tick.due, 1, "the routine was due");
    assert.equal(tick.fired, 1, "the occurrence fired");
    assert.equal(tick.failed, 0);
    assert.deepEqual(tick.errors, []);
  });

  after(() => {
    for (const restore of restores.reverse()) restore();
  });

  it("creates the work task first, then the run", () => {
    const runs = rowsOf(world, "agent_runs");
    const tasks = rowsOf(world, "work_tasks");

    // One occurrence, one run.
    const routineRuns = runs.filter((run) => run.routine_id === ROUTINE);
    assert.equal(routineRuns.length, 1);

    const run = routineRuns[0]!;
    assert.equal(run.status, "succeeded");
    assert.equal(run.goal, GOAL);
    assert.equal(run.agent_id, LEAD, "the routine targets the supervisor Bot");
    assert.equal(run.scheduled_for, OCCURRENCE);
    assert.ok(run.work_task_id, "the run points at its task");

    // The task exists, belongs to the routine and is the run's task.
    const task = tasks.find((entry) => entry.id === run.work_task_id);
    assert.ok(task, "the task exists");
    assert.equal(task!.routine_id, ROUTINE);
    assert.equal(task!.conversation_id, THREAD, "the routine thread");
    assert.equal(task!.agent_id, LEAD);
    assert.equal(task!.objective, GOAL, "the routine prompt is the objective");
    assert.equal(task!.status, "completed", "the occurrence completed its task");

    // The occurrence's identity is the occurrence, not the goal.
    assert.match(String(task!.idempotency_key), /^[0-9a-f]{64}$/);
  });

  it("runs the Research read through the Phase 3C read rule", () => {
    // The read really ran.
    const reads = world.executedTools.filter((entry) => entry.startsWith(READ_TOOL));
    assert.equal(reads.length, 1, "the mock read ran exactly once");
    assert.match(reads[0]!, /inbox/);

    // ...and the timeline says why it needed no decision.
    const researchRun = rowsOf(world, "agent_runs").find(
      (run) => run.agent_id === RESEARCHER,
    );
    assert.ok(researchRun, "the research child ran");
    const waived = rowsOf(world, "run_events").filter(
      (event) =>
        event.run_id === researchRun!.id && event.type === "approval_waived",
    );
    assert.equal(waived.length, 1, "the waiver is on the timeline");
    assert.equal((waived[0]!.payload as { tool?: string }).tool, READ_TOOL);
    assert.equal(
      (waived[0]!.payload as { basis?: string }).basis,
      "verified-read-only",
      "the read-only basis is what let it through",
    );
  });

  it("proposes the two Outreach sends and executes neither", () => {
    // The sensitive tool never ran.
    assert.equal(
      world.executedTools.filter((entry) => entry.startsWith(SEND_TOOL)).length,
      0,
      "a child's sensitive call is never executed",
    );

    // The proposals are stored on the child's own task.
    const outreachTask = rowsOf(world, "work_tasks").find(
      (task) => task.agent_id === OUTREACHER,
    );
    assert.ok(outreachTask, "the outreach child has a task");
    const result = outreachTask!.result as {
      proposed_actions?: Array<{ tool: string; args: Record<string, unknown> }>;
    };
    const proposals = result?.proposed_actions ?? [];
    assert.equal(proposals.length, 2, "two sends were proposed");
    assert.equal(proposals[0]?.tool, SEND_TOOL);
    assert.deepEqual(
      proposals.map((proposal) => proposal.args.to),
      ["hr@example.com", "ta@example.com"],
      "the exact arguments the model asked for",
    );
  });

  it("finishes the round without parking and records the proposals as not_executed", () => {
    const run = rowsOf(world, "agent_runs").find((entry) => entry.routine_id === ROUTINE)!;

    // Nothing ever parked.
    assert.equal(run.status, "succeeded");
    assert.notEqual(run.status, "awaiting_approval");
    assert.equal(
      rowsOf(world, "approvals").length,
      0,
      "an unattended round never opens an approval row",
    );

    // The proposals are on the run result, as `not_executed`.
    const result = run.result as {
      answer?: string;
      not_executed?: Array<{ tool: string; args: Record<string, unknown> }>;
    };
    assert.equal(result.answer, SUMMARY);
    assert.equal(result.not_executed?.length, 2, "both proposals are recorded");
    assert.equal(result.not_executed?.[0]?.tool, SEND_TOOL);

    // The timeline says the round was unattended.
    const bookings = rowsOf(world, "run_events").filter(
      (event) =>
        event.run_id === run.id &&
        (event.payload as { message?: string } | null)?.message ===
          "unattended round — proposals recorded as not_executed",
    );
    assert.equal(bookings.length, 1, "the round booked itself once");
  });

  it("posts the summary into the routine thread and pushes it once", async () => {
    const messages = rowsOf(world, "messages");
    const inThread = messages.filter((message) => message.thread_id === THREAD);

    // The trigger message, the summary and the task card.
    const texts = inThread.map((message) =>
      ((message.parts as Array<{ text?: string }>) ?? [])
        .map((part) => part.text ?? "")
        .join(""),
    );
    const partTypes = inThread.flatMap(
      (message) =>
        (message.parts as Array<{ type?: string }> | null)?.map((part) => part.type) ?? [],
    );
    assert.equal(
      partTypes.filter((type) => type === "routine-trigger").length,
      1,
      "the trigger message is posted once",
    );
    assert.equal(
      partTypes.filter((type) => type === "task-complete").length,
      1,
      "the task's completion card is posted once",
    );
    assert.equal(
      texts.filter((text) => text.includes("Two job mails")).length,
      1,
      "the summary is posted once",
    );
    assert.equal(
      texts.filter((text) => text.includes("Morning mails")).length,
      1,
      "the summary carries the routine's name",
    );

    // The push: the summary line and the count of the items not executed.
    assert.equal(world.pushes.length, 1, "the push is sent once");
    const push = world.pushes[0]?.[0];
    assert.equal(push?.title, "Morning mails");
    assert.match(String(push?.body), /2 items not executed/);
    assert.equal(push?.data.runId, rowsOf(world, "agent_runs").find((r) => r.routine_id === ROUTINE)!.id);
    assert.equal(push?.data.url, `/run?id=${push?.data.runId}`);

    // A retried bookkeeping step must not send a second push.
    const runId = String(push?.data.runId);
    await handleRoutineOutcome(runId, "succeeded", {
      push: (async () => {
        world.pushes.push([]);
        return { sent: 1, failed: 0, errors: [] };
      }) as never,
      sendMemory: async () => {},
    });
    assert.equal(world.pushes.length, 1, "the retry sends no second push");
  });

  it("shows the routine → task → run → children chain in the history", async () => {
    const history = await listRoutineRunHistory(USER, ROUTINE, 20, {
      client: world.client as never,
    });
    assert.equal(history.length, 1);

    const entry = history[0]!;
    assert.equal(entry.routineId, ROUTINE);
    assert.equal(entry.status, "succeeded");
    assert.equal(entry.taskStatus, "completed");
    assert.equal(entry.notExecutedCount, 2);
    assert.equal(entry.summary, SUMMARY);
    assert.equal(entry.children.length, 2, "both specialists are in the chain");
    assert.deepEqual(
      entry.children.map((child) => child.agentName).sort(),
      ["Emilan", "Giti"],
    );
  });

  it("fires the next occurrence", async () => {
    const before = rowsOf(world, "agent_runs").filter((run) => run.routine_id === ROUTINE).length;

    const tick = await runRoutineTick(new Date(NEXT_OCCURRENCE), fireDeps(world));
    assert.equal(tick.due, 1, "the next occurrence was due");
    assert.equal(tick.fired, 1, "the next occurrence fired");

    const routineRuns = rowsOf(world, "agent_runs").filter((run) => run.routine_id === ROUTINE);
    assert.equal(routineRuns.length, before + 1, "a second run exists");

    // The second occurrence is its own task — the identity is the occurrence.
    const second = routineRuns.find((run) => run.scheduled_for === NEXT_OCCURRENCE);
    assert.ok(second, "the second occurrence has its own run");
    const tasks = rowsOf(world, "work_tasks").filter((task) => task.routine_id === ROUTINE);
    assert.equal(tasks.length, 2, "each occurrence owns one task");
    assert.notEqual(
      second!.work_task_id,
      routineRuns.find((run) => run.scheduled_for === OCCURRENCE)?.work_task_id,
    );
  });
});
