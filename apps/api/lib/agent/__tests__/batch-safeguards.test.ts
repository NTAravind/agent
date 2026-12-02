import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ProposedAction } from "@agent/shared";

import { approvalInputDigest } from "@/lib/approval-digest";
import {
  raiseApprovalBatch,
  type ApprovalBatchStore,
  type BatchRowInsert,
} from "@/lib/agent/approval-batch";
import {
  defaultSchemaFor,
  distinctTargetCount,
  extractTargets,
  filterBatchProposals,
  flagReasonMarker,
  MAX_BATCH_ITEMS,
  parseFlagReason,
  validateProposalArgs,
} from "@/lib/agent/batch-safeguards";

/**
 * Phase 3B follow-up, step 3 — the deterministic batch safeguards.
 *
 * The verifier is a model, so these checks are code, never a prompt:
 * schema and size validation before the card is built, target extraction
 * for the provenance and duplicate flags, and the numbers the approve-all
 * `confirm` restates. Flags ride in the row's `reason` as a trailing
 * marker so no migration remembers *why* a row is flagged.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const ROOT_TASK = "33333333-3333-4333-8333-333333333333";
const CHILD_TASK = "44444444-4444-4444-8444-444444444444";
const CHILD_RUN = "55555555-5555-4555-8555-555555555555";
const LIST_ID = "99999999-9999-4999-8999-999999999999";

/** A round proposal with a stable digest, attributed to a child. */
function proposal(
  tool: string,
  args: Record<string, unknown>,
  rationale = "Send the outreach email the user asked for",
): ProposedAction {
  return {
    tool,
    args,
    args_digest: approvalInputDigest(args),
    rationale,
    child_task_id: CHILD_TASK,
    child_run_id: CHILD_RUN,
  };
}

/** A fake batch store: proposals in, one insert recorded. */
function fakeStore(proposals: ProposedAction[]) {
  const inserts: BatchRowInsert[][] = [];
  const store: ApprovalBatchStore = {
    findRunBatch: async () => [],
    insertBatch: async (batch) => {
      inserts.push(batch);
    },
    loadScopeProposals: async () => proposals,
  };
  return { store, inserts };
}

describe("target extraction (step 3)", () => {
  it("extracts to/cc/bcc from the mock send tool, normalized and deduped", () => {
    assert.deepEqual(
      extractTargets("send_email", {
        to: " Alice@Example.COM ",
        cc: ["bob@example.com", " bob@example.com ", "carol@example.com"],
        subject: "Hello",
      }),
      ["alice@example.com", "bob@example.com", "carol@example.com"],
    );
  });

  it("falls back to the generic target keys for an unregistered tool", () => {
    // An MCP send tool is not in the registry — `recipient` still extracts.
    assert.deepEqual(
      extractTargets("mcp_composio_send_email", { recipient: "Carol@X.com" }),
      ["carol@x.com"],
    );
  });

  it("reads the url for fetch_page and nothing else", () => {
    assert.deepEqual(
      extractTargets("fetch_page", { url: "https://Example.com/a", target: "ignored" }),
      ["https://example.com/a"],
      "the registry speaks for a registered tool, not the generic keys",
    );
  });

  it("extracts nothing for a tool with no outbound target", () => {
    assert.deepEqual(extractTargets("create_task", { listId: LIST_ID, title: "Hi" }), []);
    assert.deepEqual(extractTargets("send_email", null), []);
    assert.deepEqual(extractTargets("send_email", ["a@example.com"]), []);
  });

  it("never splits a comma-joined string into addresses", () => {
    assert.deepEqual(
      extractTargets("send_email", { to: "a@example.com, b@example.com" }),
      ["a@example.com, b@example.com"],
      "the target is compared literally — no clever splitting",
    );
  });
});

describe("flag reason markers (step 3)", () => {
  it("round-trips a marker through the row's reason", () => {
    assert.equal(
      parseFlagReason(`Send it${flagReasonMarker("target_not_in_research")}`),
      "target_not_in_research",
    );
    assert.equal(
      parseFlagReason(`Send it${flagReasonMarker("duplicate_target")}`),
      "duplicate_target",
    );
    // A reason that is only the marker (no rationale) still parses.
    assert.equal(parseFlagReason(flagReasonMarker("duplicate_target")), "duplicate_target");
  });

  it("reads a plain or verify reason as not-safeguards-flagged", () => {
    assert.equal(parseFlagReason("Send the outreach email the user asked for"), null);
    assert.equal(parseFlagReason(null), null);
    assert.equal(parseFlagReason(undefined), null);
    // A marker that is not trailing does not belong to this row.
    assert.equal(parseFlagReason("[flag:duplicate_target] and then some text"), null);
  });
});

