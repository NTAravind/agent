import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { approvalInputDigest } from "@/lib/approval-digest";
import {
  inspectApprovalForCall,
  resolveApprovalForCall,
  type ApprovalGateStore,
} from "@/lib/approval-gate";
import type { ApprovalRow } from "@/lib/approvals";

/**
 * The gate's rules, exercised without a database.
 *
 * The store is an in-memory stand-in for the `approvals` table: rows carry
 * the same fields, the lookups use the same keys (`run_id`, `tool_name`,
 * `args_digest`, newest first) and a legacy row is one without a digest.
 */

const RUN_ID = "run-1";
const USER_ID = "user-1";

type FakeStore = {
  rows: ApprovalRow[];
  store: ApprovalGateStore;
};

function fakeStore(options: { now?: number } = {}): FakeStore {
  const now = options.now ?? Date.now();
  const rows: ApprovalRow[] = [];
  let counter = 0;

  const newest = (matches: ApprovalRow[]) =>
    [...matches].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0] ?? null;

  const store: ApprovalGateStore = {
    async findByDigest({ runId, toolName, argsDigest }) {
      return newest(
        rows.filter(
          (row) =>
            row.run_id === runId &&
            row.tool_name === toolName &&
            row.args_digest === argsDigest,
        ),
      );
    },
    async findLegacy({ runId, toolName }) {
      return newest(
        rows.filter(
          (row) =>
            row.run_id === runId &&
            row.tool_name === toolName &&
            row.args_digest === null,
        ),
      );
    },
    async create(input) {
      counter += 1;
      const row: ApprovalRow = {
        id: `approval-${counter}`,
        user_id: input.userId,
        run_id: input.runId,
        tool_name: input.toolName,
        args: input.args,
        args_digest: input.argsDigest,
        reason: input.reason ?? null,
        status: "pending",
        consumed_at: null,
        decided_at: null,
        created_at: new Date(now + counter).toISOString(),
        expires_at: new Date(now + 86_400_000).toISOString(),
        flagged: false,
      };
      rows.push(row);
      return row;
    },
    async expire(id) {
      const row = rows.find((entry) => entry.id === id);
      if (row) {
        row.status = "expired";
        row.decided_at = new Date(now).toISOString();
      }
    },
  };

  return { rows, store };
}

/** A legacy row: created before the argument binding existed. */
function legacyRow(args: unknown, status: ApprovalRow["status"]): ApprovalRow {
  const now = Date.now();
  return {
    id: "legacy-1",
    user_id: USER_ID,
    run_id: RUN_ID,
    tool_name: "write_note",
    args,
    args_digest: null,
    reason: null,
    status,
    consumed_at: null,
    decided_at: null,
    created_at: new Date(now - 1_000).toISOString(),
    expires_at: new Date(now + 86_400_000).toISOString(),
    flagged: false,
  };
}

async function resolve(
  store: ApprovalGateStore,
  args: unknown,
  toolName = "write_note",
  now?: number,
) {
  return await resolveApprovalForCall(
    { userId: USER_ID, runId: RUN_ID, toolName, args },
    store,
    now,
  );
}

