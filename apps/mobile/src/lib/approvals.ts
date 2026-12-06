import { authedFetch } from '@/lib/api-session';
import type {
  ApprovalBatchDecisionRequest,
  ApprovalBatchView,
} from '@/lib/approval-batch';

/**
 * The approval batch card's API calls (Phase 3B follow-up, step 4).
 *
 * The card itself is pure (see `@/lib/approval-batch`) — this module only
 * talks to the server: it reads the batch for the card and sends the
 * decisions back.
 */

export type {
  ApprovalBatchDecisionRequest,
  ApprovalBatchFlag,
  ApprovalBatchFlagReason,
  ApprovalBatchItem,
  ApprovalBatchItemStatus,
  ApprovalBatchView,
} from '@/lib/approval-batch';

/** Fetches the batch for the card (404 when it is not the caller's). */
export async function fetchApprovalBatch(batchId: string): Promise<ApprovalBatchView> {
  const response = await authedFetch<{ ok: boolean; batch: ApprovalBatchView }>(
    `/api/approvals/batch/${batchId}`,
  );
  return response.batch;
}

/** Decides the batch — one request, decided by the server. */
export async function decideApprovalBatch(
  batchId: string,
  request: ApprovalBatchDecisionRequest,
): Promise<ApprovalBatchDecisionOutcome> {
  return await authedFetch<ApprovalBatchDecisionOutcome>(
    `/api/approvals/batch/${batchId}`,
    {
      method: 'POST',
      body: JSON.stringify(request),
    },
  );
}

/**
 * The server's answer to a batch decision.
 *
 * The statuses matter: an item that had passed its TTL comes back as
 * `expired`, and the screen says so instead of pretending it was approved.
 */
export type ApprovalBatchDecisionOutcome = {
  ok: boolean;
  batch: {
    id: string;
    decided: boolean;
    wrote: number;
    items: { id: string; status: string }[];
  };
};

/**
 * Decides one approval that belongs to no batch.
 *
 * The **existing** route decides it: `POST /api/approvals/:id` with
 * `{ decision: "approve" | "deny" }`. The server's answer carries the status
 * it really stored — an approval that had expired comes back as `expired`,
 * and the screen says "nothing was sent".
 */
export async function decideSingleApproval(
  approvalId: string,
  decision: 'approve' | 'deny',
): Promise<{ ok: boolean; status: string }> {
  return await authedFetch<{ ok: boolean; status: string }>(`/api/approvals/${approvalId}`, {
    method: 'POST',
    body: JSON.stringify({ decision }),
  });
}
