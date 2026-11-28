import type { Memory, Note, NoteChunk, NoteWithContent } from "@agent/shared";

import {
  applyMemoryScope,
  resolveMemoryScope,
  type MemoryScopeFilter,
} from "@/lib/knowledge/memory-scope";
import { embedTexts } from "@/lib/models/embeddings";
import { measurePerf } from "@/lib/perf";
import { supabaseAdmin } from "@/lib/supabase/server";

/** Formats a 768-dimension embedding for PostgRPC. */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}

export type SearchNotesOptions = {
  userId: string;
  query: string;
  k?: number;
};

/**
 * Hybrid search over note chunks: cosine similarity fused with full-text rank
 * (reciprocal-rank fusion, done in the SQL function).
 */
export async function searchNotes(options: SearchNotesOptions): Promise<NoteChunk[]> {
  return await measurePerf(
    "retrieval",
    "note_search",
    () => searchNotesInternal(options),
    { metadata: { k: options.k ?? 8 } },
  );
}

async function searchNotesInternal({
  userId,
  query,
  k = 8,
}: SearchNotesOptions): Promise<NoteChunk[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  let embedding: number[] = [];
  try {
    [embedding] = await embedTexts([trimmed]);
  } catch (error) {
    console.warn("[knowledge] could not embed the query, falling back to lexical search:", error);
  }

  const { data, error } = await supabaseAdmin().rpc("search_notes", {
    p_user_id: userId,
    query_embedding: embedding.length > 0 ? toVectorLiteral(embedding) : null,
    query_text: trimmed,
    k,
  });

  if (error) {
    console.warn("[knowledge] search_notes failed:", error.message);
    return [];
  }

  return (data ?? []) as NoteChunk[];
}

/**
 * Semantic search over the memories of one scope.
 *
 * The scope is part of the query: the RPC takes `p_scope` (plus the owning
 * Bot or task), so a Bot's rows never enter another Bot's results and the
 * shared user level stays separate. The default is the shared user level.
 */
export async function searchMemories(options: {
  userId: string;
  query: string;
  k?: number;
  /** The scope to read — defaults to the shared user level. */
  scope?: MemoryScopeFilter["scope"];
  /** The Bot that owns the rows (`scope: "bot"`). */
  agentId?: string | null;
  /** The task that owns the rows (`scope: "task"`). */
  workTaskId?: string | null;
}): Promise<Array<Memory & { score: number }>> {
  return await measurePerf(
    "retrieval",
    "memory_search",
    () => searchMemoriesInternal(options),
    { metadata: { k: options.k ?? 8 } },
  );
}

async function searchMemoriesInternal({
  userId,
  query,
  k = 8,
  scope = "user",
  agentId = null,
  workTaskId = null,
}: {
  userId: string;
  query: string;
  k?: number;
  scope?: MemoryScopeFilter["scope"];
  agentId?: string | null;
  workTaskId?: string | null;
}): Promise<Array<Memory & { score: number }>> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const resolved = resolveMemoryScope({ scope, agentId, workTaskId });
  // An incomplete scope reads nothing — never a wider scope.
  if (!resolved) return [];

  let embedding: number[] = [];
  try {
    [embedding] = await embedTexts([trimmed]);
  } catch (error) {
    console.warn("[knowledge] could not embed the memory query:", error);
    return [];
  }
  if (embedding.length === 0) return [];

  const { data, error } = await supabaseAdmin().rpc("search_memories", {
    p_user_id: userId,
    query_embedding: toVectorLiteral(embedding),
    k,
    p_scope: resolved.scope,
    p_scope_agent_id: resolved.agentId,
    p_scope_task_id: resolved.workTaskId,
  });

  if (error) {
    console.warn("[knowledge] search_memories failed:", error.message);
    return [];
  }

  return (data ?? []) as Array<Memory & { score: number }>;
}

export async function listNotes(userId: string, limit = 200): Promise<Note[]> {
  const { data, error } = await supabaseAdmin()
    .from("notes")
    .select("id, path, title, frontmatter, content_hash, updated_at")
    .eq("user_id", userId)
    .order("path", { ascending: true })
    .limit(limit);

  if (error) {
    console.warn("[knowledge] listNotes failed:", error.message);
    return [];
  }

  return (data ?? []) as Note[];
}

export async function countChunks(userId: string): Promise<number> {
  const { count } = await supabaseAdmin()
    .from("note_chunks")
    .select("id", { count: "exact", head: true })
    .eq("note_id", userId); // placeholder, replaced below
  void count;

  const { data: noteIds } = await supabaseAdmin()
    .from("notes")
    .select("id")
    .eq("user_id", userId);

  if (!noteIds || noteIds.length === 0) return 0;

  const { count: chunkCount } = await supabaseAdmin()
    .from("note_chunks")
    .select("id", { count: "exact", head: true })
    .in("note_id", noteIds.map((note) => note.id));

  return chunkCount ?? 0;
}

