import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

/**
 * Static guards for the Phase 5A workspace migration.
 *
 * The live behaviour (a client UPDATE/DELETE failing with 42501, a client
 * being unable to read another user's object) is checked by
 * `scripts/check-workspace-db.ts` against the real project. These tests run
 * without one and make sure the security-critical statements stay in the
 * migration file: the private bucket, the single per-user SELECT policy, the
 * select-only RLS and the grant-level revoke.
 */

const MIGRATIONS = join(process.cwd(), "..", "..", "db", "migrations");

function migration(name: string): string {
  return readFileSync(join(MIGRATIONS, name), "utf8");
}

/** Lowercase, whitespace-collapsed SQL for resilient matching. */
function normalize(sql: string): string {
  return sql.replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

describe("0034_workspace", () => {
  const sql = normalize(migration("0034_workspace.sql"));

  it("creates the private `workspace` bucket idempotently", () => {
    assert.match(sql, /insert into storage\.buckets \(id, name, public\)/);
    assert.match(sql, /values \('workspace', 'workspace', false\)/);
    assert.match(sql, /on conflict \(id\) do nothing/);
  });

  it("gives the bucket exactly one policy — a per-user SELECT", () => {
    const policies = sql.match(/create policy "workspace_[a-z_]+" on storage\.objects for (\w+)/g) ?? [];
    assert.equal(policies.length, 1, policies.join(" | "));
    assert.match(sql, /create policy "workspace_read_own" on storage\.objects for select/);
    assert.match(sql, /bucket_id = 'workspace' and auth\.uid\(\)::text = \(storage\.foldername\(name\)\)\[1\]/);
    // No client may write or destroy an object in the workspace.
    assert.doesNotMatch(sql, /create policy "workspace_[a-z_]+" on storage\.objects for (insert|update|delete)/);
  });

  it("creates `workspace_files` with the columns the workspace needs", () => {
    assert.match(sql, /create table if not exists workspace_files/);
    for (const column of [
      "user_id uuid not null",
      "path text not null",
      "created_by_agent uuid",
      "work_task_id uuid",
      "group_run_id uuid",
      "run_id uuid",
      "mime text not null",
      "size bigint not null",
      "content_hash text not null",
      "status text not null",
      "description text",
      "private boolean not null default true",
      "deliverable boolean not null default false",
      "expires_at timestamptz",
      "created_at timestamptz not null default now()",
      "updated_at timestamptz not null default now()",
    ]) {
      assert.ok(sql.includes(column), `missing column: ${column}`);
    }
  });

  it("restricts `status` to the four workspace states", () => {
    assert.match(
      sql,
      /check \(status in \('temp','pending_review','kept','discarded'\)\)/,
    );
  });

  it("keeps one path one file", () => {
    assert.match(sql, /constraint workspace_files_path_unique unique \(user_id, path\)/);
  });

  it("indexes the roots, the expiry and the status", () => {
    assert.match(sql, /create index if not exists idx_workspace_files_root/);
    assert.match(sql, /create index if not exists idx_workspace_files_run/);
    assert.match(sql, /create index if not exists idx_workspace_files_expiry/);
    assert.match(sql, /create index if not exists idx_workspace_files_status/);
  });

  it("maintains `updated_at` with the shared trigger", () => {
    assert.match(sql, /execute function update_updated_at_column\(\)/);
  });

  it("gives the clients SELECT only", () => {
    assert.match(sql, /alter table workspace_files enable row level security/);
    assert.match(sql, /create policy workspace_files_select_own on workspace_files for select using \(user_id = auth\.uid\(\)\)/);
    assert.match(
      sql,
      /revoke insert, update, delete on table workspace_files from authenticated, anon/,
    );
    assert.match(sql, /grant select on table workspace_files to authenticated, anon/);
  });

  it("never grants a client write policy", () => {
    assert.doesNotMatch(
      sql,
      /create policy workspace_files_\w+ on workspace_files for (insert|update|delete)/,
    );
  });

  it("reloads the PostgREST schema", () => {
    assert.match(sql, /notify pgrst, 'reload schema'/);
  });
});
