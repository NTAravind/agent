import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

/**
 * Static guards for the Phase 2 migrations.
 *
 * The live behaviour (a client UPDATE/DELETE failing with 42501) is checked
 * by `scripts/check-work-tasks-rls.ts` against a real database. These tests
 * run without one and make sure the security-critical statements stay in the
 * migration files: the grant-level revoke, the select-only policy, the
 * approval lookup index and the one-open-approval-per-call index.
 */

const MIGRATIONS = join(process.cwd(), "..", "..", "db", "migrations");

function migration(name: string): string {
  return readFileSync(join(MIGRATIONS, name), "utf8");
}

/** Lowercase, whitespace-collapsed SQL for resilient matching. */
function normalize(sql: string): string {
  return sql.replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

describe("0023_work_tasks", () => {
  const sql = normalize(migration("0023_work_tasks.sql"));

  it("revokes DML from the API roles at grant level", () => {
    assert.match(
      sql,
      /revoke insert, update, delete on table work_tasks from authenticated, anon/,
    );
  });

  it("grants only SELECT to the API roles", () => {
    assert.match(sql, /grant select on table work_tasks to authenticated, anon/);
  });

  it("has exactly one policy, and it is a SELECT policy", () => {
    const policies = [...sql.matchAll(/create policy\s+(\w+)\s+on work_tasks\s+for\s+(\w+)/g)];
    assert.equal(policies.length, 1, `policies: ${policies.map((p) => p[0]).join(" | ")}`);
    assert.equal(policies[0][2], "select");
  });

  it("keeps the shared updated_at trigger instead of redefining the function", () => {
    assert.match(sql, /execute function update_updated_at_column\(\)/);
    assert.doesNotMatch(sql, /create or replace function update_updated_at_column/);
  });

  it("allows the skipped status", () => {
    assert.match(sql, /'completed','failed','cancelled','skipped'/);
  });

  it("drops the agent pointer instead of the task when a Bot is deleted", () => {
    assert.match(sql, /agent_id uuid references agents\(id\) on delete set null/);
  });

  it("keeps the idempotency key unique per user", () => {
    assert.match(
      sql,
      /create unique index if not exists idx_work_tasks_idempotency on work_tasks \(user_id, idempotency_key\) where idempotency_key is not null/,
    );
  });
});

describe("0025_memories_scope", () => {
  const sql = normalize(migration("0025_memories_scope.sql"));

  it("constrains a memory's shape to its scope", () => {
    assert.match(sql, /constraint memories_scope_shape/);
    assert.match(sql, /scope = 'user' and agent_id is null and work_task_id is null/);
    assert.match(sql, /scope = 'bot' and agent_id is not null and work_task_id is null/);
    assert.match(sql, /scope = 'task' and work_task_id is not null/);
  });

  it("cascades bot and task memories with their owner", () => {
    assert.match(sql, /agent_id uuid references agents\(id\) on delete cascade/);
    assert.match(sql, /work_task_id uuid references work_tasks\(id\) on delete cascade/);
  });

  it("keeps the previous RPC definitions in a comment for the rollback", () => {
    const raw = migration("0025_memories_scope.sql");
    assert.match(raw, /-- create or replace function search_notes\(/);
    assert.match(raw, /-- create or replace function search_memories\(/);
  });

  it("defaults the scope parameter to user", () => {
    assert.match(sql, /p_scope text default 'user'/);
  });
});

describe("0026_approvals_args_digest", () => {
  const sql = normalize(migration("0026_approvals_args_digest.sql"));

  it("adds the digest and the consume marker", () => {
    assert.match(sql, /add column if not exists args_digest text/);
    assert.match(sql, /add column if not exists consumed_at timestamptz/);
  });

  it("indexes the gate's lookup key", () => {
    assert.match(sql, /idx_approvals_run_tool_digest on approvals \(run_id, tool_name, args_digest\)/);
  });

  it("allows at most one open approval per exact call", () => {
    assert.match(
      sql,
      /create unique index if not exists idx_approvals_pending_unique on approvals \(run_id, tool_name, args_digest\) where status = 'pending'/,
    );
  });
});
