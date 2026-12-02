import { requireUser, toErrorResponse } from "@/lib/auth";
import { buildBatchView, decideBatchApprovals, type BatchDecision } from "@/lib/agent/approval-batch";
import { listBatchApprovals } from "@/lib/approvals";
import { inngest } from "@/lib/inngest/client";
import { approvalDecided } from "@/lib/inngest/events";
import { updateRun } from "@/lib/agent/runs";

/**
 * GET /api/approvals/batch/:batchId — one decision batch for the card.
 *
 * Scoped to the caller (an unknown or foreign batch is a 404), and every
 * item carries the **exact stored args** — the card renders what the server
 * recorded, never a re-derivation of the model's output.
 *
 * `items` are the decidable ones; `flagged` holds what verification flagged
 * (Phase 3B step 6): shown for review, never decidable, never executed.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ batchId: string }> },
) {
  try {
    const user = await requireUser(request);
    const { batchId } = await context.params;

    const rows = await listBatchApprovals(batchId, user.id);
    const batch = buildBatchView({ batchId, rows });
    if (!batch) {
      return Response.json(
        { error: { code: "not_found", message: "No such batch." } },
        { status: 404 },
      );
    }
    return Response.json({ ok: true, batch });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * POST /api/approvals/batch/:batchId — decide the batch.
 *
 * Body: `{ decisions: [{ id, decision }] }` and/or `{ all: "approve" | "deny" }`,
 * plus `confirm: { count, distinctTargets }` which **approve-all requires**
 * whenever it would approve something: the server recomputes both numbers
 * from the stored rows (the unflagged items still waiting) and rejects a
 * mismatch, so the user can never approve more than the card showed.
 *
 * - **atomic**: the whole request is validated first; one unknown, foreign
 *   or verify-flagged item id rejects the request and writes nothing;
 * - **ownership**: only the batch's owner can decide it (404 otherwise);
 * - **expired = denied**: an item past its 24 h TTL is stored as `expired`,
 *   so approving too late never approves;
 * - **idempotent**: an item that already has a decision keeps it; replaying
 *   a request reports the same statuses and never resumes the run twice;
 * - the run resumes (`approval/decided`) only when this request wrote the
 *   decisions that closed the batch — the graph then executes the approved
 *   items; a partial decision or a replay leaves it parked on the rows.
 *
 * This is the only path that decides a batch item (the single-item endpoint
 * refuses them with 409). A provenance-flagged item is decidable here — one
 * per-item approve is the user's override; a verify-flagged one is not.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ batchId: string }> },
) {
  try {
    const user = await requireUser(request);
    const { batchId } = await context.params;
    const body = (await request.json().catch(() => ({}))) as {
      decisions?: unknown;
      all?: unknown;
      confirm?: unknown;
    };

    let decisions: Array<{ id: string; decision: BatchDecision }> | undefined;
    if (body.decisions !== undefined) {
      if (!Array.isArray(body.decisions)) {
        return Response.json(
          { error: { code: "bad_request", message: "decisions must be an array." } },
          { status: 400 },
        );
      }
      decisions = [];
      for (const entry of body.decisions as Array<Record<string, unknown>>) {
        const id = typeof entry?.id === "string" ? entry.id : null;
        const decision = entry?.decision;
        if (!id || (decision !== "approve" && decision !== "deny")) {
          return Response.json(
            {
              error: {
                code: "bad_request",
                message: 'Every decision needs { id, decision: "approve" | "deny" }.',
              },
            },
            { status: 400 },
          );
        }
        decisions.push({ id, decision });
      }
    }

    const all =
      body.all === undefined
        ? undefined
        : body.all === "approve" || body.all === "deny"
          ? body.all
          : null;
    if (all === null) {
      return Response.json(
        { error: { code: "bad_request", message: 'all must be "approve" or "deny".' } },
        { status: 400 },
      );
    }
    if (!decisions?.length && all === undefined) {
      return Response.json(
        {
          error: {
            code: "bad_request",
            message: 'Provide decisions: [{ id, decision }] or all: "approve" | "deny".',
          },
        },
        { status: 400 },
      );
    }

    const outcome = await decideBatchApprovals({
      batchId,
      userId: user.id,
      request: {
        ...(decisions?.length ? { decisions } : {}),
        ...(all ? { all } : {}),
        // Shape (numbers) is validated by the planner together with the
        // batch it is checked against — one place owns the rule.
        ...(body.confirm !== undefined
          ? { confirm: body.confirm as { count: number; distinctTargets: number } }
          : {}),
      },
    });
    if (!outcome.ok) {
      return Response.json(
        { error: { code: outcome.code, message: outcome.message } },
        { status: outcome.status },
      );
    }

    // Only a request that wrote the decisions closing the batch wakes the
    // run: a partial decision (or a replay) leaves it parked on the rows,
    // which are the source of truth.
    if (outcome.resume) {
      await updateRun(outcome.runId, { status: "running" });
      const first = outcome.items.find((item) => item.status === "approved") ?? outcome.items[0];
      await inngest.send(
        approvalDecided.create({
          approvalId: first.id,
          runId: outcome.runId,
          userId: user.id,
          decision: first.status === "approved" ? "approve" : "deny",
        }),
      );
    }

    return Response.json({
      ok: true,
      batch: {
        id: outcome.batchId,
        decided: outcome.decided,
        wrote: outcome.wrote,
        items: outcome.items,
      },
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
