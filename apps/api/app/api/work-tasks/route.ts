import { WorkTaskListQuerySchema } from "@agent/shared";

import { requireUser, toErrorResponse } from "@/lib/auth";
import { listWorkTasksView } from "@/lib/bot-views/work-tasks";
import { queryParam } from "@/lib/query-params";
import { zodMessage } from "@/lib/zod-error";

/**
 * GET /api/work-tasks — the caller's work tasks.
 *
 * The filters: `agent_id` (one Bot), `status` (one status of the shared
 * state machine), `root_only` (the root tasks only) and the page
 * (`limit`, `offset`).
 *
 * Only the caller's own tasks are ever read — the service role filters on
 * `user_id` (data-model §5).
 */
export async function GET(request: Request) {
  try {
    const user = await requireUser(request);
    const url = new URL(request.url);

    const parsed = WorkTaskListQuerySchema.safeParse({
      agent_id: queryParam(url, "agent_id"),
      status: queryParam(url, "status"),
      root_only: queryParam(url, "root_only"),
      limit: queryParam(url, "limit"),
      offset: queryParam(url, "offset"),
    });
    if (!parsed.success) {
      return Response.json(
        { error: { code: "bad_request", message: zodMessage(parsed.error) } },
        { status: 400 },
      );
    }

    const tasks = await listWorkTasksView(user.id, parsed.data);
    return Response.json(tasks);
  } catch (error) {
    return toErrorResponse(error);
  }
}