/** Reads a note with its outgoing links and the notes that link back to it. */
export async function getNote(userId: string, path: string): Promise<NoteWithContent | null> {
  const { data: note, error } = await supabaseAdmin()
    .from("notes")
    .select("id, path, title, frontmatter, content_hash, updated_at")
    .eq("user_id", userId)
    .eq("path", path)
    .maybeSingle();

  if (error || !note) return null;

  const { data: chunks } = await supabaseAdmin()
    .from("note_chunks")
    .select("heading, content")
    .eq("note_id", note.id)
    .order("idx", { ascending: true });

  const content = (chunks ?? []).map((chunk) => chunk.content).join("\n\n");

  const { data: links } = await supabaseAdmin()
    .from("note_links")
    .select("to_path")
    .eq("from_note", note.id);

  const { data: backlinkRows } = await supabaseAdmin()
    .from("note_links")
    .select("from_note")
    .eq("to_path", path);

  const backlinkIds = (backlinkRows ?? []).map((row) => row.from_note as string);
  let backlinks: NoteWithContent["backlinks"] = [];
  if (backlinkIds.length > 0) {
    const { data: backlinkNotes } = await supabaseAdmin()
      .from("notes")
      .select("path, title")
      .eq("user_id", userId)
      .in("id", backlinkIds);
    backlinks = (backlinkNotes ?? []) as NoteWithContent["backlinks"];
  }

  return {
    note: note as Note,
    content,
    links: (links ?? []).map((row) => row.to_path as string),
    backlinks,
  };
}

/**
 * Lists the memories of one scope, newest first.
 *
 * The scope predicate is mandatory: the default is the shared user level, so
 * Bot and task rows never appear in a user-level list.
 */
export async function listMemories(
  userId: string,
  limit = 200,
  filter: MemoryScopeFilter = {},
): Promise<Memory[]> {
  const resolved = resolveMemoryScope(filter);
  if (!resolved) return [];

  const query = applyMemoryScope(
    supabaseAdmin()
      .from("memories")
      .select("id, kind, content, source_thread_id, created_at")
      .eq("user_id", userId),
    resolved,
    (builder, column, value) =>
      builder.eq(
        column as "scope" | "agent_id" | "work_task_id",
        value as never,
      ),
  );

  const { data, error } = await query
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    console.warn("[knowledge] listMemories failed:", error.message);
    return [];
  }

  return (data ?? []) as Memory[];
}

/**
 * Forgets a memory — the user-level path.
 *
 * Only the shared user level can be forgotten here: a Bot's or a task's
 * memory has its own flow, so this delete never touches those rows.
 */
export async function deleteMemory(userId: string, id: string): Promise<void> {
  await supabaseAdmin()
    .from("memories")
    .delete()
    .eq("id", id)
    .eq("user_id", userId)
    .eq("scope", "user");
}

/**
 * Upserts memories, skipping near-duplicates.
 *
 * `similar` is the cosine similarity threshold above which a memory counts
 * as already known.
 *
 * The scope is decided by the **caller** (the run context), never by the
 * model: the tools always write the shared user level today. The near-
 * duplicate check runs in the *same* scope, so a Bot's memory is never
 * suppressed by a user-level twin (and vice versa).
 */
export async function upsertMemories(
  userId: string,
  items: Array<{ kind: Memory["kind"]; content: string; sourceThreadId?: string | null }>,
  {
    similar = 0.92,
    scope = "user",
    agentId = null,
    workTaskId = null,
  }: { similar?: number } & MemoryScopeFilter = {},
): Promise<{ inserted: number; skipped: number }> {
  if (items.length === 0) return { inserted: 0, skipped: 0 };

  const resolved = resolveMemoryScope({ scope, agentId, workTaskId });
  // An incomplete scope writes nothing.
  if (!resolved) return { inserted: 0, skipped: 0 };

  const embeddings = await embedTexts(items.map((item) => item.content));

  let inserted = 0;
  let skipped = 0;

  for (const [index, item] of items.entries()) {
    const embedding = embeddings[index];
    if (!embedding) continue;

    // The duplicate check runs in the same scope as the write.
    const { data: similarRows } = await supabaseAdmin().rpc("search_memories", {
      p_user_id: userId,
      query_embedding: toVectorLiteral(embedding),
      k: 1,
      p_scope: resolved.scope,
      p_scope_agent_id: resolved.agentId,
      p_scope_task_id: resolved.workTaskId,
    });

    const best = (similarRows ?? [])[0] as { score?: number } | undefined;
    if (best && typeof best.score === "number" && best.score >= similar) {
      skipped += 1;
      continue;
    }

    const { error } = await supabaseAdmin().from("memories").insert({
      user_id: userId,
      kind: item.kind,
      content: item.content,
      source_thread_id: item.sourceThreadId ?? null,
      embedding: toVectorLiteral(embedding),
      // The scope of the write — never taken from the model's arguments.
      scope: resolved.scope,
      agent_id: resolved.agentId,
      work_task_id: resolved.workTaskId,
    });

    if (error) {
      console.warn("[knowledge] could not store a memory:", error.message);
      continue;
    }
    inserted += 1;
  }

  return { inserted, skipped };
}
