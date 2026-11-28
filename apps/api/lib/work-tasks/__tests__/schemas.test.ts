import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ProposedActionSchema,
  TaskBriefSchema,
  WorkTaskCreateSchema,
  WorkTaskSchema,
} from "@agent/shared";

/**
 * The shared work-task contracts.
 *
 * They are the contract between the API and the app — the caps in
 * particular: a brief can never ask for more than the ceiling allows.
 */

describe("TaskBrief", () => {
  it("fills the defaults of an empty brief", () => {
    const brief = TaskBriefSchema.parse({ objective: "buy milk" });

    assert.equal(brief.objective, "buy milk");
    assert.deepEqual(brief.context, []);
    assert.deepEqual(brief.memory_refs, []);
    assert.deepEqual(brief.skills, []);
    assert.deepEqual(brief.allowed_tools, []);
    assert.deepEqual(brief.completion_criteria, {});
    assert.deepEqual(brief.workspace_manifest, []);
    assert.deepEqual(brief.stages, []);
  });

  it("keeps the ceilings of Q13", () => {
    const brief = TaskBriefSchema.parse({ objective: "buy milk" });

    assert.equal(brief.caps.max_depth, 2);
    assert.equal(brief.caps.max_children, 25);
    assert.equal(brief.caps.max_parallel, 4);
    assert.equal(brief.caps.max_revisions, 2);
    assert.equal(brief.caps.max_plan_bytes, 65_536);
  });

  it("refuses caps above the ceiling", () => {
    assert.equal(
      TaskBriefSchema.safeParse({
        objective: "buy milk",
        caps: { max_depth: 3 },
      }).success,
      false,
    );
    assert.equal(
      TaskBriefSchema.safeParse({
        objective: "buy milk",
        caps: { max_children: 26 },
      }).success,
      false,
    );
    assert.equal(
      TaskBriefSchema.safeParse({
        objective: "buy milk",
        caps: { max_parallel: 5 },
      }).success,
      false,
    );
    assert.equal(
      TaskBriefSchema.safeParse({
        objective: "buy milk",
        caps: { max_revisions: 3 },
      }).success,
      false,
    );
    assert.equal(
      TaskBriefSchema.safeParse({
        objective: "buy milk",
        caps: { max_plan_bytes: 65_537 },
      }).success,
      false,
    );
  });

  it("keeps the stage order and the stage dependencies", () => {
    const brief = TaskBriefSchema.parse({
      objective: "plan the trip",
      stages: [
        { name: "collect" },
        { name: "book", dependsOnStages: [0] },
        { name: "pay", dependsOnStages: [1] },
      ],
    });

    assert.deepEqual(
      brief.stages.map((stage) => stage.name),
      ["collect", "book", "pay"],
    );
    assert.deepEqual(brief.stages[1].dependsOnStages, [0]);
    assert.deepEqual(brief.stages[0].dependsOnStages, []);
  });
});

describe("WorkTaskCreate", () => {
  it("takes the caller's request id", () => {
    const created = WorkTaskCreateSchema.parse({
      objective: "buy milk",
      client_request_id: "request-1",
    });
    assert.equal(created.client_request_id, "request-1");
  });

  it("accepts the camelCase spelling of the request id", () => {
    const created = WorkTaskCreateSchema.parse({
      objective: "buy milk",
      clientRequestId: "request-2",
    });
    assert.equal(created.client_request_id, "request-2");
  });

  it("needs an objective", () => {
    assert.equal(WorkTaskCreateSchema.safeParse({}).success, false);
  });
});

describe("WorkTask", () => {
  it("parses a task row", () => {
    const task = WorkTaskSchema.parse({
      id: "11111111-1111-4111-8111-111111111111",
      userId: "22222222-2222-4222-8222-222222222222",
      agentId: null,
      rootTaskId: null,
      parentTaskId: null,
      stage: 0,
      dependsOn: [],
      idempotencyKey: null,
      conversationId: null,
      routineId: null,
      objective: "buy milk",
      brief: { objective: "buy milk" },
      plan: [],
      status: "pending",
      result: null,
      completionCriteria: {},
      revisionCount: 0,
      startedAt: null,
      finishedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.equal(task.status, "pending");
    assert.equal(task.brief.caps.max_revisions, 2);
  });

  it("knows the skipped status", () => {
    const skipped = WorkTaskSchema.safeParse({
      id: "11111111-1111-4111-8111-111111111111",
      userId: "22222222-2222-4222-8222-222222222222",
      agentId: null,
      rootTaskId: null,
      parentTaskId: null,
      stage: 0,
      dependsOn: [],
      idempotencyKey: null,
      conversationId: null,
      routineId: null,
      objective: "buy milk",
      brief: { objective: "buy milk" },
      plan: [],
      status: "skipped",
      result: null,
      completionCriteria: {},
      revisionCount: 0,
      startedAt: null,
      finishedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(skipped.success, true);
  });
});

describe("ProposedAction", () => {
  it("keeps the tool, the arguments, the digest and the reason", () => {
    const action = ProposedActionSchema.parse({
      tool: "create_task",
      args: { title: "Buy milk" },
      args_digest: "a".repeat(64),
      rationale: "the plan says so",
    });

    assert.equal(action.tool, "create_task");
    assert.deepEqual(action.args, { title: "Buy milk" });
    assert.equal(action.args_digest, "a".repeat(64));
    assert.equal(action.rationale, "the plan says so");
  });

  it("refuses a digest that is not a sha256", () => {
    assert.equal(
      ProposedActionSchema.safeParse({
        tool: "create_task",
        args_digest: "not-a-digest",
      }).success,
      false,
    );
  });
});
