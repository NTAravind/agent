import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DELEGATION_CAPS,
  checkChildCount,
  checkDepth,
  checkParallel,
  checkPlanSize,
  planByteSize,
  planFitsCap,
} from "@/lib/policy/caps";

/**
 * The delegation caps (ADR §4, checklist 3.5).
 *
 * The values are pinned: depth 2 · 25 children per task · 4 parallel
 * children · 2 revisions · a 64 KiB plan.
 */

describe("delegation caps", () => {
  it("pins the decided cap values", () => {
    assert.equal(DELEGATION_CAPS.maxDelegationDepth, 2);
    assert.equal(DELEGATION_CAPS.maxChildrenPerTask, 25);
    assert.equal(DELEGATION_CAPS.maxParallelChildren, 4);
    assert.equal(DELEGATION_CAPS.maxRevisionsPerTask, 2);
    assert.equal(DELEGATION_CAPS.maxPlanBytes, 64 * 1024);
  });

  it("depth: allows up to the cap, refuses beyond it", () => {
    assert.equal(checkDepth(0), null);
    assert.equal(checkDepth(1), null);
    assert.equal(checkDepth(2), null);
    const violation = checkDepth(3);
    assert.ok(violation);
    assert.equal(violation.cap, "max_delegation_depth");
    assert.equal(violation.limit, 2);
    assert.equal(violation.actual, 3);
    assert.match(violation.message, /depth 3 exceeds the limit of 2/);
  });

  it("children: allows up to 25 in total, refuses beyond it", () => {
    assert.equal(checkChildCount(25), null);
    const violation = checkChildCount(26);
    assert.ok(violation);
    assert.equal(violation.cap, "max_children_per_task");
    assert.equal(violation.limit, 25);
  });

  it("parallel: allows up to 4 at a time, refuses beyond it", () => {
    assert.equal(checkParallel(4), null);
    const violation = checkParallel(5);
    assert.ok(violation);
    assert.equal(violation.cap, "max_parallel_children");
    assert.equal(violation.limit, 4);
  });

  it("plan size: a 64 KiB plan fits, one byte more does not", () => {
    const exact = "x".repeat(64 * 1024);
    assert.equal(planByteSize(exact), 64 * 1024);
    assert.equal(planFitsCap(exact), true);
    assert.equal(checkPlanSize(exact), null);

    const tooBig = "x".repeat(64 * 1024 + 1);
    assert.equal(planFitsCap(tooBig), false);
    const violation = checkPlanSize(tooBig);
    assert.ok(violation);
    assert.equal(violation.cap, "max_plan_bytes");
    assert.equal(violation.limit, 64 * 1024);
    assert.equal(violation.actual, 64 * 1024 + 1);
  });

  it("plan size counts the stored json, not the object", () => {
    // `["aaaa"]` is 8 bytes as JSON — the cap applies to what is stored.
    assert.equal(planByteSize(["aaaa"]), 8);
    assert.equal(planByteSize({ a: "aaaa" }), 12);
    assert.equal(planByteSize(null), 4);
    assert.equal(planByteSize(undefined), 4);
  });

  it("plan size counts utf-8 bytes", () => {
    // "é" is two bytes in utf-8.
    assert.equal(planByteSize("é"), 2);
  });
});
