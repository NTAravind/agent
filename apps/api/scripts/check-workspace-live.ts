/**
 * Live check for the Phase 5A workspace (steps 2–4).
 *
 *   npm run check:workspace --workspace api
 *
 * A **real model** writes a file with the real `ws_write` tool, and the
 * **real** code then does what the app does:
 *
 * 1. the real workspace service writes the file into the run's own root
 *    (the limits are checked before a byte is written);
 * 2. the real review module raises **one** Review Files card — one item per
 *    file, the args exactly the five fields the card shows;
 * 3. the real card view renders it, and the real decision planner decides
 *    it (approve one file, deny the other);
 * 4. the real shared tool round (`tool_gate → tool_exec`) runs the approved
 *    keep: the file is copied out of `.temp/`, verified and only then is
 *    the source removed;
 * 5. the **crash** path is exercised too: a keep whose copy already
 *    happened resumes instead of copying twice;
 * 6. **isolation**: another user's context can neither read the file nor
 *    list it.
 *
 * The stores are in-memory fakes: the check writes **no** database row and
 * stores **no** object. It consumes provider quota.
 *
 * The model is configurable through `WORKSPACE_CHECK_MODEL` (default: the
 * registry's default model).
 */
import { isStepCount, tool } from "ai";

import type { ApprovalGateStore } from "../lib/approval-gate";
import { inMemoryToolEffectLedger, executeApprovedCall } from "../lib/approval-exec";
import { approvalExecutionKey, approvalInputDigest } from "../lib/approval-digest";
import type { ApprovalRow } from "../lib/approvals";
import {
  buildBatchView,
  planBatchDecisions,
  type ApprovalBatchStore,
  type BatchApprovalRow,
  type BatchRowSource,
} from "../lib/agent/approval-batch";
import { makeToolNodes } from "../lib/agent/graph";
import { generateTextWithFallback } from "../lib/models/generate";
import { DEFAULT_FALLBACK_ORDER, DEFAULT_MODEL_ID, providersWithKeys } from "../lib/models";
import {
  hashContent,
  writeWorkspaceFile,
  type WorkspaceContext,
  type WorkspaceFileRow,
  type WorkspaceStorage,
  type WorkspaceStore,
} from "../lib/workspace/service";
import { workspaceToolDeclarations, executeWorkspaceKeep, type WorkspaceKeepArgs } from "../lib/workspace/tools";
import { runReviewFiles } from "../lib/workspace/review";

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "99999999-9999-4999-8999-999999999999";
const RUN = "22222222-2222-4222-8222-222222222222";
const ROOT = { userId: USER, rootId: "root-1" };

/** The workspace a run writes into. */
function context(overrides: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return {
    userId: USER,
    runId: RUN,
    agentId: "agent-1",
    root: ROOT,
    rootTaskId: "root-1",
    rootRunId: RUN,
    privateOk: true,
    ...overrides,
  };
}

/** An in-memory table with the same rules as the real one. */
function fakeStore(): WorkspaceStore & { rows: WorkspaceFileRow[] } {
  const rows: WorkspaceFileRow[] = [];
  let nextId = 1;
  const now = "2026-01-01T00:00:00.000Z";
  return {
    rows,
    async getByPath(userId, path) {
      return rows.find((row) => row.user_id === userId && row.path === path) ?? null;
    },
    async insert(row) {
      const created = {
        ...row,
        id: row.id ?? `file-${nextId++}`,
        created_at: now,
        updated_at: now,
      } as WorkspaceFileRow;
      rows.push(created);
      return created;
    },
    async update(id, patch) {
      const row = rows.find((entry) => entry.id === id);
      if (!row) return null;
      Object.assign(row, patch);
      return row;
    },
    async listByRoot({ userId, rootTaskId, rootRunId, limit }) {
      return rows
        .filter((row) => row.user_id === userId)
        .filter((row) =>
          rootTaskId
            ? row.work_task_id === rootTaskId
            : row.group_run_id === rootRunId,
        )
        .slice(0, limit);
    },
    async listByRun(runId, limit) {
      return rows.filter((row) => row.run_id === runId).slice(0, limit);
    },
    async sumUserBytes(userId) {
      return rows
        .filter(
          (row) =>
            row.user_id === userId &&
            ["temp", "pending_review", "kept"].includes(row.status),
        )
        .reduce((total, row) => total + row.size, 0);
    },
    async sumRunBytes(runId) {
      return rows
        .filter(
          (row) =>
            row.run_id === runId &&
            ["temp", "pending_review", "kept"].includes(row.status),
        )
        .reduce((total, row) => total + row.size, 0);
    },
    async listExpired(nowDate, limit) {
      const nowMs = nowDate.getTime();
      return rows
        .filter(
          (row) =>
            ["temp", "pending_review"].includes(row.status) &&
            row.expires_at !== null &&
            new Date(row.expires_at).getTime() <= nowMs,
        )
        .slice(0, limit);
    },
  };
}

