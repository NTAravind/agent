import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

/**
 * The new routes (Phase 6A, step 1) — what they are allowed to do.
 *
 * These are **source-level** assertions (the convention this repository uses
 * for the routes): they prove that every new route authenticates the caller,
 * scopes the read to the caller, validates the request with a shared schema
 * and — for the inbox — decides nothing at all.
 */

const API_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

const ROUTES = [
  "app/api/work-tasks/route.ts",
  "app/api/work-tasks/[id]/route.ts",
  "app/api/agents/[id]/overview/route.ts",
  "app/api/approvals/inbox/route.ts",
  "app/api/workspace/files/route.ts",
  "app/api/workspace/files/[id]/content/route.ts",
  "app/api/workspace/files/[id]/route.ts",
];

describe("the new routes", () => {
  it("every route authenticates the caller", () => {
    for (const route of ROUTES) {
      const text = source(route);
      assert.ok(
        text.includes("requireUser(request)"),
        `${route} authenticates the caller`,
      );
      assert.ok(
        text.includes("toErrorResponse(error)"),
        `${route} answers a failure with the shared error envelope`,
      );
    }
  });

  it("every route scopes the read to the caller — never to a body id", () => {
    for (const route of ROUTES) {
      const text = source(route);
      assert.ok(
        text.includes("user.id"),
        `${route} reads with the caller's id`,
      );
      assert.ok(
        !/user_id:\s*(body|payload|parsed\.data)/.test(text),
        `${route} never takes an owner from the request`,
      );
    }
  });

  it("the list routes validate their query with a shared schema", () => {
    for (const route of [
      "app/api/work-tasks/route.ts",
      "app/api/approvals/inbox/route.ts",
      "app/api/workspace/files/route.ts",
    ]) {
      const text = source(route);
      assert.match(text, /from "@agent\/shared"/, `${route} uses the shared contract`);
      assert.ok(
        text.includes(".safeParse("),
        `${route} validates the query`,
      );
      assert.ok(
        text.includes('code: "bad_request"'),
        `${route} answers a malformed query with a 400`,
      );
    }
  });

  it("the task detail answers 404 for a task of another account", () => {
    const route = source("app/api/work-tasks/[id]/route.ts");
    assert.ok(route.includes("getWorkTaskDetailView(user.id"));
    assert.ok(route.includes('code: "not_found"'));
    assert.ok(route.includes("status: 404"));
  });

  it("the Bot overview answers 404 for a Bot of another account", () => {
    const route = source("app/api/agents/[id]/overview/route.ts");
    assert.ok(route.includes("getBotOverview(user.id"));
    assert.ok(route.includes('code: "not_found"'));
  });

  it("the inbox decides nothing — it only reads", () => {
    const route = source("app/api/approvals/inbox/route.ts");
    assert.ok(!/export async function POST/.test(route), "the inbox has no POST");
    assert.ok(!/\.update\(/.test(route), "the inbox writes nothing");
    assert.ok(!/approvalDecided/.test(route), "the inbox never resumes a run");
    assert.ok(
      route.includes("getApprovalsInbox(user.id"),
      "the inbox reads the caller's approvals",
    );
  });

  it("the inbox reuses the batch view — it does not fork the card", () => {
    const inbox = source("lib/bot-views/inbox.ts");
    assert.ok(
      inbox.includes('buildBatchView({ batchId, rows: batchRows, now })'),
      "the entry carries the very view the existing batch card renders",
    );
    assert.ok(
      !/planBatchDecisions|decideBatchApprovals/.test(inbox),
      "the inbox contains no decision logic of its own",
    );
  });

  it("the workspace content route refuses what it may not show", () => {
    const route = source("app/api/workspace/files/[id]/content/route.ts");
    assert.ok(route.includes("readUserWorkspaceFileContent(user.id"));
    assert.ok(route.includes("WorkspaceUnsupportedMediaError"), "a non-text file is refused");
    assert.ok(route.includes("status: 415"));
    assert.ok(route.includes("WorkspaceFileTooLargeError"), "an oversize file is refused");
    assert.ok(route.includes("status: 413"));
    assert.ok(route.includes('code: "not_found"'), "a foreign file is a 404");
  });

  it("the workspace delete needs no approval and is idempotent", () => {
    const route = source("app/api/workspace/files/[id]/route.ts");
    assert.ok(route.includes("deleteUserWorkspaceFile(user.id"));
    assert.ok(
      !/createApproval|decideApproval|approvalDecided|planBatchDecisions/.test(route),
      "the delete raises no approval — it frees the user's own quota",
    );
    assert.ok(route.includes("alreadyDeleted"), "a repeated delete is answered, not refused");
  });

  it("the workspace routes say so when the workspace is switched off", () => {
    const list = source("app/api/workspace/files/route.ts");
    assert.ok(list.includes("listUserWorkspaceFiles(user.id"));
    const userFiles = source("lib/workspace/user-files.ts");
    assert.ok(
      userFiles.includes("if (!workspaceEnabled())"),
      "the list answers that the workspace is off",
    );
    assert.ok(userFiles.includes("enabled: false"));
  });
});

describe("the new storage", () => {
  it("filters every read on the owner", () => {
    const store = source("lib/bot-views/store.ts");
    const filters = (store.match(/\.eq\("user_id", userId\)/g) ?? []).length;
    assert.ok(
      filters >= 6,
      `every read of the Bot views filters on user_id (found ${filters})`,
    );
  });

  it("filters the workspace reads on the owner too", () => {
    const store = source("lib/workspace/user-files.ts");
    const filters = (store.match(/\.eq\("user_id", userId\)/g) ?? []).length;
    assert.ok(
      filters >= 3,
      `every read of the workspace files filters on user_id (found ${filters})`,
    );
  });

  it("never writes a task, a file or an approval from the views", () => {
    for (const file of [
      "lib/bot-views/work-tasks.ts",
      "lib/bot-views/overview.ts",
      "lib/bot-views/inbox.ts",
    ]) {
      const text = source(file);
      assert.ok(
        !/\.from\("(work_tasks|workspace_files|approvals)"\)/.test(text),
        `${file} reads through the store — it never touches a table itself`,
      );
    }
  });
});
