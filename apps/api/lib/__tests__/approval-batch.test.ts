import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { approvalInputDigest } from "@/lib/approval-digest";

/**
 * Phase 3B, step 2 — the batch id on approvals.
 *
 * One delegated round raises one decision batch: every approval of that round
 * shares `batch_id`, the mobile inbox groups them into one card, and the
 * batch endpoint decides them together. Approvals raised outside a batch
 * (ordinary chat, routines) keep `batch_id` NULL and behave as before.
 */

const API_ROOT = join(import.meta.dirname, "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

describe("approval batches (step 2)", () => {
  it("createApproval stores the batch id with the row", () => {
    const approvals = source("lib/approvals.ts");
    // The insert carries batch_id, and the read returns it with the row.
    assert.ok(approvals.includes("batch_id: input.batchId ?? null"));
    assert.ok(approvals.includes("batch_id, created_at"));
  });

  it("every approval row carries batch_id in the shared schema", () => {
    const agents = source("../../packages/shared/src/agents.ts");
    const schema = agents.indexOf("export const ApprovalSchema");
    const consumed = agents.indexOf("consumed_at: z.string()", schema);
    const batch = agents.indexOf("batch_id: z.string().uuid()", schema);
    const created = agents.indexOf("created_at: z.string()", batch);
    assert.ok(schema >= 0, "ApprovalSchema exists");
    assert.ok(consumed > schema, "consumed_at is in the schema");
    assert.ok(batch > consumed, "batch_id follows consumed_at");
    assert.ok(created > batch, "created_at follows batch_id");
  });

  it("the migration adds a nullable, indexed batch_id", () => {
    const migration = source("../../db/migrations/0028_approval_batches.sql");
    assert.ok(migration.includes("ADD COLUMN IF NOT EXISTS batch_id uuid"));
    // Nullable: non-batch approvals (ordinary chat) are unaffected.
    assert.ok(migration.includes("uuid;"));
    assert.ok(
      migration.includes(
        "CREATE INDEX IF NOT EXISTS idx_approvals_batch\n    ON approvals (batch_id)",
      ),
    );
    // And the rollback is documented.
    assert.ok(migration.includes("alter table approvals drop column if exists batch_id"));
  });

  it("lists one batch's approvals, oldest first, scoped to the owner", () => {
    const approvals = source("lib/approvals.ts");
    const list = approvals.indexOf("export async function listBatchApprovals");
    const body = approvals.slice(list, list + 500);
    assert.ok(list > 0, "listBatchApprovals exists");
    assert.ok(body.includes('.eq("batch_id", batchId)'));
    assert.ok(body.includes('.eq("user_id", userId)'));
    assert.ok(body.includes('.order("created_at", { ascending: true })'));
  });

  it("GET /api/approvals returns the exact stored args", () => {
    const route = source("app/api/approvals/route.ts");
    // The inbox renders tool and exact args from the row, never re-derived.
    assert.ok(route.includes("listApprovals("));
    const approvals = source("lib/approvals.ts");
    const columns = approvals.slice(approvals.indexOf("const APPROVAL_COLUMNS"));
    assert.ok(columns.includes("args,"));
    assert.ok(columns.includes("args_digest"));
  });

  it("an approval raised outside a batch keeps batch_id NULL", () => {
    // createApproval is shared: the default null keeps ordinary chat and
    // routines exactly as they are today.
    const approvals = source("lib/approvals.ts");
    assert.ok(approvals.includes("batch_id: input.batchId ?? null"));
  });
});
