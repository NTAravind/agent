/**
 * How a delegated task ends (ADR §3, checklist 3.7).
 *
 * Three pure decisions, all server-owned:
 *
 * - `parseVerification` — what the independent cross-check found;
 * - `evaluateCriteria` — whether the task's own completion criteria hold;
 * - `decideRootOutcome` — what the root task's status becomes.
 *
 * The model never decides any of them: the criteria live on the task row, the
 * verification verdict is parsed from the verifier's own output, and the
 * outcome is a function of the two.
 */

/** What the children of a delegation produced. */
export type CompletionFacts = {
  /** How many children succeeded. */
  succeeded: number;
  /** How many children failed for good. */
  failed: number;
  /** How many children were skipped (a prerequisite did not succeed). */
  skipped: number;
  /** How many children the plan had. */
  total: number;
  /** True when the verify node ran. */
  verificationRan: boolean;
  /** True when the verification found no material issue. */
  verificationClean: boolean;
};

/** The status a root task ends with. */
export type RootOutcome = "completed" | "awaiting_review" | "failed";

/**
 * Parses the verifier's answer.
 *
 * The verifier is asked for a verdict line; when the answer has none, the
 * phrase the prompt asks for ("No material issues") is the fallback. An
 * answer with corrections but no verdict counts as *issues* — the safe
 * reading, because an unresolved correction must not complete a task.
 */
export function parseVerification(text: string): {
  materialIssues: boolean;
  notes: string;
} {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { materialIssues: false, notes: "" };

  const verdict = /VERDICT:\s*(OK|ISSUES)/i.exec(trimmed);
  if (verdict) {
    return {
      materialIssues: verdict[1].toUpperCase() === "ISSUES",
      notes: trimmed.replace(verdict[0], "").trim(),
    };
  }

  if (/no material issues/i.test(trimmed)) {
    return { materialIssues: false, notes: trimmed };
  }
  return { materialIssues: true, notes: trimmed };
}

/**
 * The proposal digests the verifier flagged (Phase 3B, step 6).
 *
 * The verifier may output one `FLAG: <digest>` line per proposal whose
 * arguments look unsafe — prompt-injected content, an action the goal never
 * asked for. The model only *suggests*: a digest counts only when it is one
 * of the digests we actually hold (`known`), so invented or malformed hex
 * can never reach the batch, and duplicates collapse to one entry.
 */
export function parseFlaggedDigests(
  text: string,
  known: ReadonlySet<string>,
): string[] {
  const flagged: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/FLAG:\s*([0-9a-f]{64})/gi)) {
    const digest = match[1].toLowerCase();
    if (!known.has(digest) || seen.has(digest)) continue;
    seen.add(digest);
    flagged.push(digest);
  }
  return flagged;
}

/**
 * Evaluates the task's completion criteria against what happened.
 *
 * The criteria are the task's own (`work_tasks.completion_criteria`), written
 * by the server — the model can neither write nor widen them.
 *
 * | criterion | default | meaning |
 * |---|---|---|
 * | `require_all_children` | `true` | every child must have succeeded |
 * | `min_successful_children` | `0` | at least N children succeeded |
 * | `require_verification` | `true` | the independent check must have run and found nothing material |
 */
export function evaluateCriteria(
  criteria: Record<string, unknown>,
  facts: CompletionFacts,
): { met: boolean; reasons: string[] } {
  const reasons: string[] = [];

  if (criteria.require_all_children !== false) {
    if (facts.failed > 0) {
      reasons.push(`${facts.failed} child run(s) failed`);
    }
    if (facts.skipped > 0) {
      reasons.push(`${facts.skipped} child task(s) were skipped`);
    }
  }

  const minSuccessful = criteria.min_successful_children;
  if (typeof minSuccessful === "number" && Number.isFinite(minSuccessful)) {
    if (facts.succeeded < minSuccessful) {
      reasons.push(
        `only ${facts.succeeded} of the required ${minSuccessful} child run(s) succeeded`,
      );
    }
  }

  if (criteria.require_verification !== false) {
    if (!facts.verificationRan) {
      reasons.push("the independent verification did not run");
    } else if (!facts.verificationClean) {
      reasons.push("the independent verification found material issues");
    }
  }

  return { met: reasons.length === 0, reasons };
}

/**
 * Decides what the root task ends with.
 *
 * - no answer at all → `failed` (there is nothing to review);
 * - the criteria hold → `completed`;
 * - anything else → `awaiting_review` (a human decides).
 */
export function decideRootOutcome(input: {
  hasResult: boolean;
  criteriaMet: boolean;
  /** The task's `review_required` criterion — it always waits for a human. */
  reviewRequired?: boolean;
}): RootOutcome {
  if (!input.hasResult) return "failed";
  if (input.criteriaMet && !input.reviewRequired) return "completed";
  return "awaiting_review";
}

/**
 * The criteria a delegated root task gets.
 *
 * The server owns them: every child must succeed, at least two children must
 * have produced a result (the cross-check needs two perspectives) and the
 * independent verification must have run.
 */
export const DEFAULT_ROOT_CRITERIA: Record<string, unknown> = {
  require_all_children: true,
  min_successful_children: 2,
  require_verification: true,
};

/**
 * The criteria of a root task that **already exists**.
 *
 * A run that already carries a task uses it as the root of its delegation
 * tree (Phase 4, step 2: a routine occurrence's task is the root of the
 * supervisor's tree). Such a task may carry no criteria of its own — a
 * routine occurrence is created before the supervisor knows its plan — and
 * then the lead gets the ordinary root criteria, never an empty contract.
 */
export function rootCriteriaFor(
  task: { completion_criteria?: unknown } | null | undefined,
): Record<string, unknown> {
  const criteria = task?.completion_criteria;
  if (criteria && typeof criteria === "object" && Object.keys(criteria).length > 0) {
    return criteria as Record<string, unknown>;
  }
  return DEFAULT_ROOT_CRITERIA;
}
