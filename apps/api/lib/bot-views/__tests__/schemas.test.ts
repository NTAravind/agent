import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ApprovalsInboxQuerySchema,
  BooleanQuerySchema,
  WorkTaskListQuerySchema,
  WorkspaceFilesQuerySchema,
} from "@agent/shared";

/**
 * The shared contracts of the Bot views (Phase 6A, step 1).
 *
 * The query schemas are the **only** way the new routes read a parameter:
 * they are parsed from the URL, validated, and handed to the view. A
 * malformed filter is a 400 — never a silently ignored one.
 */

describe("the query schemas", () => {
  it("reads a boolean flag the way a person writes it", () => {
    assert.equal(BooleanQuerySchema.parse("1"), true);
    assert.equal(BooleanQuerySchema.parse("true"), true);
    assert.equal(BooleanQuerySchema.parse("yes"), true);
    assert.equal(BooleanQuerySchema.parse("0"), false);
    assert.equal(BooleanQuerySchema.parse("false"), false);
    assert.equal(BooleanQuerySchema.parse("no"), false);
    assert.equal(BooleanQuerySchema.parse(true), true);
  });

  it("never reads the string 'false' as true", () => {
    // `Boolean("false")` is true — the flag must not fall into that trap.
    const parsed = WorkTaskListQuerySchema.parse({ root_only: "false" });
    assert.equal(parsed.root_only, false);
  });

  it("defaults the task list to the first page of every task", () => {
    const parsed = WorkTaskListQuerySchema.parse({});
    assert.equal(parsed.limit, 20);
    assert.equal(parsed.offset, 0);
    assert.equal(parsed.root_only, false);
    assert.equal(parsed.agent_id, undefined);
    assert.equal(parsed.status, undefined);
  });

  it("bounds the page", () => {
    assert.equal(WorkTaskListQuerySchema.safeParse({ limit: "0" }).success, false);
    assert.equal(WorkTaskListQuerySchema.safeParse({ limit: "500" }).success, false);
    assert.equal(WorkTaskListQuerySchema.safeParse({ offset: "-1" }).success, false);
    assert.equal(WorkspaceFilesQuerySchema.safeParse({ limit: "500" }).success, false);
  });

  it("refuses an id that is not a uuid", () => {
    assert.equal(WorkTaskListQuerySchema.safeParse({ agent_id: "nope" }).success, false);
    assert.equal(ApprovalsInboxQuerySchema.safeParse({ agent_id: "nope" }).success, false);
  });

  it("refuses a status that is not one of the shared ones", () => {
    assert.equal(WorkTaskListQuerySchema.safeParse({ status: "running" }).success, true);
    assert.equal(WorkTaskListQuerySchema.safeParse({ status: "nope" }).success, false);
    assert.equal(WorkspaceFilesQuerySchema.safeParse({ status: "kept" }).success, true);
    assert.equal(WorkspaceFilesQuerySchema.safeParse({ status: "nope" }).success, false);
  });
});
