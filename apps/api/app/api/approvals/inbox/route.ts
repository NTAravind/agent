import { ApprovalsInboxQuerySchema } from "@agent/shared";

import { requireUser, toErrorResponse } from "@/lib/auth";
import { getApprovalsInbox } from "@/lib/bot-views/inbox";
import { queryParam } from "@/lib/query-params";
import { zodMessage } from "@/lib/zod-error";

/**
 * GET /api/approvals/inbox — every pending approval of the caller, grouped.
 *
 * A **batch** is one entry (its items are decided together through the
 * existing batch route); a lone approval is an entry of its own (decided
 * through the existing single-approval route). The entries are sorted by
 * urgency — the soonest expiry first — because a forgotten approval is a
 * denial.
 *
 * The `agent_id` filter narrows the inbox to one Bot (the Bot screen's
 * "pending approvals" link).
 */
export async function GET(request: Request) {
  try {
    const user = await requireUser(request);
    const url = new URL(request.url);

    const parsed = ApprovalsInboxQuerySchema.safeParse({
      agent_id: queryParam(url, "agent_id"),
      limit: queryParam(url, "limit"),
    });
    if (!parsed.success) {
      return Response.json(
        { error: { code: "bad_request", message: zodMessage(parsed.error) } },
        { status: 400 },
      );
    }

    const inbox = await getApprovalsInbox(user.id, parsed.data);
    return Response.json(inbox);
  } catch (error) {
    return toErrorResponse(error);
  }
}
