import type { MemoryScope } from "@agent/shared";

/**
 * The scope predicate every `memories` access path carries.
 *
 * A memory belongs to exactly one scope: the shared user level, one Bot, or
 * one work task. Every read has to say which scope it wants — the default is
 * `user`, so a path can only ever see the shared level unless it explicitly
 * asks for more (and a Bot/task read without its owner returns **nothing**,
 * never another owner's rows).
 *
 * The 14 access paths are listed in
 * `docs/bots/phase-1/migration-plan.md` §3a.
 */

/** What a caller asks for. */
export type MemoryScopeFilter = {
  /** The scope to read (or write). Defaults to `user`. */
  scope?: MemoryScope;
  /** The Bot that owns the rows (`scope: "bot"`). */
  agentId?: string | null;
  /** The task that owns the rows (`scope: "task"`). */
  workTaskId?: string | null;
};

/** A scope with its owner resolved. */
export type ResolvedMemoryScope = {
  scope: MemoryScope;
  agentId: string | null;
  workTaskId: string | null;
};

/**
 * Resolves the scope of a read or a write.
 *
 * Returns `null` when the request cannot be answered safely: a Bot scope
 * without its Bot, or a task scope without its task. The caller then reads
 * (or writes) nothing at all — it never falls back to a wider scope.
 */
export function resolveMemoryScope(
  filter: MemoryScopeFilter = {},
): ResolvedMemoryScope | null {
  const scope = filter.scope ?? "user";

  if (scope === "user") {
    return { scope, agentId: null, workTaskId: null };
  }

  if (scope === "bot") {
    if (!filter.agentId) return null;
    return { scope, agentId: filter.agentId, workTaskId: null };
  }

  if (scope === "task") {
    if (!filter.workTaskId) return null;
    return {
      scope,
      agentId: filter.agentId ?? null,
      workTaskId: filter.workTaskId,
    };
  }

  return null;
}

/** The columns a scope predicate adds to a query. */
export type MemoryScopeClause = {
  column: "scope" | "agent_id" | "work_task_id";
  value: string;
};

/** The predicate of a scope: always the scope itself, plus its owner. */
export function memoryScopeClauses(
  scope: ResolvedMemoryScope,
): MemoryScopeClause[] {
  const clauses: MemoryScopeClause[] = [{ column: "scope", value: scope.scope }];
  if (scope.scope === "bot" && scope.agentId) {
    clauses.push({ column: "agent_id", value: scope.agentId });
  }
  if (scope.scope === "task" && scope.workTaskId) {
    clauses.push({ column: "work_task_id", value: scope.workTaskId });
  }
  return clauses;
}

/**
 * Adds the scope predicate to a query.
 *
 * Every direct read and delete on `memories` goes through this, so no path
 * can forget the predicate. The `eq` callback keeps the caller's query type
 * (the Supabase builder is far too large to type generically here).
 */
export function applyMemoryScope<T>(
  query: T,
  scope: ResolvedMemoryScope,
  eq: (query: T, column: string, value: string) => T,
): T {
  let next = query;
  for (const clause of memoryScopeClauses(scope)) {
    next = eq(next, clause.column, clause.value);
  }
  return next;
}