describe("approval argument binding", () => {
  it("never authorizes a different call with the same tool", async () => {
    const { rows, store } = fakeStore();

    const first = await resolve(store, { path: "a.md" });
    assert.equal(first.kind, "park");
    assert.equal(rows.length, 1);

    // The user approves A.
    rows[0].status = "approved";
    rows[0].decided_at = new Date().toISOString();

    // B is a different call: it needs its own decision.
    const second = await resolve(store, { path: "b.md" });
    assert.equal(second.kind, "park");
    assert.notEqual(second.kind === "park" ? second.approval.id : null, rows[0].id);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].status, "pending");
    // A is untouched by B's request.
    assert.equal(rows[0].status, "approved");
  });

  it("authorizes one execution; a later identical call needs a new approval", async () => {
    const { rows, store } = fakeStore();

    const first = await resolve(store, { path: "a.md" });
    assert.equal(first.kind, "park");
    rows[0].status = "approved";

    // The approved call executed: the approval was consumed.
    rows[0].consumed_at = new Date().toISOString();

    const second = await resolve(store, { path: "a.md" });
    assert.equal(second.kind, "park");
    assert.equal(rows.length, 2);
    assert.equal(rows[1].status, "pending");
    assert.notEqual(rows[1].id, rows[0].id);
  });

  it("keeps a denied call denied", async () => {
    const { rows, store } = fakeStore();

    await resolve(store, { path: "a.md" });
    rows[0].status = "denied";

    const second = await resolve(store, { path: "a.md" });
    assert.equal(second.kind, "deny");
    assert.equal(second.kind === "deny" ? second.status : null, "denied");
    // No new card: the user already said no.
    assert.equal(rows.length, 1);
  });

  it("keeps ten distinct calls apart", async () => {
    const { rows, store } = fakeStore();

    const created: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const outcome = await resolve(store, { path: `note-${index}.md` });
      assert.equal(outcome.kind, "park");
      const row = rows[rows.length - 1];
      created.push(row.id);
      row.status = "approved";
    }
    assert.equal(rows.length, 10);

    // Each call finds its own approval — never another call's.
    for (let index = 0; index < 10; index += 1) {
      const outcome = await resolve(store, { path: `note-${index}.md` });
      assert.equal(outcome.kind, "allow");
      assert.equal(outcome.kind === "allow" ? outcome.approval?.id : null, created[index]);
    }
    assert.equal(rows.length, 10);
  });

  it("treats the same arguments in a different key order as one call", async () => {
    const { rows, store } = fakeStore();

    const first = await resolve(store, { path: "a.md", depth: 2 });
    const second = await resolve(store, { depth: 2, path: "a.md" });

    assert.equal(approvalInputDigest({ path: "a.md", depth: 2 }), approvalInputDigest({ depth: 2, path: "a.md" }));
    assert.equal(first.kind, "park");
    assert.equal(second.kind, "park");
    assert.equal(second.kind === "park" ? second.approval.id : null, rows[0].id);
    assert.equal(rows.length, 1);
  });

  it("denies an expired pending row and opens a fresh one for the next call", async () => {
    const now = Date.now();
    const { rows, store } = fakeStore({ now });

    await resolve(store, { path: "a.md" }, "write_note", now);
    // The card was abandoned: its TTL passed while it was still pending.
    rows[0].expires_at = new Date(now - 1_000).toISOString();

    const expired = await resolve(store, { path: "a.md" }, "write_note", now);
    assert.equal(expired.kind, "deny");
    assert.equal(expired.kind === "deny" ? expired.status : null, "expired");
    assert.equal(rows[0].status, "expired");

    // A later call may open a new request — the old row left the open set,
    // so the partial unique index does not block it.
    const fresh = await resolve(store, { path: "a.md" }, "write_note", now);
    assert.equal(fresh.kind, "park");
    assert.equal(rows.length, 2);
    assert.equal(rows[1].status, "pending");
  });
});

describe("legacy approvals (no argument digest)", () => {
  it("keeps the old lookup for a pending legacy row", async () => {
    const { rows, store } = fakeStore();
    rows.push(legacyRow({ path: "a.md" }, "pending"));

    const outcome = await resolve(store, { path: "a.md" });
    assert.equal(outcome.kind, "park");
    assert.equal(outcome.kind === "park" ? outcome.approval.id : null, "legacy-1");
    // No second card was opened for the parked run.
    assert.equal(rows.length, 1);
  });

  it("never lets an approved legacy row authorize a new call", async () => {
    const { rows, store } = fakeStore();
    rows.push(legacyRow({ path: "a.md" }, "approved"));

    // The call the legacy row was created for is still authorized.
    const same = await resolve(store, { path: "a.md" });
    assert.equal(same.kind, "allow");
    assert.equal(same.kind === "allow" ? same.approval?.id : null, "legacy-1");

    // A different call is not: it needs a new decision.
    const other = await resolve(store, { path: "b.md" });
    assert.equal(other.kind, "park");
    assert.equal(other.kind === "park" ? other.approval.id : null, rows[1].id);
    assert.equal(rows.length, 2);
  });

  it("does not let a consumed legacy row authorize again", async () => {
    const { rows, store } = fakeStore();
    const row = legacyRow({ path: "a.md" }, "approved");
    row.consumed_at = new Date().toISOString();
    rows.push(row);

    const outcome = await resolve(store, { path: "a.md" });
    assert.equal(outcome.kind, "park");
    assert.equal(rows.length, 2);
  });
});

describe("approval inspection", () => {
  it("reports an approved, unconsumed row as usable", async () => {
    const { rows, store } = fakeStore();
    rows.push(legacyRow({ path: "a.md" }, "approved"));

    const inspected = await inspectApprovalForCall(
      { runId: RUN_ID, toolName: "write_note", args: { path: "a.md" } },
      store,
    );
    assert.equal(inspected.state, "allow");
  });
});