describe("schema and size validation (step 3)", () => {
  it("accepts args that fit and match the tool's schema", () => {
    // The mock send tool is not in the catalog: no schema, size-checked only.
    assert.deepEqual(validateProposalArgs("send_email", { to: "a@example.com" }), { ok: true });
    assert.deepEqual(
      validateProposalArgs("create_task", { listId: LIST_ID, title: "Outreach" }),
      { ok: true },
    );
  });

  it("drops a proposal whose args fail the tool's schema", () => {
    const verdict = validateProposalArgs("create_task", { title: "Missing list" });
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.match(verdict.reason, /create_task schema/);
  });

  it("drops a field over the 16 KiB cap", () => {
    const verdict = validateProposalArgs("send_email", {
      to: "a@example.com",
      subject: "x".repeat(16 * 1024 + 1),
    });
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.match(verdict.reason, /"subject" exceeds the 16384-byte cap/);
  });

  it("drops args over the 64 KiB total cap", () => {
    // Five 14 KiB fields: over the total, each individually under the field cap.
    const verdict = validateProposalArgs("send_email", {
      a: "x".repeat(14 * 1024),
      b: "y".repeat(14 * 1024),
      c: "z".repeat(14 * 1024),
      d: "w".repeat(14 * 1024),
      e: "v".repeat(14 * 1024),
    });
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.match(verdict.reason, /65536-byte cap/);
  });

  it("size-checks only when the catalog has no schema (MCP tools)", () => {
    assert.equal(defaultSchemaFor("mcp_composio_send_email"), null);
    assert.deepEqual(
      validateProposalArgs("mcp_composio_send_email", { anything: true }),
      { ok: true },
      "an MCP tool has no server-side validator — accepted as-is, like the gate",
    );
    // …and an explicit null schema skips the schema half on purpose.
    assert.deepEqual(validateProposalArgs("create_task", { title: "x" }, null), { ok: true });
  });
});

describe("the pre-card filter (step 3)", () => {
  it("keeps a proposal whose target appears in the recorded research", () => {
    const { kept, dropped } = filterBatchProposals({
      proposals: [proposal("send_email", { to: "alice@example.com", subject: "Hi" })],
      corpus: ["Found alice@example.com in the directory."],
    });

    assert.equal(dropped.length, 0);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].flagReason, undefined);
  });

  it("flags a target that appears nowhere in the research", () => {
    const { kept } = filterBatchProposals({
      proposals: [proposal("send_email", { to: "stranger@example.com" })],
      corpus: ["Contacted bob@example.com about the order."],
    });

    assert.equal(kept[0].flagReason, "target_not_in_research");
  });

  it("flags against an empty corpus too — omitting evidence is not a pass", () => {
    const { kept } = filterBatchProposals({
      proposals: [proposal("send_email", { to: "stranger@example.com" })],
    });

    assert.equal(kept[0].flagReason, "target_not_in_research");
  });

  it("never flags a proposal with no outbound target", () => {
    const { kept } = filterBatchProposals({
      proposals: [proposal("create_task", { listId: LIST_ID, title: "Outreach" })],
      corpus: [],
    });

    assert.equal(kept[0].flagReason, undefined);
  });

  it("flags every proposal that shares a target", () => {
    const { kept } = filterBatchProposals({
      proposals: [
        proposal("send_email", { to: "alice@example.com", subject: "One" }),
        proposal("send_email", { to: "alice@example.com", subject: "Two" }),
        proposal("send_email", { to: "bob@example.com", subject: "Three" }),
      ],
      corpus: ["alice@example.com and bob@example.com"],
    });

    assert.deepEqual(
      kept.map((entry) => entry.flagReason),
      ["duplicate_target", "duplicate_target", undefined],
      "both members of the shared-target group are flagged",
    );
  });

  it("reports research absence before duplication", () => {
    const { kept } = filterBatchProposals({
      proposals: [
        proposal("send_email", { to: "ghost@example.com", subject: "One" }),
        proposal("send_email", { to: "ghost@example.com", subject: "Two" }),
      ],
      corpus: [],
    });

    assert.deepEqual(
      kept.map((entry) => entry.flagReason),
      ["target_not_in_research", "target_not_in_research"],
    );
  });

  it("lets verify's verdict dominate — no marker on a verify-flagged digest", () => {
    const flagged = proposal("send_email", { to: "stranger@example.com" });

    const { kept } = filterBatchProposals({
      proposals: [flagged],
      corpus: [],
      flaggedDigests: [flagged.args_digest],
    });

    assert.equal(
      kept[0].flagReason,
      undefined,
      "verify flagged it: the row stays verify-flagged, never decidable",
    );
  });

  it("drops schema-invalid proposals and reports why", () => {
    const { kept, dropped } = filterBatchProposals({
      proposals: [
        proposal("create_task", { title: "no list" }),
        proposal("send_email", { to: "alice@example.com" }),
      ],
      corpus: ["alice@example.com"],
    });

    assert.equal(kept.length, 1);
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0].tool, "create_task");
    assert.match(dropped[0].reason, /schema/);
    assert.equal(dropped[0].digest, approvalInputDigest({ title: "no list" }));
  });

  it("caps the batch at 25 items, in proposal order", () => {
    const proposals = Array.from({ length: 28 }, (_, index) =>
      proposal("send_email", { to: `user${index}@example.com`, subject: `Hi ${index}` }),
    );
    const corpus = proposals.map((entry) => String((entry.args as { to: string }).to));

    const { kept, dropped } = filterBatchProposals({ proposals, corpus });

    assert.equal(kept.length, MAX_BATCH_ITEMS);
    assert.deepEqual(
      kept.map((entry) => (entry.proposal.args as { to: string }).to),
      proposals.slice(0, MAX_BATCH_ITEMS).map((entry) => (entry.args as { to: string }).to),
      "the first 25 survive, in proposal order",
    );
    assert.equal(dropped.length, 3);
    assert.match(dropped[0].reason, /25-item batch cap/);
  });
});

