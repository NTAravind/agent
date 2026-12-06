import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  listRoutineRunHistory,
  notExecutedItems,
  routinePushBody,
  routineRunUrl,
  runSummaryLine,
} from "@/lib/routines/history";
import {
  claimRoutineOutcome,
  handleRoutineOutcome,
  OUTCOME_BOOKED_EVENT,
  type RoutineOutcomeDeps,
} from "@/lib/routines/scheduler";

/**
 * Phase 4, step 5 — the routine history and the outcome push.
 *
 * Two things are proved here:
 *
 * 1. **The history is the chain.** One occurrence shows the routine, the
 *    work task it created, the run, the children the run delegated to and
 *    the items an unattended run proposed but did not execute (Q3). It is
 *    read from the tables that already exist — no new table.
 * 2. **The push is sent once.** It carries the run's summary line and the
 *    count of the items that were not executed, it opens the run with one
 *    tap, and a retried bookkeeping step never sends it twice.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const THREAD = "33333333-3333-4333-8333-333333333333";
const ROUTINE = "44444444-4444-4444-8444-444444444444";
const RUN = "55555555-5555-4555-8555-555555555555";
const TASK = "66666666-6666-4666-8666-666666666666";
const AGENT = "77777777-7777-4777-8777-777777777777";

const proposal = {
  tool: "mcp_gmail_send_email",
  args: { to: "a@example.com" },
  args_digest: "a".repeat(64),
  rationale: "Follow up on the offer.",
  child_task_id: null,
  child_run_id: "child-run-1",
};

describe("the run result's readers", () => {
  it("reads the items that were not executed", () => {
    assert.deepEqual(
      notExecutedItems({ answer: "done", not_executed: [proposal] }),
      [proposal],
    );
    assert.deepEqual(notExecutedItems({ answer: "done" }), []);
    assert.deepEqual(notExecutedItems(null), []);
    assert.deepEqual(notExecutedItems({ not_executed: "nope" }), []);
  });

  it("reads the summary line of a result", () => {
    assert.equal(
      runSummaryLine({ answer: "**Morning mails**\n\nTwo job mails summarized." }),
      "Morning mails",
    );
    assert.equal(runSummaryLine({ answer: "# Heading\nmore" }), "Heading");
    assert.equal(runSummaryLine({ answer: "   " }), null);
    assert.equal(runSummaryLine({}), null);
  });

  it("builds the push body from the summary and the count", () => {
    assert.equal(routinePushBody("Two job mails summarized.", 0), "Two job mails summarized.");
    assert.equal(
      routinePushBody("Two job mails summarized.", 2),
      "Two job mails summarized. — 2 items not executed",
    );
    assert.equal(routinePushBody("Two job mails summarized.", 1), "Two job mails summarized. — 1 item not executed");
    assert.equal(routinePushBody(null, 2), "2 items not executed");
    assert.equal(routinePushBody(null, 0), "The routine finished.");
  });

  it("opens the run with one tap", () => {
    assert.equal(routineRunUrl(RUN), `/run?id=${RUN}`);
  });
});

// --- The history ------------------------------------------------------------

type Query = { table: string; filters: Array<[string, unknown]> };

function historyClient(tables: Record<string, unknown[]>) {
  const queries: Query[] = [];
  const client = {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      const chain = {
        select() {
          return chain;
        },
        eq(column: string, value: unknown) {
          filters.push([column, value]);
          return chain;
        },
        in(column: string, value: unknown) {
          filters.push([column, value]);
          return chain;
        },
        order() {
          return chain;
        },
        limit() {
          return chain;
        },
        then(
          onfulfilled?: ((value: { data: unknown[]; error: null }) => unknown) | null,
          onrejected?: ((reason: unknown) => unknown) | null,
        ) {
          queries.push({ table, filters });
          // The children query filters by `parent_run_id` — it answers with
          // the child rows, the runs query with the runs.
          const isChildQuery = filters.some(([column]) => column === "parent_run_id");
          const data =
            table === "agent_runs" && isChildQuery
              ? (tables.child_runs ?? [])
              : (tables[table] ?? []);
          return Promise.resolve({ data, error: null }).then(onfulfilled, onrejected);
        },
      };
      return chain;
    },
  } as never;
  return { client, queries };
}

describe("the routine history", () => {
  it("shows the routine → task → run → children chain", async () => {
    const { client, queries } = historyClient({
      agent_runs: [
        {
          id: RUN,
          routine_id: ROUTINE,
          goal: "check email, summarize job mails, propose follow-ups",
          status: "succeeded",
          model: "google:gemini-3.6-flash",
          tokens_used: 120,
          scheduled_for: "2026-12-06T09:00:00.000Z",
          created_at: "2026-12-06T09:00:00.000Z",
          finished_at: "2026-12-06T09:00:12.000Z",
          work_task_id: TASK,
          result: {
            answer: "Two job mails summarized, two follow-ups proposed.",
            not_executed: [proposal, { ...proposal, tool: "mcp_gmail_send_email" }],
          },
        },
      ],
      child_runs: [
        {
          id: "child-run-1",
          parent_run_id: RUN,
          goal: "Read the job mails",
          status: "succeeded",
          agent_id: AGENT,
        },
      ],
      work_tasks: [{ id: TASK, status: "completed" }],
      agents: [{ id: AGENT, name: "Emilan" }],
    });

    const runs = await listRoutineRunHistory(USER, ROUTINE, 20, { client });
    assert.equal(runs.length, 1);
    const run = runs[0];
    // The routine → task → run link.
    assert.equal(run?.routineId, ROUTINE);
    assert.equal(run?.taskId, TASK);
    assert.equal(run?.taskStatus, "completed");
    // The items the unattended run did not execute.
    assert.equal(run?.notExecutedCount, 2);
    assert.equal(run?.summary, "Two job mails summarized, two follow-ups proposed.");
    // The delegation chain.
    assert.equal(run?.children.length, 1);
    assert.equal(run?.children[0]?.id, "child-run-1");
    assert.equal(run?.children[0]?.agentName, "Emilan");
    assert.equal(run?.children[0]?.status, "succeeded");

    // The history reads the tables that already exist — no new table.
    const tables = queries.map((query) => query.table);
    assert.equal(tables.includes("work_tasks"), true);
    assert.equal(tables.includes("agent_runs"), true);
    assert.equal(tables.includes("run_history"), false);
  });

  it("shows a failed occurrence's task as failed", async () => {
    const { client } = historyClient({
      agent_runs: [
        {
          id: RUN,
          routine_id: ROUTINE,
          goal: "check email",
          status: "failed",
          model: null,
          tokens_used: 0,
          scheduled_for: null,
          created_at: "2026-12-06T09:00:00.000Z",
          finished_at: null,
          work_task_id: TASK,
          result: null,
        },
      ],
      work_tasks: [{ id: TASK, status: "failed" }],
    });

    const runs = await listRoutineRunHistory(USER, ROUTINE, 20, { client });
    assert.equal(runs[0]?.taskStatus, "failed");
    assert.equal(runs[0]?.notExecutedCount, 0);
    assert.equal(runs[0]?.summary, null);
  });

  it("is empty for a routine that never fired", async () => {
    const { client } = historyClient({ agent_runs: [] });
    const runs = await listRoutineRunHistory(USER, ROUTINE, 20, { client });
    assert.deepEqual(runs, []);
  });
});

// --- The push ---------------------------------------------------------------

type PushPayload = Array<{ title: string; body: string; data: Record<string, unknown> }>;

function outcomeClient(options: { booked?: boolean } = {}) {
  const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
  const booked = options.booked === true;
  const rowsFor = (table: string): unknown[] => {
    if (table === "run_events") return booked ? [{ id: 1 }] : [];
    if (table === "agent_runs") {
      return [
        {
          id: RUN,
          user_id: USER,
          thread_id: THREAD,
          routine_id: ROUTINE,
          result: {
            answer: "Two job mails summarized.",
            not_executed: [proposal, { ...proposal }],
          },
        },
      ];
    }
    if (table === "routines") {
      return [
        {
          id: ROUTINE,
          user_id: USER,
          name: "Morning mails",
          thread_id: THREAD,
          approval_mode: "queue",
        },
      ];
    }
    return [];
  };
  const client = {
    from(table: string) {
      const chain = {
        select() {
          return chain;
        },
        insert(row: Record<string, unknown>) {
          inserts.push({ table, row });
          return chain;
        },
        update() {
          return chain;
        },
        eq() {
          return chain;
        },
        limit() {
          return chain;
        },
        maybeSingle() {
          const data = rowsFor(table);
          return Promise.resolve({
            data: data.length > 0 ? data[0] : null,
            error: null,
          });
        },
        then(
          onfulfilled?: ((value: { data: unknown[]; error: null }) => unknown) | null,
          onrejected?: ((reason: unknown) => unknown) | null,
        ) {
          return Promise.resolve({ data: rowsFor(table), error: null }).then(
            onfulfilled,
            onrejected,
          );
        },
      };
      return chain;
    },
  } as never;
  return { client, inserts };
}

function outcomeDeps(client: unknown) {
  const pushes: PushPayload[] = [];
  const messages: string[] = [];
  const deps: RoutineOutcomeDeps = {
    client: client as never,
    insertMessage: (async (
      _userId: string,
      _threadId: string,
      _role: string,
      parts: Array<{ type: string; text?: string }>,
    ) => {
      messages.push(parts.map((part) => part.text ?? "").join(""));
    }) as unknown as RoutineOutcomeDeps["insertMessage"],
    recordFailure: async () => 1,
    advance: async () => {},
    syncTask: async () => ({}),
    postCard: async () => {},
    sendMemory: async () => {},
    push: (async (_userId: string, payload: PushPayload) => {
      pushes.push(payload);
      return { sent: 1, failed: 0, errors: [] };
    }) as unknown as RoutineOutcomeDeps["push"],
  };
  return { deps, pushes, messages };
}

describe("the outcome push", () => {
  it("carries the run's summary line and the count of the items not executed", async () => {
    const fake = outcomeClient();
    const fx = outcomeDeps(fake.client);

    await handleRoutineOutcome(RUN, "succeeded", fx.deps);

    assert.equal(fx.pushes.length, 1);
    const push = fx.pushes[0]?.[0];
    assert.equal(push?.title, "Morning mails");
    assert.equal(push?.body, "Two job mails summarized. — 2 items not executed");
  });

  it("opens the run with one tap", async () => {
    const fake = outcomeClient();
    const fx = outcomeDeps(fake.client);

    await handleRoutineOutcome(RUN, "succeeded", fx.deps);

    const data = fx.pushes[0]?.[0]?.data ?? {};
    assert.equal(data.url, `/run?id=${RUN}`);
    assert.equal(data.runId, RUN);
    assert.equal(data.routineId, ROUTINE);
  });

  it("is not sent twice when the bookkeeping is retried", async () => {
    const fake = outcomeClient();
    const fx = outcomeDeps(fake.client);

    await handleRoutineOutcome(RUN, "succeeded", fx.deps);
    // The retry finds the marker the first booking wrote.
    await handleRoutineOutcome(RUN, "succeeded", {
      ...fx.deps,
      claimOutcome: async () => false,
    });

    assert.equal(fx.pushes.length, 1, "the push is sent once");
    assert.equal(fx.messages.length, 1, "the answer is posted once");
    // The marker is the run's own timeline — no new table.
    const markers = fake.inserts.filter((entry) => entry.table === "run_events");
    assert.equal(markers.length, 1);
    assert.equal(markers[0]?.row.type, OUTCOME_BOOKED_EVENT);
  });
});

describe("the outcome claim", () => {
  it("is taken by the first booking", async () => {
    const fake = outcomeClient();
    const claimed = await claimRoutineOutcome(RUN, "succeeded", fake.client);
    assert.equal(claimed, true);
    assert.equal(fake.inserts.length, 1);
    assert.equal(fake.inserts[0]?.table, "run_events");
    assert.equal(fake.inserts[0]?.row.type, OUTCOME_BOOKED_EVENT);
    assert.equal(fake.inserts[0]?.row.run_id, RUN);
  });

  it("is refused once the outcome is booked", async () => {
    const fake = outcomeClient({ booked: true });
    const claimed = await claimRoutineOutcome(RUN, "succeeded", fake.client);
    assert.equal(claimed, false);
    assert.equal(fake.inserts.length, 0, "no second marker is written");
  });
});
