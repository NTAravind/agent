import { z } from "zod";

import { requireUser, toErrorResponse } from "@/lib/auth";
import {
  WorkspaceDisabledError,
  deleteUserWorkspaceFile,
} from "@/lib/workspace/user-files";

/**
 * DELETE /api/workspace/files/:id — the user throws a file away.
 *
 * This is how the user **frees quota**: the object is deleted, then the row
 * says `discarded`. It needs **no approval** — it touches only the caller's
 * own file, and it can never execute anything.
 *
 * The delete is idempotent: a file that is already gone answers "deleted"
 * without writing anything.
 *
 * A file of another account is a **404** — the caller learns nothing about
 * it.
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const user = await requireUser(request);
    const { id } = await context.params;

    const parsed = z.string().uuid().safeParse(id);
    if (!parsed.success) {
      return Response.json(
        { error: { code: "bad_request", message: "The file id is not a valid id." } },
        { status: 400 },
      );
    }

    const result = await deleteUserWorkspaceFile(user.id, parsed.data);
    if (!result.deleted) {
      return Response.json(
        { error: { code: "not_found", message: "No such file." } },
        { status: 404 },
      );
    }

    return Response.json({
      deleted: true,
      alreadyDeleted: result.alreadyDeleted,
    });
  } catch (error) {
    if (error instanceof WorkspaceDisabledError) {
      return Response.json(
        { error: { code: "workspace_disabled", message: error.message } },
        { status: 409 },
      );
    }
    return toErrorResponse(error);
  }
}
