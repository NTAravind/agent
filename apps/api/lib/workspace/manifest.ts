import {
  WorkspaceManifestEntrySchema,
  type WorkspaceManifestEntry,
} from "@agent/shared";

import {
  relativeFromObjectPath,
  relativeInWorkspace,
} from "@/lib/workspace/paths";
import {
  findWorkspaceFile,
  manifestForRunDetailed,
  type WorkspaceContext,
  type WorkspaceDeps,
} from "@/lib/workspace/service";

/**
 * The workspace manifest (Phase 5A, step 3).
 *
 * A manifest is what a handoff carries: **paths and metadata only**. The
 * bytes never travel through a brief, a prompt or a run result — a child
 * reads the file itself through `ws_read`.
 *
 * A manifest that arrives from a stored source (a run result, a brief) is
 * **checked** before it is trusted: an entry for a file the author did not
 * write, for a file outside the run's root, or for a file whose bytes have
 * changed since the manifest was written is rejected. A manifest is a claim
 * about the workspace, and the workspace is the source of truth.
 */

/** The manifest entries of a stored payload (a run result, a brief). */
export function manifestFromPayload(payload: unknown): WorkspaceManifestEntry[] {
  const raw = (payload as { workspace_manifest?: unknown } | null)?.workspace_manifest;
  if (!Array.isArray(raw)) return [];
  const entries: WorkspaceManifestEntry[] = [];
  for (const item of raw) {
    const parsed = WorkspaceManifestEntrySchema.safeParse(item);
    if (parsed.success) entries.push(parsed.data);
  }
  return entries;
}

/** The manifest of a run result. */
export function manifestFromRunResult(result: unknown): WorkspaceManifestEntry[] {
  return manifestFromPayload(result);
}

/** One rejected manifest entry, with the reason. */
export type RejectedManifestEntry = {
  entry: WorkspaceManifestEntry;
  reason: string;
};

/** The result of checking a manifest. */
export type ManifestCheck = {
  /** The entries that hold up. */
  accepted: WorkspaceManifestEntry[];
  /** The entries that were refused, with the reason. */
  rejected: RejectedManifestEntry[];
};

/**
 * Checks a manifest against the workspace.
 *
 * An entry is accepted only when:
 *
 * - its path resolves to a file **inside the run's own root**;
 * - the file exists and is not discarded;
 * - the **author** is the Bot that wrote it (a manifest may not claim
 *   somebody else's file);
 * - the **content hash** still matches (the file did not change under the
 *   reader).
 *
 * Everything else is rejected — the manifest never grows a file the reader
 * may not have.
 */
export async function checkWorkspaceManifest(
  context: WorkspaceContext,
  entries: readonly WorkspaceManifestEntry[],
  deps: WorkspaceDeps = {},
): Promise<ManifestCheck> {
  const accepted: WorkspaceManifestEntry[] = [];
  const rejected: RejectedManifestEntry[] = [];

  for (const entry of entries) {
    const relative = entry.path;
    if (!relative || relative.includes("..") || relative.startsWith("/")) {
      rejected.push({ entry, reason: "the path is not a relative workspace path" });
      continue;
    }
    const row = await findWorkspaceFile(context, relative, deps);
    if (!row) {
      rejected.push({ entry, reason: "there is no such file in this workspace" });
      continue;
    }
    const inside = relativeInWorkspace(context.root, row.path);
    if (!inside) {
      rejected.push({ entry, reason: "the file is outside this run's workspace" });
      continue;
    }
    if (row.status === "discarded") {
      rejected.push({ entry, reason: "the file was discarded" });
      continue;
    }
    if (entry.author && row.created_by_agent && entry.author !== row.created_by_agent) {
      rejected.push({ entry, reason: "the author did not write this file" });
      continue;
    }
    if (entry.content_hash && entry.content_hash !== row.content_hash) {
      rejected.push({ entry, reason: "the file changed since the manifest was written" });
      continue;
    }
    accepted.push({
      ...entry,
      path: relativeFromObjectPath(row.path) ?? relative,
      mime: row.mime,
      size: row.size,
      content_hash: row.content_hash,
      description: row.description ?? entry.description,
      author: row.created_by_agent ?? entry.author,
    });
  }

  return { accepted, rejected };
}

/**
 * The manifest as the prompt shows it.
 *
 * Paths and metadata only — never the content.
 */
export function renderManifestSection(
  entries: readonly WorkspaceManifestEntry[],
): string[] {
  if (entries.length === 0) return [];
  return [
    "Files from the earlier stages (in the shared workspace — read them with ws_read, they are not included here):",
    ...entries.map(
      (entry) =>
        `- ${entry.path}${entry.description ? ` — ${entry.description}` : ""}${
          entry.author ? ` (by ${entry.author})` : ""
        }`,
    ),
    "",
  ];
}

/**
 * The workspace manifest a group handoff carries (Phase 5A, step 3).
 *
 * The entries come from the workspace itself — the files the handing-off
 * member's own run wrote. A private file is only listed when the target may
 * read private files; the content never travels with the handoff.
 */
export async function handoffManifest(
  runId: string,
  targetPrivateOk: boolean,
  deps: WorkspaceDeps = {},
): Promise<WorkspaceManifestEntry[]> {
  const entries = await manifestForRunDetailed(runId, deps);
  return entries
    .filter((entry) => targetPrivateOk || !entry.private)
    .map((entry) => ({
      path: entry.path,
      mime: entry.mime,
      size: entry.size,
      description: entry.description,
      author: entry.author,
      content_hash: entry.content_hash,
    }));
}
