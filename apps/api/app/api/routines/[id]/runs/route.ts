import { requireUser, toErrorResponse } from "@/lib/auth";

import { getRoutine } from "@/lib/routines/store";
import { listRoutineRunHistory } from "@/lib/routines/history";

/**
 * GET /api/routines/:id/runs — the runs this routine has produced.
 *
 * Each entry is the whole chain of one occurrence: the routine, the work
 * task it created, the run, the children the run delegated to and the items
 * an unattended run proposed but did not execute (Q3). The chain is read from
 * the tables that already exist — no new table.
 */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(request);
    const { id } = await ctx.params;
    const routine = await getRoutine(user.id, id);
    if (!routine) {
      return Response.json(
        { error: { code: "not_found", message: "Unknown routine." } },
        { status: 404 },
      );
    }

    const runs = await listRoutineRunHistory(user.id, id);
    return Response.json({
      runs: runs.map((run) => ({
        id: run.id,
        routineId: run.routineId,
        goal: run.goal,
        status: run.status,
        model: run.model,
        tokensUsed: run.tokensUsed,
        scheduledFor: run.scheduledFor,
        createdAt: run.createdAt,
        finishedAt: run.finishedAt,
        // The chain: routine → task → run → children.
        taskId: run.taskId,
        taskStatus: run.taskStatus,
        children: run.children.map((child) => ({
          id: child.id,
          agentId: child.agentId,
          agentName: child.agentName,
          goal: child.goal,
          status: child.status,
        })),
        // The items an unattended run proposed but deliberately did not run.
        notExecuted: run.notExecuted,
        notExecutedCount: run.notExecutedCount,
        summary: run.summary,
      })),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
