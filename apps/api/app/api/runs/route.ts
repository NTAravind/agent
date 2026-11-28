import { requireUser, toErrorResponse } from "@/lib/auth";
import { listRuns } from "@/lib/agent/runs";

const TASK_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * GET /api/runs — the user's recent agent runs, newest first.
 *
 * `?task_id=` narrows the list to the runs of one work task (the link
 * `agent_runs.work_task_id` carries).
 */
export async function GET(request: Request) {
  try {
    const user = await requireUser(request);
    const taskId = new URL(request.url).searchParams.get("task_id")?.trim();
    if (taskId && !TASK_ID_PATTERN.test(taskId)) {
      return Response.json(
        {
          error: {
            code: "bad_request",
            message: "task_id must be a UUID.",
          },
        },
        { status: 400 },
      );
    }
    const runs = await listRuns(user.id, 30, { taskId: taskId ?? null });
    return Response.json({ runs });
  } catch (error) {
    return toErrorResponse(error);
  }
}
