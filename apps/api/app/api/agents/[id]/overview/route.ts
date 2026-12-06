import { z } from "zod";

import { requireUser, toErrorResponse } from "@/lib/auth";
import { getBotOverview } from "@/lib/bot-views/overview";

/**
 * GET /api/agents/:id/overview — everything the Bot screen shows, in one read.
 *
 * The live task and its status, the progress (the stage and the child
 * counts), the specialists that are working right now, the bounded recent
 * activity, how many approvals wait, the recently finished tasks, the kept
 * and pending-review file counts and the routine count.
 *
 * A Bot that does not exist and a Bot of another account are the same
 * **404** — the caller learns nothing about somebody else's Bot.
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
        { error: { code: "bad_request", message: "The Bot id is not a valid id." } },
        { status: 400 },
      );
    }

    const overview = await getBotOverview(user.id, parsed.data);
    if (!overview) {
      return Response.json(
        { error: { code: "not_found", message: "No such Bot." } },
        { status: 404 },
      );
    }

    return Response.json(overview);
  } catch (error) {
    return toErrorResponse(error);
  }
}
