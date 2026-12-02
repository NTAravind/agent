import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  buildBatchView,
  decideBatchApprovals,
  planBatchDecisions,
  roundDecisionReport,
  type BatchDecisionPlan,
  type BatchDecisionStore,
  type BatchItem,
  type BatchRowSource,
} from "@/lib/agent/approval-batch";
import { APPROVAL_TTL_MS, decideApproval, type ApprovalClient } from "@/lib/approvals";
import type { Approval } from "@agent/shared";

/**
 * Phase 3B, step 2 — the batch id on approvals.
 *
 * One delegated round raises one decision batch: every approval of that round
 * shares `batch_id`, the mobile inbox groups them into one card, and the
 * batch endpoint decides them together. Approvals raised outside a batch
 * (ordinary chat, routines) keep `batch_id` NULL and behave as before.
 */

const API_ROOT = join(import.meta.dirname, "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

describe("approval batches (step 2)", () => {
  it("createApproval stores the batch id with the row", () => {
    const approvals = source("lib/approvals.ts");
    // The insert carries batch_id, and the read returns it with the row.
    assert.ok(approvals.includes("batch_id: input.batchId ?? null"));
    assert.ok(approvals.includes("batch_id, created_at"));
  });

  it("every approval row carries batch_id in the shared schema", () => {
    const agents = source("../../packages/shared/src/agents.ts");
    const schema = agents.indexOf("export const ApprovalSchema");
    const consumed = agents.indexOf("consumed_at: z.string()", schema);
    const batch = agents.indexOf("batch_id: z.string().uuid()", schema);
    const created = agents.indexOf("created_at: z.string()", batch);
    assert.ok(schema >= 0, "ApprovalSchema exists");
    assert.ok(consumed > schema, "consumed_at is in the schema");
    assert.ok(batch > consumed, "batch_id follows consumed_at");
    assert.ok(created > batch, "created_at follows batch_id");
  });

  it("the migration adds a nullable, indexed batch_id", () => {
    const migration = source("../../db/migrations/0028_approval_batches.sql");
    assert.ok(migration.includes("ADD COLUMN IF NOT EXISTS batch_id uuid"));
    // Nullable: non-batch approvals (ordinary chat) are unaffected.
    assert.ok(migration.includes("uuid;"));
    assert.ok(
      migration.includes(
        "CREATE INDEX IF NOT EXISTS idx_approvals_batch\n    ON approvals (batch_id)",
      ),
    );
    // And the rollback is documented.
    assert.ok(migration.includes("alter table approvals drop column if exists batch_id"));
  });

  it("lists one batch's approvals, oldest first, scoped to the owner", () => {
    const approvals = source("lib/approvals.ts");
    const list = approvals.indexOf("export async function listBatchApprovals");
    const body = approvals.slice(list, list + 500);
    assert.ok(list > 0, "listBatchApprovals exists");
    assert.ok(body.includes('.eq("batch_id", batchId)'));
    assert.ok(body.includes('.eq("user_id", userId)'));
    assert.ok(body.includes('.order("created_at", { ascending: true })'));
  });

  it("GET /api/approvals returns the exact stored args", () => {
    const route = source("app/api/approvals/route.ts");
    // The inbox renders tool and exact args from the row, never re-derived.
    assert.ok(route.includes("listApprovals("));
    const approvals = source("lib/approvals.ts");
    const columns = approvals.slice(approvals.indexOf("const APPROVAL_COLUMNS"));
    assert.ok(columns.includes("args,"));
    assert.ok(columns.includes("args_digest"));
  });

  it("an approval raised outside a batch keeps batch_id NULL", () => {
    // createApproval is shared: the default null keeps ordinary chat and
    // routines exactly as they are today.
    const approvals = source("lib/approvals.ts");
    assert.ok(approvals.includes("batch_id: input.batchId ?? null"));
  });
});

// --- Step 4: the card and the decision --------------------------------------

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RUN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BATCH = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const future = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
const past = new Date(Date.now() - 1000).toISOString();

/** One batch row; every fixture starts pending, unflagged, unexpired. */
function row(overrides: Partial<BatchRowSource> & { id: string }): BatchRowSource {
  return {
    run_id: RUN,
    tool_name: "send_email",
    args: { to: "user@example.com" },
    args_digest: `digest-${overrides.id}`,
    reason: "Send the outreach email the user asked for",
    status: "pending",
    expires_at: future,
    flagged: false,
    ...overrides,
  };
}

/** An in-memory batch store: planned writes are applied like the DB would. */
function fakeDecisionStore(rows: BatchRowSource[]) {
  const state = rows.map((entry) => ({ ...entry }));
  const writes: BatchDecisionPlan["writes"] = [];
  const store: BatchDecisionStore = {
    loadBatch: async () => state.map((entry) => ({ ...entry })),
    writeDecisions: async (planned) => {
      writes.push(...planned);
      for (const write of planned) {
        const target = state.find((entry) => entry.id === write.id);
        if (target) target.status = write.status;
      }
    },
  };
  return { store, writes, state };
}

describe("the batch card (step 4, GET)", () => {
  it("returns the exact stored args, the rationale and the flagged split", () => {
    const rows: BatchRowSource[] = [
      row({ id: "row-1", args: { to: "a@example.com", subject: "Hi" } }),
      row({ id: "row-2", flagged: true }),
    ];

    const batch = buildBatchView({ batchId: BATCH, rows });

    assert.ok(batch);
    assert.equal(batch.batchId, BATCH);
    assert.equal(batch.runId, RUN);
    assert.equal(batch.items.length, 1);
    assert.equal(batch.flagged.length, 1);
    // The card renders what the server stored — never a re-derivation.
    assert.deepEqual(batch.items[0].args, { to: "a@example.com", subject: "Hi" });
    assert.equal(batch.items[0].tool, "send_email");
    assert.equal(batch.items[0].rationale, "Send the outreach email the user asked for");
    assert.equal(batch.items[0].status, "pending");
    assert.equal(batch.items[0].id, "row-1");
    assert.equal(batch.counts.pending, 1);
    assert.equal(batch.counts.flagged, 1);
    assert.equal(batch.decided, false);
  });

  it("reports an empty batch as missing", () => {
    assert.equal(buildBatchView({ batchId: BATCH, rows: [] }), null);
  });

  it("counts an item past its 24h TTL as expired and the batch decided", () => {
    const rows = [row({ id: "row-1", expires_at: past }), row({ id: "row-2", expires_at: past })];

    const batch = buildBatchView({ batchId: BATCH, rows });

    assert.ok(batch);
    assert.equal(batch.items[0].status, "expired");
    assert.equal(batch.counts.expired, 2);
    assert.equal(batch.counts.pending, 0);
    assert.equal(batch.decided, true, "an expired item is a denial, never an open one");
  });

  it("a flagged item never holds the batch open", () => {
    const rows = [row({ id: "row-1", status: "approved" }), row({ id: "row-2", flagged: true })];

    const batch = buildBatchView({ batchId: BATCH, rows });

    assert.ok(batch);
    assert.equal(batch.decided, true);
    assert.equal(batch.counts.flagged, 1);
    assert.equal(batch.items.length, 1, "flagged items are not among the decidable ones");
  });
});

describe("deciding a batch (step 4, plan)", () => {
  it("plans one status per pending item, 'all' included", () => {
    const rows = [row({ id: "row-1" }), row({ id: "row-2" }), row({ id: "row-3" })];

    const planned = planBatchDecisions({ rows, request: { all: "approve" } });

    assert.ok(planned.ok);
    assert.deepEqual(
      planned.plan.writes.map((write) => [write.id, write.status]),
      [
        ["row-1", "approved"],
        ["row-2", "approved"],
        ["row-3", "approved"],
      ],
    );
    assert.equal(planned.plan.decided, true);
  });

  it("mixes per-item approve and deny", () => {
    const rows = [row({ id: "row-1" }), row({ id: "row-2" })];

    const planned = planBatchDecisions({
      rows,
      request: {
        decisions: [
          { id: "row-1", decision: "approve" },
          { id: "row-2", decision: "deny" },
        ],
      },
    });

    assert.ok(planned.ok);
    assert.deepEqual(
      planned.plan.writes.map((write) => [write.id, write.status]),
      [
        ["row-1", "approved"],
        ["row-2", "denied"],
      ],
    );
    assert.equal(planned.plan.decided, true);
  });

  it("rejects the whole request when an item id is not in the batch", () => {
    const rows = [row({ id: "row-1" }), row({ id: "row-2" })];

    const planned = planBatchDecisions({
      rows,
      request: {
        decisions: [
          { id: "row-1", decision: "approve" },
          { id: "not-in-this-batch", decision: "approve" },
        ],
      },
    });

    assert.equal(planned.ok, false);
    if (!planned.ok) {
      assert.equal(planned.status, 400);
      assert.equal(planned.code, "bad_request");
    }
  });

  it("refuses a flagged item, and 'all' skips flagged items", () => {
    const rows = [row({ id: "row-1", flagged: true }), row({ id: "row-2" })];

    const named = planBatchDecisions({
      rows,
      request: { decisions: [{ id: "row-1", decision: "approve" }] },
    });
    assert.equal(named.ok, false);

    const all = planBatchDecisions({ rows, request: { all: "approve" } });
    assert.ok(all.ok);
    assert.deepEqual(
      all.plan.writes.map((write) => write.id),
      ["row-2"],
      "the flagged item is never approved, not even by 'all'",
    );
  });

  it("stores an approval requested after the TTL as expired", () => {
    const rows = [row({ id: "row-1", expires_at: past })];

    const planned = planBatchDecisions({ rows, request: { all: "approve" } });

    assert.ok(planned.ok);
    assert.deepEqual(planned.plan.writes, [{ id: "row-1", status: "expired" }]);
    assert.equal(planned.plan.decided, true);
  });

  it("leaves an already-decided item alone (idempotent replay)", () => {
    const rows = [row({ id: "row-1", status: "denied" }), row({ id: "row-2" })];

    const replay = planBatchDecisions({
      rows,
      request: { decisions: [{ id: "row-1", decision: "approve" }] },
    });

    assert.ok(replay.ok);
    assert.deepEqual(replay.plan.writes, [], "a decision is final — a replay never flips it");
    assert.deepEqual(replay.plan.resulting, [
      { id: "row-1", status: "denied" },
      { id: "row-2", status: "pending" },
    ]);
    assert.equal(replay.plan.decided, false);
  });

  it("needs decisions or all, and never plans from a malformed body", () => {
    const rows = [row({ id: "row-1" })];

    const empty = planBatchDecisions({ rows, request: {} });
    assert.equal(empty.ok, false);

    const malformed = planBatchDecisions({
      rows,
      request: { decisions: [{ id: "row-1", decision: "yes" as "approve" }] },
    });
    assert.equal(malformed.ok, false);
  });
});

describe("decideBatchApprovals (step 4, write)", () => {
  it("applies the plan and resumes the run on the open → decided transition", async () => {
    const { store, writes } = fakeDecisionStore([row({ id: "row-1" }), row({ id: "row-2" })]);

    const outcome = await decideBatchApprovals({
      batchId: BATCH,
      userId: USER,
      request: { all: "approve" },
      store,
    });

    assert.ok(outcome.ok);
    assert.equal(outcome.runId, RUN);
    assert.equal(outcome.wrote, 2);
    assert.equal(outcome.decided, true);
    assert.equal(outcome.resume, true, "the first full decision wakes the run");
    assert.deepEqual(
      outcome.items.map((item) => item.status),
      ["approved", "approved"],
    );
    assert.equal(writes.length, 2);
  });

  it("writes nothing when one item id is unknown", async () => {
    const { store, writes } = fakeDecisionStore([row({ id: "row-1" }), row({ id: "row-2" })]);

    const outcome = await decideBatchApprovals({
      batchId: BATCH,
      userId: USER,
      request: {
        decisions: [
          { id: "row-1", decision: "approve" },
          { id: "ghost", decision: "approve" },
        ],
      },
      store,
    });

    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.status, 400);
    assert.deepEqual(writes, [], "one bad id rejects the request whole");
  });

  it("a replay reports the same statuses and never resumes twice", async () => {
    const { store } = fakeDecisionStore([row({ id: "row-1" }), row({ id: "row-2" })]);
    const request = { all: "approve" as const };

    const first = await decideBatchApprovals({ batchId: BATCH, userId: USER, request, store });
    assert.ok(first.ok);
    assert.equal(first.resume, true);

    const second = await decideBatchApprovals({ batchId: BATCH, userId: USER, request, store });
    assert.ok(second.ok);
    assert.equal(second.wrote, 0, "every item already carries its decision");
    assert.equal(second.resume, false, "the run is resumed exactly once");
    assert.deepEqual(
      second.items.map((item) => item.status),
      ["approved", "approved"],
    );
  });

  it("404s a batch that is not the caller's", async () => {
    const { store } = fakeDecisionStore([]);
    const outcome = await decideBatchApprovals({
      batchId: BATCH,
      userId: USER,
      request: { all: "approve" },
      store,
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.status, 404);
  });

  it("resumes when the TTL closes the batch without a decision", async () => {
    const { store, writes } = fakeDecisionStore([row({ id: "row-1", expires_at: past })]);

    const outcome = await decideBatchApprovals({
      batchId: BATCH,
      userId: USER,
      request: { all: "deny" },
      store,
    });

    assert.ok(outcome.ok);
    assert.deepEqual(writes, [{ id: "row-1", status: "expired" }]);
    assert.equal(outcome.decided, true);
    assert.equal(outcome.resume, true);
  });
});

describe("the single-item endpoint refuses batch rows (step 4)", () => {
  const batchRow: Approval & { user_id: string } = {
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    user_id: USER,
    run_id: RUN,
    tool_name: "send_email",
    args: { to: "user@example.com" },
    args_digest: "digest-1",
    reason: "Send the outreach email the user asked for",
    status: "pending",
    consumed_at: null,
    decided_at: null,
    created_at: past,
    expires_at: future,
    flagged: false,
  };

  /** A client that serves one row and records every write it is asked for. */
  function fakeClient(row: (Approval & { user_id: string }) | null) {
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const result = { data: row, error: null };
    const chain = {
      select: (...args: unknown[]) => {
        calls.push({ op: "select", args });
        return chain;
      },
      eq: (...args: unknown[]) => {
        calls.push({ op: "eq", args });
        return chain;
      },
      update: (...args: unknown[]) => {
        calls.push({ op: "update", args });
        return chain;
      },
      maybeSingle: () => Promise.resolve(result),
      then: (
        onfulfilled?: ((value: unknown) => unknown) | null,
        onrejected?: ((reason: unknown) => unknown) | null,
      ) => Promise.resolve(result).then(onfulfilled, onrejected),
    };
    return {
      calls,
      client: {
        from: (table: string) => {
          calls.push({ op: "from", args: [table] });
          return chain;
        },
      } as unknown as ApprovalClient,
    };
  }

  it("blocks a batch item with no write", async () => {
    const fake = fakeClient({ ...batchRow, batch_id: BATCH });

    const result = await decideApproval(USER, batchRow.id, "approve", { client: fake.client });

    assert.equal(result.blocked, "batch");
    assert.equal(result.approval, null);
    assert.equal(result.status, "denied");
    assert.equal(
      fake.calls.some((call) => call.op === "update"),
      false,
      "the batch endpoint is the only path that writes a batch item",
    );
  });

  it("still decides an ordinary (non-batch) approval", async () => {
    const fake = fakeClient({ ...batchRow, batch_id: null });

    const result = await decideApproval(USER, batchRow.id, "approve", { client: fake.client });

    assert.equal(result.blocked, undefined);
    assert.equal(result.status, "approved");
    assert.ok(fake.calls.some((call) => call.op === "update"));
  });
});

describe("the batch endpoints (source)", () => {
  const route = source("app/api/approvals/batch/[batchId]/route.ts");

  it("scopes both endpoints to the signed-in user", () => {
    assert.equal((route.match(/requireUser\(request\)/g) ?? []).length, 2);
    assert.ok(route.includes("listBatchApprovals(batchId, user.id)"));
    assert.ok(route.includes("userId: user.id"));
  });

  it("renders the card from the stored rows", () => {
    assert.ok(route.includes("buildBatchView({ batchId, rows })"));
  });

  it("resumes the run only when the request closed the batch", () => {
    assert.ok(route.includes("if (outcome.resume)"));
    assert.equal((route.match(/approvalDecided\.create\(/g) ?? []).length, 1);
    assert.ok(route.includes("updateRun(outcome.runId, { status: \"running\" })"));
  });

  it("the single-item endpoint answers 409 for a batch item", () => {
    const single = source("app/api/approvals/[id]/route.ts");
    assert.ok(single.includes('blocked === "batch"'));
    assert.ok(single.includes("status: 409"));
  });

  it("the lead raises the batch with one push for the whole batch", () => {
    const supervisor = source("lib/agent/supervisor.ts");
    assert.ok(supervisor.includes("await notify({"));
    assert.ok(supervisor.includes("notifyBatchApproval"));
  });
});

// --- Step 6: what merge reports --------------------------------------------

describe("the merge report (step 6)", () => {
  /** Batch items the way merge holds them (state.batchItems). */
  const items = (
    specs: ReadonlyArray<{ status?: BatchItem["status"]; flagged?: boolean }>,
  ): BatchItem[] =>
    specs.map((spec) => ({
      tool: "send_email",
      args: { to: "user@example.com" },
      args_digest: "digest",
      status: spec.status ?? "pending",
      flagged: spec.flagged ?? false,
    }));

  it("partitions the step-8 shape: 7 executed, 3 denied", () => {
    const batchItems = items([
      ...Array.from({ length: 7 }, () => ({ status: "approved" as const })),
      ...Array.from({ length: 3 }, () => ({ status: "denied" as const })),
    ]);

    assert.deepEqual(roundDecisionReport(batchItems), {
      executed: 7,
      denied: 3,
      skipped: 0,
      flagged: 0,
    });
  });

  it("counts expired items as skipped and flagged items apart", () => {
    const batchItems = items([
      { status: "approved" },
      { status: "denied" },
      { status: "expired" },
      { status: "pending", flagged: true },
      // A flagged row past its TTL is still reported as flagged, never as
      // executed or skipped — the flag is the reason it never ran.
      { status: "expired", flagged: true },
    ]);

    assert.deepEqual(roundDecisionReport(batchItems), {
      executed: 1,
      denied: 1,
      skipped: 1,
      flagged: 2,
    });
  });

  it("reports nothing when the round raised no batch", () => {
    assert.equal(roundDecisionReport([]), null);
  });
});