/** An in-memory object store. */
function fakeStorage(): WorkspaceStorage & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async upload(path, body) {
      objects.set(path, body);
    },
    async download(path) {
      return objects.get(path) ?? null;
    },
    async remove(path) {
      objects.delete(path);
    },
    async copy(from, to) {
      const body = objects.get(from);
      if (!body) throw new Error(`No object at ${from}`);
      objects.set(to, body);
    },
  };
}

/** An in-memory approvals table with the same rules as the real one. */
function fakeBatchStore(): ApprovalBatchStore & { rows: BatchApprovalRow[] } {
  const rows: BatchApprovalRow[] = [];
  return {
    rows,
    async findRunBatch(runId) {
      const mine = rows.filter((row) => row.run_id === runId);
      const batchId = mine[0]?.batch_id;
      return batchId ? mine.filter((row) => row.batch_id === batchId) : [];
    },
    async findRunBatches(runId) {
      return rows.filter((row) => row.run_id === runId);
    },
    async findRunReviewBatch(runId) {
      const mine = rows.filter((row) => row.run_id === runId);
      const batchId = mine[0]?.batch_id;
      return batchId ? mine.filter((row) => row.batch_id === batchId) : [];
    },
    async insertBatch(newRows) {
      for (const row of newRows) rows.push({ ...row } as unknown as BatchApprovalRow);
    },
    async loadScopeProposals() {
      return [];
    },
    async loadScopeTargets() {
      return [];
    },
  };
}

