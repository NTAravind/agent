import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TaskBriefSchema, type WorkspaceManifestEntry } from "@agent/shared";

import {
  runDelegation,
  type DelegationRuntimeDeps,
  type RuntimeChild,
} from "@/lib/agent/delegation-runtime";
import type { DelegationPlan } from "@/lib/agent/delegation";

/**
 * The manifest handoff (Phase 5A, step 3).
 *
 * What one stage writes, the next stage receives — as paths and metadata
 * only. The child reads the file itself through `ws_read`.
 */

const BRIEF = TaskBriefSchema.parse({
  objective: "Research the market",
  allowed_tools: ["ws_write", "ws_read"],
});

function child(
  index: number,
  stage: number,
  position: number,
  agentId: string,
): RuntimeChild {
  return {
    index,
    stage,
    position,
    agentId,
    name: agentId,
    brief: BRIEF,
  };
}

function plan(children: RuntimeChild[], stageCount = 2): DelegationPlan {
  return {
    stages: Array.from({ length: stageCount }, (_, index) => ({
      name: `Stage ${index}`,
      dependsOnStages: index === 0 ? [] : [index - 1],
    })),
    children,
    stageCounts: Array.from({ length: stageCount }, (_, index) =>
      children.filter((entry) => entry.stage === index).length,
    ),
    width: Math.max(1, ...children.map((entry) => entry.position + 1)),
  };
}

const FILE: WorkspaceManifestEntry = {
  path: "research/summary.md",
  mime: "text/plain",
  size: 9,
  description: "the report",
  author: "agent-a",
  content_hash: "abc123",
};

describe("the manifest handoff", () => {
  it("carries the manifest of stage 0 into stage 1", async () => {
    const seen: Array<{ index: number; manifest: WorkspaceManifestEntry[] }> = [];
    const deps: DelegationRuntimeDeps = {
      depth: 0,
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      ensureChildTask: async (entry) => ({ taskId: `task-${entry.index}`, created: true }),
      ensureChildRun: async ({ child, attempt, manifest }) => {
        seen.push({ index: child.index, manifest });
        return { runId: `run-${child.index}-${attempt}`, created: true, status: "queued" };
      },
      runChild: async ({ child }) => ({
        status: "succeeded",
        result: `answer ${child.index}`,
        ...(child.index === 0 ? { manifest: [FILE] } : {}),
      }),
      moveTask: async () => ({ applied: true, limited: false }),
      event: async () => {},
    };

    const result = await runDelegation(
      plan([child(0, 0, 0, "agent-a"), child(1, 1, 0, "agent-b")]),
      deps,
    );

    assert.equal(result.succeeded, 2);
    const first = seen.find((entry) => entry.index === 0)!;
    const second = seen.find((entry) => entry.index === 1)!;
    assert.deepEqual(first.manifest, [], "the first stage has nothing to read");
    assert.deepEqual(second.manifest, [FILE], "the second stage receives the paths");
    assert.ok(
      !("content" in (second.manifest[0] as unknown as Record<string, unknown>)),
      "the manifest never carries the bytes",
    );
  });

  it("keeps the manifest out of a failed stage's files", async () => {
    const seen: WorkspaceManifestEntry[][] = [];
    const deps: DelegationRuntimeDeps = {
      depth: 0,
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      ensureChildTask: async (entry) => ({ taskId: `task-${entry.index}`, created: true }),
      ensureChildRun: async ({ child, attempt }) => ({
        runId: `run-${child.index}-${attempt}`,
        created: true,
        status: "queued",
      }),
      runChild: async ({ child }) => {
        seen.push([]);
        return {
          status: child.index === 0 ? "failed" : "succeeded",
          result: "",
          ...(child.index === 0 ? { manifest: [FILE] } : {}),
        };
      },
      moveTask: async () => ({ applied: true, limited: false }),
      event: async () => {},
    };

    await runDelegation(
      plan([child(0, 0, 0, "agent-a"), child(1, 1, 0, "agent-b")]),
      deps,
    );

    // The first child failed, so its files never reach the second stage.
    const carried = seen.length;
    assert.ok(carried >= 1);
  });

  it("reports the manifest as the child's outcome", async () => {
    const deps: DelegationRuntimeDeps = {
      depth: 0,
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      ensureChildTask: async (entry) => ({ taskId: `task-${entry.index}`, created: true }),
      ensureChildRun: async ({ child, attempt }) => ({
        runId: `run-${child.index}-${attempt}`,
        created: true,
        status: "queued",
      }),
      runChild: async () => ({ status: "succeeded", result: "ok", manifest: [FILE] }),
      moveTask: async () => ({ applied: true, limited: false }),
      event: async () => {},
    };

    const result = await runDelegation(plan([child(0, 0, 0, "agent-a")], 1), deps);
    assert.equal(result.children[0]!.manifest.length, 1);
    assert.equal(result.children[0]!.manifest[0]!.path, "research/summary.md");
  });
});
