import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  applyMemoryScope,
  memoryScopeClauses,
  resolveMemoryScope,
} from "@/lib/knowledge/memory-scope";

/**
 * The scope predicate every `memories` access path carries.
 *
 * The rule is simple: a path that does not say which scope it wants gets the
 * shared user level, and a Bot/task read without its owner reads **nothing**
 * (never another owner's rows).
 */

describe("resolveMemoryScope", () => {
  it("defaults to the shared user level", () => {
    assert.deepEqual(resolveMemoryScope(), {
      scope: "user",
      agentId: null,
      workTaskId: null,
    });
    assert.deepEqual(resolveMemoryScope({}), {
      scope: "user",
      agentId: null,
      workTaskId: null,
    });
  });

  it("keeps a Bot scope with its Bot", () => {
    assert.deepEqual(resolveMemoryScope({ scope: "bot", agentId: "agent-a" }), {
      scope: "bot",
      agentId: "agent-a",
      workTaskId: null,
    });
  });

  it("keeps a task scope with its task", () => {
    assert.deepEqual(resolveMemoryScope({ scope: "task", workTaskId: "task-1" }), {
      scope: "task",
      agentId: null,
      workTaskId: "task-1",
    });
  });

  it("refuses an owner-less Bot or task scope instead of widening it", () => {
    assert.equal(resolveMemoryScope({ scope: "bot" }), null);
    assert.equal(resolveMemoryScope({ scope: "bot", agentId: null }), null);
    assert.equal(resolveMemoryScope({ scope: "task" }), null);
    assert.equal(resolveMemoryScope({ scope: "task", workTaskId: null }), null);
  });
});

describe("memoryScopeClauses", () => {
  it("filters the shared user level by scope only", () => {
    const scope = resolveMemoryScope({ scope: "user" });
    assert.ok(scope);
    assert.deepEqual(memoryScopeClauses(scope), [
      { column: "scope", value: "user" },
    ]);
  });

  it("filters a Bot by scope and owner", () => {
    const scope = resolveMemoryScope({ scope: "bot", agentId: "agent-a" });
    assert.ok(scope);
    assert.deepEqual(memoryScopeClauses(scope), [
      { column: "scope", value: "bot" },
      { column: "agent_id", value: "agent-a" },
    ]);
  });

  it("filters a task by scope and owner", () => {
    const scope = resolveMemoryScope({ scope: "task", workTaskId: "task-1" });
    assert.ok(scope);
    assert.deepEqual(memoryScopeClauses(scope), [
      { column: "scope", value: "task" },
      { column: "work_task_id", value: "task-1" },
    ]);
  });
});

describe("applyMemoryScope", () => {
  /** A query builder that records the predicates it was given. */
  function fakeQuery() {
    const calls: Array<{ column: string; value: string }> = [];
    const builder = {
      eq(column: string, value: string) {
        calls.push({ column, value });
        return builder;
      },
    };
    return { builder, calls };
  }

  it("adds the scope predicate to a query", () => {
    const { builder, calls } = fakeQuery();
    const scope = resolveMemoryScope({ scope: "bot", agentId: "agent-a" });
    assert.ok(scope);

    applyMemoryScope(builder, scope, (query, column, value) =>
      query.eq(column, value),
    );

    assert.deepEqual(calls, [
      { column: "scope", value: "bot" },
      { column: "agent_id", value: "agent-a" },
    ]);
  });

  it("never mixes two owners into one query", () => {
    const { builder, calls } = fakeQuery();
    const scope = resolveMemoryScope({ scope: "task", workTaskId: "task-1" });
    assert.ok(scope);

    applyMemoryScope(builder, scope, (query, column, value) =>
      query.eq(column, value),
    );

    assert.equal(
      calls.filter((call) => call.column === "agent_id").length,
      0,
      "a task scope never filters by Bot",
    );
  });
});
