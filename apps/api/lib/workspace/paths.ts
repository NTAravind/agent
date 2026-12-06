/**
 * The workspace paths (Phase 5A, step 2).
 *
 * Every object of a workspace lives under one prefix:
 *
 *   {user_id}/{root_id}/.temp/<relative>        — what the Bots are writing
 *   {user_id}/{root_id}/artifacts/<relative>    — what the user kept
 *
 * The prefix is **derived from the run context**, never from a model's
 * arguments: a model only ever names a *relative* path, and the server
 * resolves it inside the run's own root. A model therefore cannot address
 * another user's folder, another task's folder, or the `artifacts/` tree.
 *
 * This module is pure — the rules are testable without a database.
 */

/** The path was refused (it tries to leave the run's own workspace). */
export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

/** The workspace a run writes into. */
export type WorkspaceRoot = {
  /** The owner — the first segment of every path. */
  userId: string;
  /**
   * The root of the workspace: the root `work_tasks` id when the run belongs
   * to a task, the top-level run id otherwise.
   */
  rootId: string;
};

/** The longest relative path the workspace accepts. */
export const MAX_RELATIVE_PATH_LENGTH = 400;

/** The longest single segment the workspace accepts. */
export const MAX_PATH_SEGMENT_LENGTH = 100;

/** The segment names the workspace reserves for itself. */
const RESERVED_SEGMENTS = new Set([".temp", "artifacts"]);

/** The shape a root id must have (a uuid or a run id — never a path). */
const ROOT_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Normalizes and validates one relative path.
 *
 * Refused:
 *
 * - an empty path, or a path with an empty segment (`a//b`);
 * - an absolute path (a leading `/`);
 * - a backslash (Windows separators, and a classic traversal trick);
 * - a null byte;
 * - a `.` or `..` segment (no traversal, ever);
 * - a segment longer than 100 characters, or a path longer than 400;
 * - a segment named `.temp` or `artifacts` — the workspace's own directories;
 * - a segment that is only whitespace.
 *
 * Accepted: the path is normalized to Unicode NFC, so two spellings of the
 * same name are one file.
 */
export function normalizeRelativePath(input: string): string {
  if (typeof input !== "string") {
    throw new WorkspacePathError("The path must be a string.");
  }
  if (input.includes("\0")) {
    throw new WorkspacePathError("The path may not contain a null byte.");
  }
  if (input.includes("\\")) {
    throw new WorkspacePathError("The path may not contain a backslash.");
  }
  if (input.startsWith("/")) {
    throw new WorkspacePathError("The path must be relative to the workspace.");
  }

  const normalized = input.normalize("NFC").trim();
  if (normalized.length === 0) {
    throw new WorkspacePathError("The path may not be empty.");
  }
  if (normalized.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new WorkspacePathError(
      `The path is too long (at most ${MAX_RELATIVE_PATH_LENGTH} characters).`,
    );
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new WorkspacePathError("The path may not contain an empty segment.");
    }
    if (segment.length > MAX_PATH_SEGMENT_LENGTH) {
      throw new WorkspacePathError(
        `A path segment may be at most ${MAX_PATH_SEGMENT_LENGTH} characters.`,
      );
    }
    if (segment === "." || segment === "..") {
      throw new WorkspacePathError(
        "The path may not contain a '.' or '..' segment.",
      );
    }
    if (segment.trim().length === 0) {
      throw new WorkspacePathError("A path segment may not be blank.");
    }
    if (RESERVED_SEGMENTS.has(segment)) {
      throw new WorkspacePathError(
        `The path may not address the reserved directory "${segment}".`,
      );
    }
  }

  return segments.join("/");
}

/** Validates the root of a workspace (the prefix is never model-supplied). */
export function assertWorkspaceRoot(root: WorkspaceRoot): void {
  if (!ROOT_TOKEN.test(root.userId)) {
    throw new WorkspacePathError("The workspace owner is not a valid id.");
  }
  if (!ROOT_TOKEN.test(root.rootId)) {
    throw new WorkspacePathError("The workspace root is not a valid id.");
  }
}

/** The prefix every object of the workspace shares. */
export function workspacePrefix(root: WorkspaceRoot): string {
  assertWorkspaceRoot(root);
  return `${root.userId}/${root.rootId}`;
}

/** The path of a file inside the workspace's temp area. */
export function workspaceTempPath(root: WorkspaceRoot, relative: string): string {
  return `${workspacePrefix(root)}/.temp/${normalizeRelativePath(relative)}`;
}

/** The path of a file inside the workspace's artifacts area. */
export function workspaceArtifactsPath(
  root: WorkspaceRoot,
  relative: string,
): string {
  return `${workspacePrefix(root)}/artifacts/${normalizeRelativePath(relative)}`;
}

/** The area of the workspace an object path belongs to. */
export type WorkspaceArea = "temp" | "artifacts";

/**
 * The relative path of an object inside the workspace.
 *
 * Returns null when the path is outside the workspace's root — the caller
 * then refuses it rather than guessing.
 */
export function relativeInWorkspace(
  root: WorkspaceRoot,
  path: string,
): { area: WorkspaceArea; relative: string } | null {
  const prefix = `${workspacePrefix(root)}/`;
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  if (rest.startsWith(".temp/")) {
    return { area: "temp", relative: rest.slice(".temp/".length) };
  }
  if (rest.startsWith("artifacts/")) {
    return { area: "artifacts", relative: rest.slice("artifacts/".length) };
  }
  return null;
}

/** The file name of a relative path (the last segment). */
export function fileNameOf(relative: string): string {
  const segments = relative.split("/");
  return segments[segments.length - 1] ?? relative;
}

/**
 * The relative path of an object path, without knowing the root.
 *
 * The object path is `{user_id}/{root_id}/.temp/<relative>` (or
 * `artifacts/`), and both ids are a single segment — so the relative path
 * starts at the fourth segment. Returns null for anything that does not
 * look like a workspace object.
 */
export function relativeFromObjectPath(path: string): string | null {
  const segments = path.split("/");
  if (segments.length < 4) return null;
  const area = segments[2];
  if (area !== ".temp" && area !== "artifacts") return null;
  return segments.slice(3).join("/");
}

/** The lower-cased extension of a relative path (including the dot). */
export function extensionOf(relative: string): string {
  const name = fileNameOf(relative);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot).toLowerCase();
}
