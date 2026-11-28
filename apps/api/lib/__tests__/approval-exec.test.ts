import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { approvalExecutionKey, approvalInputDigest } from "@/lib/approval-digest";
import {
  executeApprovedCall,
  inMemoryToolEffectLedger,
} from "@/lib/approval-exec";

/**
 * The execution side of the approval lifecycle: run the effect at most once
 * per execution key, then consume the approval — exactly once.
 */

const RUN_ID = "run-1";
const TOOL = "create_task";

/** A consume that behaves like the conditional update in the database. */
function fakeConsume() {
  let consumedAt: string | null = null;
  let consumes = 0;
  return {
    state: () => consumedAt,
    consumes: () => consumes,
    consume: async (id: string) => {
      if (consumedAt) return false;
      consumedAt = new Date().toISOString();
      consumes += 1;
      void id;
      return true;
    },
  };
}

function keyFor(args: unknown): string {
  return approvalExecutionKey(RUN_ID, TOOL, approvalInputDigest(args));
}

describe("execution idempotency", () => {
  it("runs the effect once and consumes the approval exactly once", async () => {
    const ledger = inMemoryToolEffectLedger();
    const consume = fakeConsume();
    let runs = 0;

    const outcome = await executeApprovedCall({
      key: keyFor({ title: "Buy milk" }),
      tool: TOOL,
      approvalId: "approval-1",
      effect: async () => {
        runs += 1;
        return { id: "task-1" };
      },
      ledger,
      consume: consume.consume,
    });

    assert.equal(runs, 1);
    assert.equal(outcome.deduplicated, false);
    assert.equal(outcome.consumed, true);
    assert.equal(consume.consumes(), 1);
  });

  it("does not run the effect twice after a crash before the consume write", async () => {
    const ledger = inMemoryToolEffectLedger();
    const consume = fakeConsume();
    let runs = 0;

    const effect = async () => {
      runs += 1;
      return { id: "task-1" };
    };

    // First attempt: the effect ran and was recorded, but the process died
    // before the approval was consumed.
    await assert.rejects(
      executeApprovedCall({
        key: keyFor({ title: "Buy milk" }),
        tool: TOOL,
        approvalId: "approval-1",
        effect,
        ledger,
        consume: async () => {
          throw new Error("crash before the consume write");
        },
      }),
      /crash before the consume write/,
    );
    assert.equal(runs, 1);

    // The retry re-enters at the exec node: the recorded effect is replayed
    // instead of creating a second row.
    const retry = await executeApprovedCall({
      key: keyFor({ title: "Buy milk" }),
      tool: TOOL,
      approvalId: "approval-1",
      effect,
      ledger,
      consume: consume.consume,
    });

    assert.equal(runs, 1, "the effect must not run twice");
    assert.equal(retry.deduplicated, true);
    assert.deepEqual(retry.output, { id: "task-1" });
    assert.equal(retry.consumed, true);
    // The approval ends consumed exactly once.
    assert.equal(consume.consumes(), 1);
    assert.ok(consume.state());
  });

  it("allows a retry after a failed execution, with the same key", async () => {
    const ledger = inMemoryToolEffectLedger();
    const consume = fakeConsume();
    let runs = 0;

    const effect = async () => {
      runs += 1;
      if (runs === 1) throw new Error("tool failed");
      return { id: "task-1" };
    };

    await assert.rejects(
      executeApprovedCall({
        key: keyFor({ title: "Buy milk" }),
        tool: TOOL,
        approvalId: "approval-1",
        effect,
        ledger,
        consume: consume.consume,
      }),
      /tool failed/,
    );

    // The failure consumed nothing and recorded no effect: the decision is
    // still valid and the retry may run the same call again.
    assert.equal(consume.consumes(), 0);
    assert.equal(consume.state(), null);

    const retry = await executeApprovedCall({
      key: keyFor({ title: "Buy milk" }),
      tool: TOOL,
      approvalId: "approval-1",
      effect,
      ledger,
      consume: consume.consume,
    });

    assert.equal(runs, 2);
    assert.equal(retry.deduplicated, false);
    assert.equal(consume.consumes(), 1);
  });

  it("does not de-duplicate calls without an execution key", async () => {
    const ledger = inMemoryToolEffectLedger();
    let runs = 0;
    const effect = async () => {
      runs += 1;
      return { id: "task-1" };
    };

    await executeApprovedCall({
      key: null,
      tool: "list_tasks",
      approvalId: null,
      effect,
      ledger,
      consume: async () => true,
    });
    await executeApprovedCall({
      key: null,
      tool: "list_tasks",
      approvalId: null,
      effect,
      ledger,
      consume: async () => true,
    });

    assert.equal(runs, 2);
  });
});

describe("the execution key K", () => {
  it("is derived from the run, the tool and the argument digest", () => {
    const digest = approvalInputDigest({ title: "Buy milk" });
    const key = approvalExecutionKey(RUN_ID, TOOL, digest);
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(key, approvalExecutionKey(RUN_ID, TOOL, digest));
    assert.notEqual(key, approvalExecutionKey("run-2", TOOL, digest));
    assert.notEqual(key, approvalExecutionKey(RUN_ID, "create_event", digest));
  });

  it("is stable across key order", () => {
    assert.equal(
      approvalExecutionKey(RUN_ID, TOOL, approvalInputDigest({ a: 1, b: 2 })),
      approvalExecutionKey(RUN_ID, TOOL, approvalInputDigest({ b: 2, a: 1 })),
    );
  });
});
