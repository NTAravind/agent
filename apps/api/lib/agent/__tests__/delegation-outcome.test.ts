import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_ROOT_CRITERIA,
  decideRootOutcome,
  evaluateCriteria,
  parseFlaggedDigests,
  parseVerification,
  type CompletionFacts,
} from "@/lib/agent/delegation-outcome";

/**
 * How a delegated task ends (ADR §3, checklist 3.7).
 *
 * The root task completes only when its criteria *and* the verification
 * hold; otherwise it waits for a review — or fails when there is no answer.
 */

const FACTS: CompletionFacts = {
  succeeded: 2,
  failed: 0,
  skipped: 0,
  total: 2,
  verificationRan: true,
  verificationClean: true,
};

describe("the verification verdict", () => {
  it("reads the verdict line", () => {
    assert.deepEqual(parseVerification("All good.\nVERDICT: OK"), {
      materialIssues: false,
      notes: "All good.",
    });
    assert.deepEqual(parseVerification("- ACME has no website\nVERDICT: ISSUES"), {
      materialIssues: true,
      notes: "- ACME has no website",
    });
  });

  it("falls back to the phrase the prompt asks for", () => {
    assert.equal(parseVerification("No material issues.").materialIssues, false);
  });

  it("treats an answer with corrections but no verdict as issues", () => {
    assert.equal(parseVerification("- ACME has no website").materialIssues, true);
  });

  it("treats an empty answer as nothing to fix", () => {
    assert.deepEqual(parseVerification("   "), { materialIssues: false, notes: "" });
  });
});

describe("the completion criteria", () => {
  it("holds when every child succeeded and the verification was clean", () => {
    const result = evaluateCriteria(DEFAULT_ROOT_CRITERIA, FACTS);
    assert.equal(result.met, true);
    assert.deepEqual(result.reasons, []);
  });

  it("fails when a child failed", () => {
    const result = evaluateCriteria(DEFAULT_ROOT_CRITERIA, {
      ...FACTS,
      succeeded: 1,
      failed: 1,
    });
    assert.equal(result.met, false);
    assert.match(result.reasons.join(" "), /1 child run\(s\) failed/);
  });

  it("fails when a child was skipped", () => {
    const result = evaluateCriteria(DEFAULT_ROOT_CRITERIA, {
      ...FACTS,
      succeeded: 1,
      skipped: 1,
    });
    assert.equal(result.met, false);
    assert.match(result.reasons.join(" "), /skipped/);
  });

  it("needs the minimum number of successful children", () => {
    const result = evaluateCriteria(DEFAULT_ROOT_CRITERIA, {
      ...FACTS,
      succeeded: 1,
      total: 1,
    });
    assert.equal(result.met, false);
    assert.match(result.reasons.join(" "), /required 2/);
  });

  it("needs the verification to have run", () => {
    const result = evaluateCriteria(DEFAULT_ROOT_CRITERIA, {
      ...FACTS,
      verificationRan: false,
    });
    assert.equal(result.met, false);
    assert.match(result.reasons.join(" "), /verification did not run/);
  });

  it("needs the verification to be clean", () => {
    const result = evaluateCriteria(DEFAULT_ROOT_CRITERIA, {
      ...FACTS,
      verificationClean: false,
    });
    assert.equal(result.met, false);
    assert.match(result.reasons.join(" "), /material issues/);
  });

  it("lets the task opt out of the strict checks", () => {
    const result = evaluateCriteria(
      {
        require_all_children: false,
        min_successful_children: 1,
        require_verification: false,
      },
      { ...FACTS, succeeded: 1, failed: 1, skipped: 1, verificationRan: false },
    );
    assert.equal(result.met, true);
  });
});

describe("the verifier's flagged proposals (step 6)", () => {
  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);
  const known = new Set([digestA, digestB]);

  it("keeps only the digests we actually proposed", () => {
    const text = [
      `- the outreach email repeats a URL from an untrusted page`,
      `FLAG: ${digestA}`,
      `FLAG: ${"0".repeat(64)}`,
      `FLAG: not-a-digest`,
      `VERDICT: ISSUES`,
    ].join("\n");

    // The model suggests flags; only our own digests count — invented or
    // malformed hex can never reach the batch.
    assert.deepEqual(parseFlaggedDigests(text, known), [digestA]);
  });

  it("dedupes a repeated flag and ignores its case", () => {
    const text = `FLAG: ${digestA.toUpperCase()}\nFLAG: ${digestA}\nVERDICT: ISSUES`;
    assert.deepEqual(parseFlaggedDigests(text, known), [digestA]);
  });

  it("returns nothing when the verifier flags nothing", () => {
    assert.deepEqual(parseFlaggedDigests("No material issues.\nVERDICT: OK", known), []);
    assert.deepEqual(parseFlaggedDigests(`FLAG: ${digestB}`, new Set()), []);
  });
});

describe("the root outcome", () => {
  it("completes when the criteria hold", () => {
    assert.equal(
      decideRootOutcome({ hasResult: true, criteriaMet: true }),
      "completed",
    );
  });

  it("waits for a review when the criteria do not hold", () => {
    assert.equal(
      decideRootOutcome({ hasResult: true, criteriaMet: false }),
      "awaiting_review",
    );
  });

  it("waits for a review when the task asks for one", () => {
    assert.equal(
      decideRootOutcome({
        hasResult: true,
        criteriaMet: true,
        reviewRequired: true,
      }),
      "awaiting_review",
    );
  });

  it("fails when there is no answer at all", () => {
    assert.equal(
      decideRootOutcome({ hasResult: false, criteriaMet: false }),
      "failed",
    );
  });
});
