import { z } from "zod";

import { requireUser, toErrorResponse } from "@/lib/auth";
import { getWorkTaskDetailView } from "@/lib/bot-views/work-tasks";
import { zodMessage } from "@/lib/zod-error";

/**
 * GET /api/work-tasks/:id — one task, its tree, its attempts and its result.
 *
 * The answer carries what the task produced: the answer of its latest
 * attempt, the calls it recorded but did **not** run, the files it wrote and
 * the manifest that travelled with the handoffs.
 *
 * A task that does not exist and a task of another account are the same
 * **404** — the caller learns nothing about somebody else's work.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const user = await requireUser(request);
    const { id } = await context.params;

    const parsed = z.string().uuid().safeParse(id);
    if (!parsed.success) {
      return Response.json(
        { error: { code: "bad_request", message: "The task id is not a valid id." } },
        { status: 400 },
      );
    }

    const task = await getWorkTaskDetailView(user.id, parsed.data);
    if (!task) {
      return Response.json(
        { error: { code: "not_found", message: "No such task." } },
        { status: 404 },
      );
    }

    return Response.json(task);
  } catch (error) {
    return toErrorResponse(error);
  }
}
