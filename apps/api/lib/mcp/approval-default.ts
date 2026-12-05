import {
  classifyToolRisk,
  parseToolAnnotations,
  type ToolAnnotations,
  type ToolRisk,
} from "@/lib/mcp/risk";

/**
 * When does an MCP tool need a human decision before it runs? (Phase 3C,
 * Part C.)
 *
 * The spec rule is simple: **MCP tools default to approval-required**. That
 * default is what made unattended runs useless — a harmless inbox read in a
 * cron routine was auto-denied, because the routine had nobody to ask.
 *
 * The default is narrowed in exactly two cases, and both are *server*
 * decisions:
 *
 * - **`user-setting`** — the human set this tool's approval for this agent
 *   (`agent_mcp_tool_permissions.approval_override`). Their value always
 *   wins: the automatic signal never turns their "yes" into a "no", and
 *   their "no" is a deliberate choice, not an inference.
 * - **`verified-read-only`** — the server is on the verified catalog
 *   (`mcp_servers.is_verified`), the tool carries the server's
 *   `readOnlyHint` annotation, **and** the existing risk classifier agrees
 *   the tool is low risk.
 *
 * Everything else keeps its approval:
 *
 * - a **name or a description** that looks like a read is not a signal — a
 *   hostile server writes its own prose, so the classifier's verb scan may
 *   inform the risk level but never the approval default on its own;
 * - an **unverified** server's annotation is not a signal — anyone can add a
 *   server to the catalog;
 * - a **high-risk** tool always needs a human, whatever else it carries;
 * - a **mutating** tool is never auto-classified: if the classifier
 *   disagrees with the annotation, the annotation loses.
 *
 * The order below is the whole policy. It fails closed: the first rule that
 * matches decides, and the default (no rule matched) is "approval required".
 */

/** Why a tool does (or does not) need an approval. */
export type ApprovalBasis =
  | "high-risk"
  | "user-setting"
  | "verified-read-only"
  | "catalog-default";

/** The decision plus the reason it was reached. */
export type ApprovalDecision = {
  approvalRequired: boolean;
  basis: ApprovalBasis;
  /** One sentence — the run timeline and the tools UI show this. */
  reason: string;
};

/** The human-readable text per basis (the timeline's "why"). */
export const APPROVAL_BASIS_TEXT: Record<ApprovalBasis, string> = {
  "high-risk": "high-risk tool — always needs approval",
  "user-setting": "the user's own setting for this tool",
  "verified-read-only":
    "verified read-only tool (server annotation + low risk, no destructive or write verbs)",
  "catalog-default": "MCP tools default to approval-required",
};

export type RiskLevel = "low" | "medium" | "high";

/**
 * The decision, given the four facts the server knows.
 *
 * `userApprovalRequired` is `null`/`undefined` when the human has never
 * configured this tool for this agent — that is the only case where the
 * automatic signal may speak.
 */
export function decideMcpApproval(input: {
  /** The effective risk level of the tool for this agent. */
  riskLevel: RiskLevel;
  /** The human's per-agent setting; null/undefined = no row. */
  userApprovalRequired?: boolean | null;
  /** The server's persisted `readOnlyHint` annotation. */
  readOnlyHint?: boolean | null;
  /** Whether the server is on the verified catalog. */
  serverVerified?: boolean | null;
  /**
   * The classifier's verdict for the tool, re-derived from the persisted
   * inputs (name, description, annotations).
   */
  classifier?: Pick<ToolRisk, "riskLevel" | "approvalRequired"> | null;
}): ApprovalDecision {
  // 1. High risk always needs a human — whatever else it carries.
  if (input.riskLevel === "high") {
    return {
      approvalRequired: true,
      basis: "high-risk",
      reason: APPROVAL_BASIS_TEXT["high-risk"],
    };
  }

  // 2. A human's own setting always wins.
  if (typeof input.userApprovalRequired === "boolean") {
    return {
      approvalRequired: input.userApprovalRequired,
      basis: "user-setting",
      reason: input.userApprovalRequired
        ? "the user requires approval for this tool"
        : "the user marked this tool as no-approval",
    };
  }

  // 3. The trusted read-only signal: a verified server, its own read-only
  //    annotation, and the classifier agreeing the tool is low risk. The
  //    effective risk must be low too — a stale or lowered risk level is
  //    not a signal.
  const trusted =
    input.riskLevel === "low" &&
    input.readOnlyHint === true &&
    input.serverVerified === true &&
    input.classifier?.riskLevel === "low" &&
    input.classifier?.approvalRequired === false;
  if (trusted) {
    return {
      approvalRequired: false,
      basis: "verified-read-only",
      reason: APPROVAL_BASIS_TEXT["verified-read-only"],
    };
  }

  // 4. Everything else keeps its approval.
  return {
    approvalRequired: true,
    basis: "catalog-default",
    reason: APPROVAL_BASIS_TEXT["catalog-default"],
  };
}

