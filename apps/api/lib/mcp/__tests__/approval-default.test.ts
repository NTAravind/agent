import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decideMcpApproval,
  resolveMcpToolApproval,
  type ApprovalBasis,
} from "@/lib/mcp/approval-default";
import { parseToolAnnotations } from "@/lib/mcp/risk";

/**
 * Phase 3C, Part C — when does an MCP tool run without a human?
 *
 * The rule is deliberately narrow. MCP tools default to approval-required,
 * and only two signals may lower that:
 *
 *   1. the user set this tool's approval for this agent, or
 *   2. a VERIFIED server's `readOnlyHint` annotation, together with the
 *      risk classifier agreeing the tool is low risk.
 *
 * Names and descriptions are not signals (a hostile server writes its own
 * prose), an unverified server's annotation is not a signal, high risk is
 * never a signal, and a mutating tool is never auto-classified.
 */

/** A tool row: name, description, catalog risk and the server's annotations. */
function tool(overrides: Partial<Parameters<typeof resolveMcpToolApproval>[0]["tool"]> = {}) {
  return {
    name: "list_messages",
    description: "List the messages in a folder.",
    risk_level: "low",
    annotations: { readOnlyHint: true },
    ...overrides,
  };
}

describe("the trusted read-only signal", () => {
  it("runs without approval: a verified server, its read-only hint, low risk", () => {
    const result = resolveMcpToolApproval({
      tool: tool(),
      permission: null,
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, false);
    assert.equal(result.basis, "verified-read-only");
    assert.equal(result.riskLevel, "low");
  });

  it("keeps the approval when the server is not on the verified catalog", () => {
    const result = resolveMcpToolApproval({
      tool: tool(),
      permission: null,
      serverVerified: false,
    });

    assert.equal(result.approvalRequired, true);
    assert.equal(result.basis, "catalog-default");
  });

  it("keeps the approval when a tool only LOOKS like a read", () => {
    // The name and the description say "read" — that is the server's own
    // prose, so it is not a signal.
    const result = resolveMcpToolApproval({
      tool: tool({ annotations: null, risk_level: "low" }),
      permission: null,
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, true);
    assert.equal(result.basis, "catalog-default");
    assert.equal(
      result.classifier.riskLevel,
      "low",
      "the classifier may still call it low risk — that is not enough",
    );
  });

  it("keeps the approval when there is no annotation at all", () => {
    const result = resolveMcpToolApproval({
      tool: tool({ annotations: null, risk_level: "medium" }),
      permission: null,
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, true);
    assert.equal(result.basis, "catalog-default");
  });

  it("does not trust a mutating tool that claims to be read-only", () => {
    // A hostile (or careless) server annotates its delete tool read-only.
    const result = resolveMcpToolApproval({
      tool: tool({
        name: "delete_all_messages",
        description: "Delete all messages in the folder.",
        risk_level: "medium",
        annotations: { readOnlyHint: true },
      }),
      permission: null,
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, true);
    assert.notEqual(result.basis, "verified-read-only");
    assert.equal(result.classifier.riskLevel, "high");
  });

  it("does not trust a write tool that claims to be read-only", () => {
    const result = resolveMcpToolApproval({
      tool: tool({
        name: "send_message",
        description: "Send a message to a recipient.",
        risk_level: "medium",
        annotations: { readOnlyHint: true },
      }),
      permission: null,
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, true);
    assert.equal(result.classifier.riskLevel, "medium");
  });

  it("keeps the approval for a high-risk tool, whatever it carries", () => {
    const result = resolveMcpToolApproval({
      tool: tool({ risk_level: "high" }),
      permission: null,
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, true);
    assert.equal(result.basis, "high-risk");
  });
});

describe("the user's own setting", () => {
  it("wins in the 'no approval' direction", () => {
    // An untrusted tool the user explicitly marked as no-approval.
    const result = resolveMcpToolApproval({
      tool: tool({ annotations: null, risk_level: "medium" }),
      permission: { approval_override: false },
      serverVerified: false,
    });

    assert.equal(result.approvalRequired, false);
    assert.equal(result.basis, "user-setting");
  });

  it("wins in the 'approval required' direction", () => {
    // A verified read-only tool the user explicitly wants to be asked about.
    const result = resolveMcpToolApproval({
      tool: tool(),
      permission: { approval_override: true },
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, true);
    assert.equal(result.basis, "user-setting");
  });

  it("is not a decision when the row was merely seeded from the catalog", () => {
    // Attaching an integration seeds a permission row per tool. That row is
    // not a choice: it must not freeze the server's own judgement.
    const result = resolveMcpToolApproval({
      tool: tool(),
      permission: { approval_override: null, approval_required: true },
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, false);
    assert.equal(result.basis, "verified-read-only");
  });

  it("loses to high risk — a high-risk tool always needs a human", () => {
    const result = resolveMcpToolApproval({
      tool: tool({ risk_level: "high" }),
      permission: { approval_override: false },
      serverVerified: true,
    });

    assert.equal(result.approvalRequired, true);
    assert.equal(result.basis, "high-risk");
  });
});

describe("the decision itself", () => {
  it("defaults to approval-required", () => {
    const decision = decideMcpApproval({ riskLevel: "medium" });
    assert.equal(decision.approvalRequired, true);
    assert.equal(decision.basis, "catalog-default");
  });

  it("never trusts a read-only hint without a verified server", () => {
    const decision = decideMcpApproval({
      riskLevel: "low",
      readOnlyHint: true,
      serverVerified: false,
      classifier: { riskLevel: "low", approvalRequired: false },
    });
    assert.equal(decision.approvalRequired, true);
  });

  it("never trusts a read-only hint the classifier disagrees with", () => {
    const decision = decideMcpApproval({
      riskLevel: "low",
      readOnlyHint: true,
      serverVerified: true,
      classifier: { riskLevel: "medium", approvalRequired: true },
    });
    assert.equal(decision.approvalRequired, true);
  });

  it("says why — every basis carries a reason", () => {
    const bases: ApprovalBasis[] = [
      "high-risk",
      "user-setting",
      "verified-read-only",
      "catalog-default",
    ];
    for (const basis of bases) {
      const decision = decideMcpApproval({
        riskLevel: basis === "high-risk" ? "high" : "low",
        ...(basis === "user-setting" ? { userApprovalRequired: true } : {}),
        ...(basis === "verified-read-only"
          ? {
              readOnlyHint: true,
              serverVerified: true,
              classifier: { riskLevel: "low" as const, approvalRequired: false },
            }
          : {}),
      });
      assert.equal(decision.basis, basis);
      assert.ok(decision.reason.length > 0, `${basis} carries a reason`);
    }
  });
});

describe("the annotations we read back", () => {
  it("keeps only the known hints", () => {
    const parsed = parseToolAnnotations({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
      title: "List messages",
      somethingElse: "dropped",
    });

    assert.deepEqual(parsed, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
      title: "List messages",
    });
  });

  it("drops a hint that is not a boolean", () => {
    const parsed = parseToolAnnotations({ readOnlyHint: "true" });
    assert.equal(parsed?.readOnlyHint, undefined);
  });

  it("is null for anything that is not an object", () => {
    assert.equal(parseToolAnnotations(null), null);
    assert.equal(parseToolAnnotations("readOnlyHint"), null);
    assert.equal(parseToolAnnotations(42), null);
    assert.equal(parseToolAnnotations([{ readOnlyHint: true }]), null);
    assert.equal(parseToolAnnotations({}), null);
  });

  it("caps a hostile title", () => {
    const parsed = parseToolAnnotations({ title: "x".repeat(5_000) });
    assert.ok((parsed?.title?.length ?? 0) <= 200);
  });
});
