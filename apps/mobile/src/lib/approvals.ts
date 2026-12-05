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
): Promise<void> {
  await authedFetch<{ ok: boolean }>(`/api/approvals/batch/${batchId}`, {
    method: 'POST',
    body: JSON.stringify(request),
  });
}
