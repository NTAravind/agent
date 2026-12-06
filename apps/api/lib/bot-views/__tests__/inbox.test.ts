import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  getApprovalsInbox,
  groupApprovals,
  sortByUrgency,
  ttlRemaining,
} from "@/lib/bot-views/inbox";
import {
  USER_A,
  USER_B,
  agentRow,
  approvalRow,
  fakeStore,
  runRow,
  taskRow,
} from "@/lib/bot-views/__tests__/fake-store";

/**
 * The global approvals inbox (Phase 6A, step 1 — Q16).
 *
 * One place where every pending approval of the user waits: a batch is one
 * entry, a lone approval is an entry of its own, and the entries are sorted
 * by urgency — the soonest expiry first.
 */

const RUN = "55555555-5555-4555-8555-555555555555";
const OTHER_RUN = "99999999-9999-4999-8999-999999999999";
const TASK = "33333333-3333-4333-8333-333333333333";
const AGENT = "44444444-4444-4444-8444-444444444444";
const BATCH = "22222222-2222-4222-8222-222222222222";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const QUERY = { limit: 20 } as const;

describe("the approvals inbox", () => {
  it("shows only the caller's approvals", async () => {
    const { store } = fakeStore({
      approvals: [
        approvalRow({ id: "11111111-1111-4111-8111-111111111111", user_id: USER_A }),
        approvalRow({ id: "22222222-2222-4222-8222-222222222222", user_id: USER_B }),
      ],
    });

    const inbox = await getApprovalsInbox(USER_A, QUERY, store, NOW);

    assert.equal(inbox.entries.length, 1);
    assert.equal(inbox.entries[0]?.id, "11111111-1111-4111-8111-111111111111");
  });

  it("groups a batch into one entry and leaves a lone approval alone", async () => {
    const { store } = fakeStore({
      runs: [runRow({ id: RUN })],
      approvals: [
        approvalRow({ id: "11111111-1111-4111-8111-111111111111", run_id: RUN, batch_id: BATCH }),
        approvalRow({ id: "22222222-2222-4222-8222-222222222222", run_id: RUN, batch_id: BATCH }),
        approvalRow({ id: "33333333-3333-4333-8333-333333333333", run_id: RUN, batch_id: null }),
      ],
    });

    const inbox = await getApprovalsInbox(USER_A, QUERY, store, NOW);

    assert.equal(inbox.entries.length, 2, "one batch entry and one single entry");
    assert.equal(inbox.batchCount, 1);
    assert.equal(inbox.singleCount, 1);
    assert.equal(inbox.pendingCount, 3, "three items wait for a decision");

    const batch = inbox.entries.find((entry) => entry.kind === "batch");
    assert.ok(batch);
    assert.equal(batch.id, BATCH);
    assert.equal(batch.pendingCount, 2);
    assert.ok(batch.batch, "the entry carries the very view the batch card renders");
    assert.equal(batch.batch.counts.pending, 2);
    assert.equal(batch.batch.items.length, 2);
    assert.equal(batch.approval, null);

    const single = inbox.entries.find((entry) => entry.kind === "single");
    assert.ok(single);
    assert.equal(single.batch, null);
    assert.equal(single.approval?.tool, "send_email");
    assert.deepEqual(
      single.approval?.args,
      { to: "alice@example.com" },
      "the exact stored args travel — the card shows what would run",
    );
  });

  it("sorts by urgency: the soonest expiry first", async () => {
    const { store } = fakeStore({
      runs: [runRow({ id: RUN }), runRow({ id: OTHER_RUN })],
      approvals: [
        approvalRow({
          id: "11111111-1111-4111-8111-111111111111",
          run_id: RUN,
          expires_at: "2026-12-07T12:00:00.000Z",
        }),
        approvalRow({
          id: "22222222-2222-4222-8222-222222222222",
          run_id: OTHER_RUN,
          expires_at: "2026-12-06T13:00:00.000Z",
        }),
      ],
    });

    const inbox = await getApprovalsInbox(USER_A, QUERY, store, NOW);

    assert.deepEqual(
      inbox.entries.map((entry) => entry.id),
      ["22222222-2222-4222-8222-222222222222", "11111111-1111-4111-8111-111111111111"],
    );
    assert.equal(inbox.entries[0]?.ttlRemainingMs, 60 * 60 * 1000);
  });

  it("carries the Bot and the task of the approval", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT, name: "Researcher" })],
      tasks: [taskRow({ id: TASK, objective: "Write the report" })],
      runs: [runRow({ id: RUN, agent_id: AGENT, work_task_id: TASK })],
      approvals: [approvalRow({ id: "11111111-1111-4111-8111-111111111111", run_id: RUN })],
    });

    const inbox = await getApprovalsInbox(USER_A, QUERY, store, NOW);

    assert.equal(inbox.entries[0]?.bot?.name, "Researcher");
    assert.equal(inbox.entries[0]?.task?.objective, "Write the report");
  });

  it("filters by Bot — the Bot screen's link into the inbox", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT }), agentRow({ id: "55555555-5555-4555-8555-555555555555", name: "Other" })],
      runs: [
        runRow({ id: RUN, agent_id: AGENT }),
        runRow({ id: OTHER_RUN, agent_id: "55555555-5555-4555-8555-555555555555" }),
      ],
      approvals: [
        approvalRow({ id: "11111111-1111-4111-8111-111111111111", run_id: RUN }),
        approvalRow({ id: "22222222-2222-4222-8222-222222222222", run_id: OTHER_RUN }),
      ],
    });

    const inbox = await getApprovalsInbox(USER_A, { ...QUERY, agent_id: AGENT }, store, NOW);

    assert.equal(inbox.entries.length, 1);
    assert.equal(inbox.entries[0]?.runId, RUN);
  });

  it("counts an expired approval as no time left", async () => {
    const { store } = fakeStore({
      runs: [runRow({ id: RUN })],
      approvals: [
        approvalRow({ id: "11111111-1111-4111-8111-111111111111", run_id: RUN, expires_at: "2026-12-06T11:00:00.000Z" }),
      ],
    });

    const inbox = await getApprovalsInbox(USER_A, QUERY, store, NOW);

    assert.equal(inbox.entries[0]?.ttlRemainingMs, 0);
  });

  it("is empty — not broken — when nothing waits", async () => {
    const { store } = fakeStore({ approvals: [] });

    const inbox = await getApprovalsInbox(USER_A, QUERY, store, NOW);

    assert.deepEqual(inbox.entries, []);
    assert.equal(inbox.pendingCount, 0);
    assert.equal(inbox.batchCount, 0);
    assert.equal(inbox.singleCount, 0);
  });
});