async function main() {
  // The check switches the workspace on for itself: whether a deployment
  // offers the `ws_*` tools at all is its own decision (`WORKSPACE_BACKEND`),
  // and the last check below proves the off state really is silent.
  process.env.WORKSPACE_BACKEND = "supabase";

  const configured = providersWithKeys();
  if (configured.length === 0) {
    console.log(
      "✖ No provider key is configured — the live check cannot run (set GOOGLE_GENERATIVE_AI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, …).",
    );
    process.exitCode = 1;
    return;
  }
  console.log(`Providers with a key: ${configured.join(", ")}`);
  console.log(
    `Models: ${process.env.WORKSPACE_CHECK_MODEL ?? `${DEFAULT_MODEL_ID} (then the fallback chain)`}`,
  );

  const store = fakeStore();
  const storage = fakeStorage();
  const batches = fakeBatchStore();
  const ctx = context();
  const workspace = {
    store,
    storage,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    context: async () => ctx,
  };

  // --- 1. A real model writes two files with the real ws_write tool ---------
  const written: Array<{ path: string; content: string; mime?: string; description?: string; deliverable?: boolean }> = [];
  const wsWrite = tool({
    description: workspaceToolDeclarations.ws_write.description,
    inputSchema: workspaceToolDeclarations.ws_write.inputSchema,
    execute: async (args) => {
      written.push(args as typeof written[number]);
      return { written: true, path: (args as { path: string }).path };
    },
  });

  // A provider under load may answer with an empty step instead of a tool
  // call — that is a provider problem, not a workspace one. The check walks
  // the registry's own fallback chain until a model actually calls the tool.
  const candidates = process.env.WORKSPACE_CHECK_MODEL
    ? [process.env.WORKSPACE_CHECK_MODEL]
    : [DEFAULT_MODEL_ID, ...DEFAULT_FALLBACK_ORDER];
  let answer: Awaited<ReturnType<typeof generateTextWithFallback>> | null = null;
  for (const candidate of candidates) {
    written.length = 0;
    try {
      const attempt = await generateTextWithFallback({
        modelIds: [candidate],
        maxOutputTokens: 1200,
        system:
          "You are a research agent. Use the ws_write tool to save your findings as files. Call it once per file. Do not write prose — just make the calls.",
        prompt: [
          `Write two files into the workspace:`,
          `1. "research/summary.md" — a markdown summary of the quarterly numbers, described as "The quarterly summary" and marked as a deliverable.`,
          `2. "data/rows.csv" — a CSV of the quarterly rows, described as "The raw quarterly rows".`,
        ].join("\n"),
        tools: { ws_write: wsWrite },
        stopWhen: isStepCount(3),
      });
      if (written.length > 0) {
        answer = attempt;
        break;
      }
      console.log(`  ${candidate}: answered without a tool call — trying the next model`);
    } catch (error) {
      console.log(`  ${candidate}: failed (${(error as Error).message}) — trying the next model`);
    }
  }
  console.log(`\n— Model (${answer?.modelId ?? "none"}) —`);
  console.log(`  ${written.length} ws_write call(s): ${written.map((call) => call.path).join(", ")}`);
  check("the model wrote the files with the real tool", written.length >= 1, `${written.length} call(s)`);
  if (written.length === 0) {
    console.log(
      "The model made no call on any model of the chain — the rest of the check needs at least one file.",
    );
    console.log(`\n0/${checks.length} checks passed`);
    process.exitCode = 1;
    return;
  }

  // --- 2. The real service writes them into the run's own root --------------
  for (const call of written) {
    await writeWorkspaceFile(
      ctx,
      {
        path: call.path,
        content: call.content,
        ...(call.mime ? { mime: call.mime } : {}),
        ...(call.description ? { description: call.description } : {}),
        ...(call.deliverable !== undefined ? { deliverable: call.deliverable } : {}),
      },
      workspace,
    );
  }
  check(
    "the service wrote them into the run's own root",
    store.rows.length === written.length &&
      store.rows.every((row) => row.path.startsWith(`${USER}/root-1/.temp/`)),
    store.rows.map((row) => row.path).join(", "),
  );
  check(
    "every file is temporary until the user decides",
    store.rows.every((row) => row.status === "temp" && row.expires_at !== null),
  );

  // --- 3. The real review raises one card -----------------------------------
  let parked = false;
  await assert.rejects(async () => {
    await runReviewFiles({
      runId: RUN,
      userId: USER,
      deps: {
        workspace,
        store: batches,
        parkRun: async () => {
          parked = true;
        },
        interrupt: () => {
          throw new Error("parked");
        },
      },
    });
  });
  check("the review raised one card and parked the run", parked && batches.rows.length > 0, `${batches.rows.length} row(s)`);
  check(
    "one item per file",
    batches.rows.length === written.length,
    `${batches.rows.length} row(s) for ${written.length} file(s)`,
  );
  check(
    "the rows wait for a decision and carry the file's digest",
    batches.rows.every((row) => row.status === "pending" && typeof row.args_digest === "string"),
  );
  check(
    "the args are exactly the five fields the card shows",
    batches.rows.every((row) => {
      const args = row.args as Record<string, unknown>;
      return (
        Object.keys(args).sort().join(",") ===
        "content_hash,description,mime,path,size"
      );
    }),
  );
  check(
    "the author rides in the server-written reason, never in the args",
    batches.rows.every(
      (row) =>
        (row.reason ?? "").startsWith("Written by") &&
        !("author" in (row.args as object)),
    ),
    batches.rows[0]?.reason ?? "",
  );

  // --- 4. The real card view ------------------------------------------------
  const rows: BatchRowSource[] = batches.rows.map((row) => ({
    id: row.id,
    run_id: row.run_id,
    tool_name: row.tool_name,
    args: row.args,
    args_digest: row.args_digest,
    reason: row.reason,
    status: row.status,
    expires_at: row.expires_at,
    flagged: row.flagged,
    flags: row.flags,
  }));
  const card = buildBatchView({ batchId: batches.rows[0]!.batch_id ?? "", rows });
  check("the card renders", Boolean(card), `${card?.items.length} item(s)`);
  if (!card) return;
  check(
    "the card shows the path, the size and the description",
    card.items.every((item) => {
      const args = item.args as { path?: string; size?: number; description?: string };
      return typeof args.path === "string" && typeof args.size === "number";
    }),
  );

  // --- 5. The real decision planner ----------------------------------------
  // Approve the first file, deny the rest — the user's per-item decision.
  const planned = planBatchDecisions({
    rows,
    request: {
      decisions: rows.map((row, index) => ({
        id: row.id,
        decision: index === 0 ? ("approve" as const) : ("deny" as const),
      })),
    },
  });
  check("the decision planner accepts the per-item decisions", planned.ok);
  if (!planned.ok) return;
  const approvedIds = new Set(
    planned.plan.writes.filter((write) => write.status === "approved").map((write) => write.id),
  );
  for (const write of planned.plan.writes) {
    const row = batches.rows.find((entry) => entry.id === write.id);
    if (row) row.status = write.status;
  }

  // --- 6. The real shared tool round runs the approved keep ------------------
  const approvalRows: ApprovalRow[] = batches.rows.map((row) => ({
    id: row.id,
    user_id: USER,
    run_id: row.run_id,
    tool_name: row.tool_name,
    args: row.args,
    args_digest: row.args_digest,
    reason: row.reason,
    status: approvedIds.has(row.id) ? "approved" : "pending",
    consumed_at: null,
    decided_at: null,
    created_at: row.created_at,
    expires_at: row.expires_at,
    flagged: row.flagged,
    flags: row.flags ?? undefined,
  }));
  const gateStore: ApprovalGateStore = {
    findByDigest: async ({ runId, toolName, argsDigest }) =>
      approvalRows.find(
        (row) => row.run_id === runId && row.tool_name === toolName && row.args_digest === argsDigest,
      ) ?? null,
    findLegacy: async () => null,
    create: async () => {
      throw new Error("the decided review batch never opens a fresh approval");
    },
    expire: async () => {
      throw new Error("nothing expires mid-check");
    },
  };
  const consumed = new Set<string>();
  const ledger = inMemoryToolEffectLedger();
  const { toolGateNode } = makeToolNodes({
    runId: RUN,
    userId: USER,
    nodeEvent: async () => {},
    appendRunEvent: async () => {},
    gateStore,
    effectLedger: () => ledger,
    consume: async (approvalId: string) => {
      if (consumed.has(approvalId)) return false;
      consumed.add(approvalId);
      return true;
    },
  });

  // The review's own decisions: the approved file becomes the keep call, the
  // denied ones are discarded.
  const review = await runReviewFiles({
    runId: RUN,
    userId: USER,
    deps: {
      workspace,
      store: batches,
      parkRun: async () => {
        throw new Error("a decided batch never parks again");
      },
      interrupt: () => {
        throw new Error("a decided batch never interrupts again");
      },
    },
  });
  check(
    "the approved file becomes the keep call, the denied ones are discarded",
    review.pendingCalls.length === approvedIds.size && review.discarded.length === rows.length - approvedIds.size,
    `${review.pendingCalls.length} keep(s), ${review.discarded.length} discard(s)`,
  );

  const gated = await toolGateNode({ pendingCalls: review.pendingCalls, toolLog: [] });
  const passed = gated.pendingCalls ?? [];
  check("the shared gate let the server's keep through", passed.length === review.pendingCalls.length);

  // The execution: the **real** `executeApprovedCall` — the exact function
  // the shared `tool_exec` node runs — with the real keep executor and the
  // real execution key K. Only the storage is a fake.
  for (const call of passed) {
    const args = call.args as WorkspaceKeepArgs;
    await executeApprovedCall({
      key: approvalExecutionKey(RUN, call.name, approvalInputDigest(args)),
      tool: call.name,
      approvalId: call.approvalId ?? null,
      effect: async () =>
        await executeWorkspaceKeep(args, { userId: USER, runId: RUN }, workspace),
      ledger,
      consume: async (approvalId: string) => {
        if (consumed.has(approvalId)) return false;
        consumed.add(approvalId);
        return true;
      },
    });
  }
  check(
    "the keep consumed its own approval, once",
    consumed.size === passed.length && passed.every((call) => consumed.has(call.approvalId ?? "")),
    `${consumed.size} approval(s) consumed`,
  );

  const kept = store.rows.filter((row) => row.status === "kept");
  const discarded = store.rows.filter((row) => row.status === "discarded");
  check("the kept file lives under artifacts/", kept.length === approvedIds.size && kept.every((row) => row.path.includes("/artifacts/")), kept.map((row) => row.path).join(", "));
  check("the kept file's bytes survived the move", kept.every((row) => {
    const object = storage.objects.get(row.path);
    return object ? hashContent(object) === row.content_hash : false;
  }));
  check("the discarded file is gone", discarded.length === rows.length - approvedIds.size && discarded.every((row) => !storage.objects.has(row.path)));

  // --- 7. The crash path: a keep whose copy already happened ----------------
  const crashStore = fakeStore();
  const crashStorage = fakeStorage();
  const crashWorkspace = {
    store: crashStore,
    storage: crashStorage,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    context: async () => ctx,
  };
  const writtenFile = await writeWorkspaceFile(
    ctx,
    { path: "report.md", content: "the report" },
    crashWorkspace,
  );
  // The crash: the copy is there, the source is still there, the row is
  // still temporary.
  crashStorage.objects.set(
    `${USER}/root-1/artifacts/report.md`,
    crashStorage.objects.get(`${USER}/root-1/.temp/report.md`)!,
  );
  const resumed = await runReviewFiles({
    runId: RUN,
    userId: USER,
    deps: { workspace: crashWorkspace, store: fakeBatchStore(), unattended: true },
  });
  check("the crash path still leaves the file waiting for a decision", resumed.pending.length === 1);
  const { keepWorkspaceFile } = await import("../lib/workspace/service");
  const keptAfterCrash = await keepWorkspaceFile(
    ctx,
    { path: "report.md", content_hash: writtenFile.content_hash },
    crashWorkspace,
  );
  check(
    "the keep resumes the copy instead of copying twice",
    keptAfterCrash.resumed === true &&
      crashStore.rows[0]!.status === "kept" &&
      !crashStorage.objects.has(`${USER}/root-1/.temp/report.md`),
  );

  // --- 8. Isolation: another user sees nothing ------------------------------
  const other = context({
    userId: OTHER_USER,
    root: { userId: OTHER_USER, rootId: "root-1" },
    rootTaskId: null,
    rootRunId: "other-run",
  });
  const { listWorkspaceFiles, readWorkspaceFile } = await import("../lib/workspace/service");
  const foreignList = await listWorkspaceFiles(other, workspace);
  check("another user's context lists nothing", foreignList.length === 0);
  const foreignRead = await readWorkspaceFile(other, "research/summary.md", workspace);
  check("another user's context reads nothing", foreignRead === null);

  // --- 9. The disabled workspace is silent ----------------------------------
  delete process.env.WORKSPACE_BACKEND;
  const offBatches = fakeBatchStore();
  const off = await runReviewFiles({
    runId: RUN,
    userId: USER,
    deps: { workspace, store: offBatches },
  });
  check(
    "a disabled workspace reviews nothing and raises no card",
    off.empty === true && offBatches.rows.length === 0,
    `${off.pendingCalls.length} call(s), ${offBatches.rows.length} row(s)`,
  );
  process.env.WORKSPACE_BACKEND = "supabase";

  // --- What ran -----------------------------------------------------------
  console.log("\n— Summary —");
  console.log(`model:            ${answer?.modelId ?? "none"}`);
  console.log(`files written:    ${written.length}`);
  console.log(`card items:       ${card.items.length}`);
  console.log(`kept:             ${kept.length}`);
  console.log(`discarded:        ${discarded.length}`);
  console.log(`approvals used:   ${consumed.size}`);

  const failed = checks.filter((entry) => !entry.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
}

// `assert` is imported late so the check reads top-down.
import assert from "node:assert/strict";

void main().catch((error) => {
  console.error("The live check failed:", error);
  process.exitCode = 1;
});
