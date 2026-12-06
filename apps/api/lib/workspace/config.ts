import { optionalEnv } from "@/lib/env";

/**
 * The workspace configuration (Phase 5A).
 *
 * The workspace is **off by default**: `WORKSPACE_BACKEND` must name the
 * `supabase` backend for the `ws_*` tools to exist at all. An unset (or
 * unknown) backend means there is no workspace — the tools are not offered,
 * no row is written and nothing claims otherwise.
 *
 * The limits are the free-tier guard rails. They are read from the
 * environment so a deployment can tighten them without a code change; the
 * defaults are the ones the phase ships with.
 */

/** The only backend Phase 5A supports. */
export const WORKSPACE_BACKEND_SUPABASE = "supabase";

/** The bucket the workspace objects live in. */
export const WORKSPACE_BUCKET = "workspace";

/** The shipped defaults (the values the phase documents). */
export const WORKSPACE_DEFAULTS = {
  /** How long a temp file lives before the purge throws it away (7 days). */
  tempTtlHours: 168,
  /** The largest single file (10 MB). */
  maxFileBytes: 10 * 1024 * 1024,
  /** The whole workspace of one user — temp, pending review and kept (300 MB). */
  userQuotaBytes: 300 * 1024 * 1024,
  /** What one run may write (100 MB). */
  runQuotaBytes: 100 * 1024 * 1024,
  /**
   * The largest file the app may **show** (256 KB).
   *
   * A file may be written (10 MB) and still be too big to open on a phone —
   * the file screen then shows its metadata only, never a truncated text that
   * looks like the whole file.
   */
  contentMaxBytes: 256 * 1024,
} as const;

/** The resolved configuration. */
export type WorkspaceConfig = {
  /** The backend (`supabase`), or null when the workspace is disabled. */
  backend: string | null;
  /** How long a temp file lives. */
  tempTtlMs: number;
  /** The largest single file. */
  maxFileBytes: number;
  /** The whole workspace of one user. */
  userQuotaBytes: number;
  /** What one run may write. */
  runQuotaBytes: number;
  /** The largest file the app may show. */
  contentMaxBytes: number;
};

/** The backend the deployment asked for (null when it asked for none). */
export function workspaceBackend(): string | null {
  const raw = optionalEnv("WORKSPACE_BACKEND")?.trim().toLowerCase();
  return raw && raw.length > 0 ? raw : null;
}

/**
 * True when the workspace is switched on.
 *
 * Only the `supabase` backend exists in Phase 5A — an unknown backend is
 * treated as "off", never as a silent fallback.
 */
export function workspaceEnabled(): boolean {
  return workspaceBackend() === WORKSPACE_BACKEND_SUPABASE;
}

/** Reads a positive integer from the environment, falling back to the default. */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = optionalEnv(name);
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

/**
 * The configuration in force right now.
 *
 * Read on every call (never cached at module load) so a test — or a
 * deployment that changes the environment — sees the current values.
 */
export function workspaceConfig(): WorkspaceConfig {
  return {
    backend: workspaceBackend(),
    tempTtlMs:
      positiveIntEnv("WORKSPACE_TTL_HOURS", WORKSPACE_DEFAULTS.tempTtlHours) *
      60 *
      60 *
      1000,
    maxFileBytes: positiveIntEnv(
      "WORKSPACE_MAX_FILE_BYTES",
      WORKSPACE_DEFAULTS.maxFileBytes,
    ),
    userQuotaBytes: positiveIntEnv(
      "WORKSPACE_USER_QUOTA_BYTES",
      WORKSPACE_DEFAULTS.userQuotaBytes,
    ),
    runQuotaBytes: positiveIntEnv(
      "WORKSPACE_RUN_QUOTA_BYTES",
      WORKSPACE_DEFAULTS.runQuotaBytes,
    ),
    contentMaxBytes: positiveIntEnv(
      "WORKSPACE_CONTENT_MAX_BYTES",
      WORKSPACE_DEFAULTS.contentMaxBytes,
    ),
  };
}

/**
 * The media types a workspace file may have in Phase 5A.
 *
 * Text-like only: no executables and no archives. The list is closed — a
 * model cannot widen it, and an unknown type is refused rather than stored.
 */
export const WORKSPACE_MIME_TYPES: readonly string[] = [
  "text/plain",
  "text/markdown",
  "text/x-markdown",
  "application/json",
  "text/json",
  "text/csv",
  "application/csv",
  "text/html",
];

/**
 * The extensions that may never be written, whatever the declared media type.
 *
 * A model chooses the media type, so the extension is checked as well: a
 * `.zip` is an archive whatever it claims to be.
 */
export const WORKSPACE_BLOCKED_EXTENSIONS: readonly string[] = [
  ".7z", ".apk", ".bat", ".bin", ".bz2", ".class", ".cmd", ".com", ".csh",
  ".deb", ".dll", ".dmg", ".dylib", ".exe", ".gz", ".jar", ".js", ".mjs",
  ".cjs", ".msi", ".pkg", ".ps1", ".py", ".pyc", ".rb", ".rpm", ".sh", ".so",
  ".tar", ".tgz", ".ts", ".war", ".xz", ".zip",
];

/** The media types a workspace file may have (the closed set, normalized). */
export function isAllowedWorkspaceMime(mime: string): boolean {
  const normalized = mime.split(";")[0]!.trim().toLowerCase();
  return WORKSPACE_MIME_TYPES.includes(normalized);
}

/** The normalized media type (without its parameters). */
export function normalizeWorkspaceMime(mime: string): string {
  return mime.split(";")[0]!.trim().toLowerCase();
}