/** The catalog's risk level, normalized (anything unknown → null). */
function normalizeRisk(value: string | null | undefined): RiskLevel | null {
  return value === "low" || value === "medium" || value === "high" ? value : null;
}

/** The stricter of two risk levels (high dominates, always). */
function stricterRisk(a: RiskLevel | null, b: RiskLevel | null): RiskLevel | null {
  if (a === "high" || b === "high") return "high";
  if (a === "medium" || b === "medium") return "medium";
  if (a === "low" || b === "low") return "low";
  return null;
}

/** The pieces of a cached tool row the decision needs. */
export type McpToolRowLike = {
  /** The tool's external id — what the classifier scans. */
  name: string;
  description: string;
  /** The catalog's risk level (the classifier's verdict at discovery). */
  risk_level?: string | null;
  /** The server's annotations, as stored (untrusted). */
  annotations?: unknown;
};

/** The per-agent permission row (the human's setting), when there is one. */
export type McpPermissionRowLike = {
  /**
   * The user's **explicit** decision: true = approval required, false = no
   * approval, null = no choice (the server may decide).
   */
  approval_override?: boolean | null;
  /** The row's stored value (display only — not a decision on its own). */
  approval_required?: boolean | null;
  risk_level?: string | null;
} | null;

/**
 * The loader's decision for one tool — the row, the human's setting and the
 * server's trust in one pure function (so it can be tested without a
 * database).
 */
export function resolveMcpToolApproval(input: {
  tool: McpToolRowLike;
  /** The human's per-agent setting; null when there is no row. */
  permission?: McpPermissionRowLike;
  /** Whether the server is on the verified catalog. */
  serverVerified: boolean;
}): {
  riskLevel: RiskLevel;
  approvalRequired: boolean;
  basis: ApprovalBasis;
  reason: string;
  /** The parsed annotations (untrusted, sanitized). */
  annotations: ToolAnnotations | null;
  /** The classifier's verdict, re-derived from the persisted inputs. */
  classifier: ToolRisk;
} {
  const annotations = parseToolAnnotations(input.tool.annotations);
  const classifier = classifyToolRisk({
    name: input.tool.name,
    description: input.tool.description,
    annotations,
  });

  const catalogRisk = normalizeRisk(input.tool.risk_level);
  const permissionRisk = input.permission
    ? normalizeRisk(input.permission.risk_level)
    : null;
  const riskLevel =
    stricterRisk(catalogRisk, permissionRisk) ??
    stricterRisk(classifier.riskLevel, null) ??
    "medium";

  const decision = decideMcpApproval({
    riskLevel,
    userApprovalRequired: input.permission
      ? (input.permission.approval_override ?? null)
      : null,
    readOnlyHint: annotations?.readOnlyHint === true,
    serverVerified: input.serverVerified,
    classifier,
  });

  return {
    riskLevel,
    approvalRequired: decision.approvalRequired,
    basis: decision.basis,
    reason: decision.reason,
    annotations,
    classifier,
  };
}
