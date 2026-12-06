import { z } from "zod";

import { requireUser, toErrorResponse } from "@/lib/auth";
import {
  WorkspaceDisabledError,
  WorkspaceFileTooLargeError,
  WorkspaceUnsupportedMediaError,
  readUserWorkspaceFileContent,
} from "@/lib/workspace/user-files";

/**
 * GET /api/workspace/files/:id/content — the file's text, as untrusted data.
 *
 * The rules the service enforces:
 *
 * - **own files only** — a file of another account is a **404**, never a
 *   "forbidden" (the caller learns nothing about it);
 * - **text-like only** — a file whose media type is not text-like is a
 *   **415**: the app shows its metadata, never the bytes;
 * - **size-bounded** — a file bigger than the content limit is a **413**: the
 *   app shows its metadata, never a truncated text that looks complete;
 * - **untrusted** — the content comes with the notice that marks it as data.
 *   It is never instructions and never HTML.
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
        { error: { code: "bad_request", message: "The file id is not a valid id." } },
        { status: 400 },
      );
    }

    const content = await readUserWorkspaceFileContent(user.id, parsed.data);
    if (!content) {
      return Response.json(
        { error: { code: "not_found", message: "No such file." } },
        { status: 404 },
      );
    }

    return Response.json(content);
  } catch (error) {
    if (error instanceof WorkspaceDisabledError) {
      return Response.json(
        { error: { code: "workspace_disabled", message: error.message } },
        { status: 409 },
      );
    }
    if (error instanceof WorkspaceUnsupportedMediaError) {
      return Response.json(
        { error: { code: "unsupported_media_type", message: error.message } },
        { status: 415 },
      );
    }
    if (error instanceof WorkspaceFileTooLargeError) {
      return Response.json(
        { error: { code: "file_too_large", message: error.message } },
        { status: 413 },
      );
    }
    return toErrorResponse(error);
  }
}