describe("the pure helpers", () => {
  it("counts the time left, and never a negative one", () => {
    assert.equal(ttlRemaining("2026-12-06T13:00:00.000Z", NOW), 60 * 60 * 1000);
    assert.equal(ttlRemaining("2026-12-06T11:00:00.000Z", NOW), 0);
    assert.equal(ttlRemaining(null, NOW), 0);
  });

  it("groups the rows of a batch and leaves the rest alone", () => {
    const { batches, singles } = groupApprovals([
      approvalRow({ id: "11111111-1111-4111-8111-111111111111", batch_id: BATCH }),
      approvalRow({ id: "22222222-2222-4222-8222-222222222222", batch_id: BATCH }),
      approvalRow({ id: "33333333-3333-4333-8333-333333333333", batch_id: null }),
    ]);

    assert.equal(batches.size, 1);
    assert.equal(batches.get(BATCH)?.length, 2);
    assert.equal(singles.length, 1);
  });

  it("sorts an entry without an expiry last", () => {
    const sorted = sortByUrgency([
      { id: "a", expiresAt: null, createdAt: "2026-12-06T10:00:00.000Z" },
      { id: "b", expiresAt: "2026-12-06T18:00:00.000Z", createdAt: "2026-12-06T10:00:00.000Z" },
    ] as never);

    assert.deepEqual(sorted.map((entry) => entry.id), ["b", "a"]);
  });
});
