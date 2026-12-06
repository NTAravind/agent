import { WorkspaceFilesQuerySchema } from "@agent/shared";

import { requireUser, toErrorResponse } from "@/lib/auth";
import { queryParam } from "@/lib/query-params";
import { zodMessage } from "@/lib/zod-error";
import { listUserWorkspaceFiles } from "@/lib/workspace/user-files";

/**
 * GET /api/workspace/files — the caller's workspace files.
 *
 * The files of every task, every run and every Bot the caller owns. The
 * `status` filter narrows them (`pending_review`, `kept`, …) and the page
 * (`limit`, `offset`) bounds them. The answer also carries the quota the
 * workspace occupies.
 *
 * When the workspace is switched off (`WORKSPACE_BACKEND` is not
 * `supabase`) the answer says so — `enabled: false` and no files — instead
 * of pretending the account wrote nothing.
 */
export async function GET(request: Request) {
  try {
    const user = await requireUser(request);
    const url = new URL(request.url);

    const parsed = WorkspaceFilesQuerySchema.safeParse({
      status: queryParam(url, "status"),
      limit: queryParam(url, "limit"),
      offset: queryParam(url, "offset"),
    });
    if (!parsed.success) {
      return Response.json(
        { error: { code: "bad_request", message: zodMessage(parsed.error) } },
        { status: 400 },
      );
    }

    const files = await listUserWorkspaceFiles(user.id, parsed.data);
    return Response.json(files);
  } catch (error) {
    return toErrorResponse(error);
  }
}
