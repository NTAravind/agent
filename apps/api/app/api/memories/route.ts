import { requireUser, toErrorResponse } from "@/lib/auth";
import { listMemories } from "@/lib/knowledge/search";

/** GET /api/memories — the memories extracted from past conversations. */
export async function GET(request: Request) {
  try {
    const user = await requireUser(request);
    // The shared user level: Bot and task memories have their own views.
    const memories = await listMemories(user.id, 200, { scope: "user" });
    return Response.json({ memories });
  } catch (error) {
    return toErrorResponse(error);
  }
}