describe("the approve-all target count (step 3)", () => {
  it("counts distinct targets across rows, not rows", () => {
    assert.equal(
      distinctTargetCount([
        { tool_name: "send_email", args: { to: "a@example.com" } },
        { tool_name: "send_email", args: { to: "a@example.com" } },
        { tool_name: "send_email", args: { to: "b@example.com" } },
        { tool_name: "create_task", args: { listId: LIST_ID, title: "x" } },
        { tool_name: null, args: { to: "a@example.com" } },
      ]),
      2,
    );
  });
});

describe("raiseApprovalBatch applies the safeguards (step 3)", () => {
  it("writes the provenance flag into the row, marker and all", async () => {
    const { store, inserts } = fakeStore([
      proposal("send_email", { to: "alice@example.com", subject: "Hi" }),
      proposal("send_email", { to: "stranger@example.com", subject: "Hi" }),
    ]);

    const batch = await raiseApprovalBatch({
      runId: RUN,
      userId: USER,
      rootTaskId: ROOT_TASK,
      store,
      corpus: ["alice@example.com"],
    });

    assert.ok(batch.batchId);
    assert.equal(batch.created, true);
    assert.equal(batch.dropped.length, 0);

    const rows = inserts[0];
    assert.equal(rows.length, 2);
    assert.equal(rows[0].flagged, false);
    assert.equal(rows[0].reason, "Send the outreach email the user asked for");
    assert.equal(rows[1].flagged, true);
    assert.match(
      rows[1].reason ?? "",
      /\[flag:target_not_in_research\]$/,
      "the marker rides at the end of the row's reason",
    );

    // The flagged row never holds the batch open, but is still counted.
    assert.equal(batch.summary.pending, 1);
    assert.equal(batch.summary.flagged, 1);
    assert.equal(batch.summary.decided, false);
  });

  it("raises a verify-flagged row flagged with NO marker", async () => {
    const flagged = proposal("send_email", { to: "alice@example.com", subject: "Hi" });
    const { store, inserts } = fakeStore([flagged]);

    const batch = await raiseApprovalBatch({
      runId: RUN,
      userId: USER,
      rootTaskId: ROOT_TASK,
      store,
      corpus: ["alice@example.com"],
      flaggedDigests: [flagged.args_digest],
    });

    assert.ok(batch.batchId);
    const [row] = inserts[0];
    assert.equal(row.flagged, true);
    assert.equal(row.reason, flagged.rationale, "verify's verdict carries no marker");
    assert.equal(parseFlagReason(row.reason), null);
  });

  it("reports dropped proposals and raises nothing when all are dropped", async () => {
    const { store, inserts } = fakeStore([proposal("create_task", { title: "no list" })]);

    const batch = await raiseApprovalBatch({
      runId: RUN,
      userId: USER,
      rootTaskId: ROOT_TASK,
      store,
      corpus: [],
    });

    assert.equal(batch.batchId, null);
    assert.equal(batch.created, false);
    assert.equal(batch.dropped.length, 1);
    assert.equal(batch.dropped[0].tool, "create_task");
    assert.match(batch.dropped[0].reason, /schema/);
    assert.equal(inserts.length, 0, "a dropped proposal never becomes a row");
  });

  it("raises the survivors when only some proposals are dropped", async () => {
    const { store, inserts } = fakeStore([
      proposal("send_email", { to: "alice@example.com", subject: "Hi" }),
      proposal("create_task", { title: "no list" }),
    ]);

    const batch = await raiseApprovalBatch({
      runId: RUN,
      userId: USER,
      rootTaskId: ROOT_TASK,
      store,
      corpus: ["alice@example.com"],
    });

    assert.ok(batch.batchId);
    assert.equal(inserts[0].length, 1, "only the valid proposal becomes a row");
    assert.equal(batch.dropped.length, 1);
    assert.equal(batch.dropped[0].tool, "create_task");
  });
});
