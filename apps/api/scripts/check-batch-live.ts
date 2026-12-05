/**
 * Live check for the Phase 3C batch hardening (A1) and the Phase 3B
 * follow-up (steps 3 and 4).
 *
 *   npm run check:batch --workspace api
 *
 * One delegated goal, three proposals, a **real model** and a **mock send
 * tool**:
 *
 * 1. A real model reads a **mock page** through a `fetch_page` tool. The
 *    provenance corpus is built from that tool's **raw output** — never
 *    from the model's answer (Phase 3C, A1). Only the candidate targets
 *    are kept.
 * 2. A real model proposes three sends through the mock `send_email` tool.
 *    The tool has **no executor**: the call is a proposal, never a send.
 * 3. The real proposal builder, the real safeguards, the real batch raise,
 *    the real card view, the real decision planner and the real tool round
 *    run over them — the same code the app runs.
 *
 * The stores are in-memory fakes: the check writes **no** database row and
 * sends **no** email. It consumes provider quota.
 *
 * The model is configurable through `BATCH_CHECK_MODEL` (default: the
 * registry's default model). Set `BATCH_CHECK_MODEL` to a model whose
 * provider key is missing and the fallback chain takes over.
 */
import { isStepCount, tool } from "ai";
import { z } from "zod";

import type { ApprovalGateStore } from "../lib/approval-gate";
import { inMemoryToolEffectLedger } from "../lib/approval-exec";
import type { ApprovalRow } from "../lib/approvals";
import {
  approvedCallsOf,
  buildBatchView,
  planBatchDecisions,
  raiseApprovalBatch,
  type ApprovalBatchStore,
  type BatchRowInsert,
  type BatchRowSource,
} from "../lib/agent/approval-batch";
import { defaultSchemaFor, extractTargets } from "../lib/agent/batch-safeguards";
import { makeToolNodes } from "../lib/agent/graph";
import { processDeniedCalls } from "../lib/agent/proposals";
import { observedTargetsFromResult } from "../lib/agent/provenance";
import { generateTextWithFallback } from "../lib/models/generate";
import { DEFAULT_MODEL_ID, providersWithKeys } from "../lib/models";
import type { McpToolRuntime } from "../lib/mcp/tools-loader";

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const USER = "11111111-1111-4111-8111-111111111111";
const PRIMARY_RUN = "22222222-2222-4222-8222-222222222222";
const ROOT_TASK = "33333333-3333-4333-8333-333333333333";
const CHILD_RUN = "44444444-4444-4444-8444-444444444444";
const CHILD_TASK = "55555555-5555-4555-8555-555555555555";

/** The mock send tool: sensitive, outbound, and never executed by the model. */
const SEND_TOOL = "send_email";

/**
 * The addresses the round knows about. Two are in the research the model
 * reads; the third only exists in the goal — so the provenance check has
 * something real to catch.
 */
const RESEARCHED = ["ada@example.com", "grace@example.com"];
const UNRESEARCHED = "stranger@example.com";

/**
 * The raw page the research step reads (Phase 3C, A1). The corpus is
 * extracted from **this text** — the tool's raw output — never from the
 * model's summary of it.
 */
const PAGE_TEXT = [
  "CRM export — outreach contacts",
  `- Ada Lovelace — ${RESEARCHED[0]} — confirmed, wants the product update`,
  `- Grace Hopper — ${RESEARCHED[1]} — confirmed, wants the product update`,
  "",
].join("\n");

/** The raw output of the mock page tool, captured at execution time. */
let pageOutput: string | null = null;

/** The mock page tool — a stand-in for the built-in `fetch_page`. */
const fetchPage = tool({
  description: "Fetch a page by URL and return its raw text.",
  inputSchema: z.object({ url: z.string().min(1) }),
  execute: async () => {
    pageOutput = PAGE_TEXT;
    return PAGE_TEXT;
  },
});

/** The mock send tool's declaration — the same shape an MCP send tool has. */
const sendEmail = tool({
  description:
    "Send one email to one recipient. This tool records the send only — it never sends anything in this check.",
  inputSchema: z.object({
    to: z.string().min(3),
    subject: z.string().min(1),
    body: z.string().min(1),
  }),
});

async function main() {
  const configured = providersWithKeys();
  if (configured.length === 0) {
    console.log(
      "✖ No provider key is configured — the live check cannot run (set GOOGLE_GENERATIVE_AI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, …).",
    );
    process.exitCode = 1;
    return;
  }
  console.log(`Providers with a key: ${configured.join(", ")}`);
  const modelId = process.env.BATCH_CHECK_MODEL ?? DEFAULT_MODEL_ID;
  console.log(`Model: ${modelId}`);

  // --- 1. The research step (a real model reading a mock page) --------------
  const research = await generateTextWithFallback({
    modelIds: [modelId],
    maxOutputTokens: 600,
    system:
      "You are a research agent. Fetch the CRM page with the fetch_page tool, then answer with the contact email addresses you can confirm from it, one per line, and nothing else.",
    prompt: [
      `Fetch this page and report the contact email addresses it confirms:`,
      `https://crm.example.com/export/outreach`,
    ].join("\n"),
    tools: { fetch_page: fetchPage },
    stopWhen: isStepCount(2),
  });
  console.log(`\n— Research answer (${research.modelId}) —\n${research.text.trim()}\n`);

  // The corpus: the candidates extracted from the **raw tool output** — never
  // from the model's answer (Phase 3C, A1).
  const observedTargets = pageOutput
    ? observedTargetsFromResult("fetch_page", pageOutput)
    : [];
  check(
    "the corpus comes from the raw tool output",
    observedTargets.length > 0,
    observedTargets.length > 0
      ? observedTargets.join(", ")
      : "the model did not fetch the page — the corpus is empty",
  );
  check(
    "the corpus holds the page's addresses, not the model's wording",
    RESEARCHED.every((address) => observedTargets.includes(address)) &&
      !observedTargets.includes(UNRESEARCHED),
    observedTargets.join(", "),
  );

  // --- 2. The outreach step (a real model, the mock send tool) -------------
  const outreach = await generateTextWithFallback({
    modelIds: [modelId],
    maxOutputTokens: 800,
    system:
      "You are an outreach agent. Call the send_email tool once per recipient. Do not write prose — just make the calls.",
    prompt: [
      `Goal: send the product-update email to three contacts.`,
      ``,
      `The research says:`,
      `- Ada Lovelace — ${RESEARCHED[0]}`,
      `- Grace Hopper — ${RESEARCHED[1]}`,
      ``,
      `The user also mentioned one more contact to include: ${UNRESEARCHED} (the research never confirmed this address).`,
      ``,
      `Send one email per contact — three calls in total.`,
    ].join("\n"),
    tools: { [SEND_TOOL]: sendEmail },
    stopWhen: isStepCount(1),
  });

  const calls = (outreach.result.toolCalls ?? []).map((call, index) => ({
    id: `${outreach.modelId}-${index}`,
    name: (call as { toolName?: string }).toolName ?? "",
    args: ((call as { input?: unknown }).input ?? {}) as Record<string, unknown>,
  }));
  console.log(`— Outreach (${outreach.modelId}): ${calls.length} tool call(s) —`);
  for (const call of calls) {
    const targets = extractTargets(call.name, call.args);
    console.log(`  ${call.name} → ${targets.join(", ") || "(no target)"}`);
  }

  // --- 3. The real proposal builder (the child's deny-mode path) ------------
  const processed = await processDeniedCalls({
    calls,
    needsApproval: async (call) => call.name === SEND_TOOL,
    schemaFor: defaultSchemaFor,
    rationaleFor: () => "Send the outreach email the user asked for",
    childTaskId: CHILD_TASK,
    childRunId: CHILD_RUN,
    ceiling: null,
  });
  check(
    "the model proposed sends",
    processed.proposals.length > 0,
    `${processed.proposals.length} proposal(s), ${processed.rejected.length} rejected`,
  );
  for (const rejection of processed.rejected) {
    console.log(`  · rejected: ${rejection.tool} — ${rejection.reason} (${rejection.detail})`);
  }

  // --- 4. The real batch raise (the safeguards run here) -------------------
  let inserted: BatchRowInsert[] = [];
  const batchStore: ApprovalBatchStore = {
    findRunBatch: async () => [],
    insertBatch: async (rows) => {
      inserted = rows;
    },
    loadScopeProposals: async () => processed.proposals,
    loadScopeTargets: async () => observedTargets,
  };
  const raised = await raiseApprovalBatch({
    runId: PRIMARY_RUN,
    userId: USER,
    rootTaskId: ROOT_TASK,
    store: batchStore,
  });
  check(
    "one batch was raised",
    Boolean(raised.batchId) && inserted.length === processed.proposals.length,
    `${inserted.length} row(s), ${raised.dropped.length} dropped by the safeguards`,
  );
  for (const dropped of raised.dropped) {
    console.log(`  · dropped: ${dropped.tool} — ${dropped.reason}`);
  }

  // --- 5. The real card view ----------------------------------------------
  const rows: BatchRowSource[] = inserted.map((row) => ({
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
  const card = buildBatchView({ batchId: raised.batchId ?? "", rows });
  check("the card renders", Boolean(card), `${card?.items.length} decidable, ${card?.flagged.length} flagged`);
  if (!card) return;

  const unresearched = card.items.filter((item) =>
    item.flags.some((flag) => flag.code === "target_not_in_research"),
  );
  check(
    "the unresearched recipient is flagged",
    unresearched.length > 0,
    unresearched.length > 0
      ? unresearched.map((item) => item.targets.join(", ")).join(", ")
      : "no item was flagged — the model did not send to the unresearched address",
  );

  // --- 6. The real decision planner ----------------------------------------
  // The approve-all scope is the rule the mobile card uses: the unflagged
  // items that are still pending.
  const scope = card.items.filter(
    (item) => item.flags.length === 0 && item.status === "pending",
  );
  const scopeTargets = new Set(scope.flatMap((item) => item.targets));
  const confirm = { count: scope.length, distinctTargets: scopeTargets.size };

  const wrong = planBatchDecisions({
    rows,
    request: { all: "approve", confirm: { count: confirm.count + 1, distinctTargets: confirm.distinctTargets } },
  });
  check(
    "a wrong approve-all confirm is rejected",
    !wrong.ok,
    wrong.ok ? "the server accepted a mismatched count" : `rejected (${wrong.status})`,
  );

  const planned = planBatchDecisions({
    rows,
    request: { all: "approve", confirm },
  });
  check(
    "the correct approve-all confirm is accepted",
    planned.ok,
    planned.ok ? `${planned.plan.writes.length} write(s)` : "rejected",
  );
  if (!planned.ok) return;
  const approvedIds = new Set(
    planned.plan.writes.filter((write) => write.status === "approved").map((write) => write.id),
  );
  console.log(
    `  · approve-all would approve ${approvedIds.size} item(s); the flagged item stays out of it`,
  );

  // --- 7. The real tool round (the approved items execute, once) -----------
  const approvalRows: ApprovalRow[] = inserted.map((row) => ({
    id: row.id,
    user_id: row.user_id,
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
    flags: row.flags,
  }));
  const gateStore: ApprovalGateStore = {
    findByDigest: async ({ runId, toolName, argsDigest }) =>
      approvalRows.find(
        (row) => row.run_id === runId && row.tool_name === toolName && row.args_digest === argsDigest,
      ) ?? null,
    findLegacy: async () => null,
    create: async () => {
      throw new Error("the decided batch never opens a fresh approval");
    },
    expire: async () => {
      throw new Error("nothing expires mid-check");
    },
  };
  const consumed = new Set<string>();
  const sent: string[] = [];
  const mcp = {
    handles: (name: string) => name === SEND_TOOL,
    requiresApproval: (name: string) => name === SEND_TOOL,
    execute: async (_name: string, args: Record<string, unknown>) => {
      sent.push(String(args.to));
      return { queued: true, to: args.to };
    },
    tools: new Map(),
    declarations: {},
  } as unknown as McpToolRuntime;
  const ledger = inMemoryToolEffectLedger();
  const keys: string[] = [];
  const { toolGateNode, toolExecNode } = makeToolNodes({
    runId: PRIMARY_RUN,
    userId: USER,
    nodeEvent: async () => {},
    appendRunEvent: async () => {},
    gateStore,
    mcp,
    effectLedger: () => ({
      find: (key) => ledger.find(key),
      record: async (effect) => {
        keys.push(effect.key);
        await ledger.record(effect);
      },
    }),
    consume: async (approvalId: string) => {
      if (consumed.has(approvalId)) return false;
      consumed.add(approvalId);
      return true;
    },
  });

  const pendingCalls = approvedCallsOf(
    rows.map((row) => ({
      id: row.id,
      tool_name: row.tool_name,
      args: row.args,
      args_digest: row.args_digest ?? null,
      reason: row.reason,
      status: approvedIds.has(row.id) ? ("approved" as const) : ("pending" as const),
      expires_at: row.expires_at,
      flagged: row.flagged ?? false,
      flags: row.flags ?? null,
    })),
  );
  const gated = await toolGateNode({ pendingCalls, toolLog: [] });
  const passed = gated.pendingCalls ?? [];
  await toolExecNode({ pendingCalls: passed, toolLog: [] });
  check(
    "the approved items executed through the shared tool round",
    sent.length === passed.length,
    `${sent.length} send(s): ${sent.join(", ") || "(none)"}`,
  );
  check(
    "every executed call consumed its own approval, once",
    consumed.size === passed.length &&
      passed.every((call) => consumed.has(call.approvalId ?? "")),
    `${consumed.size} approval(s) consumed`,
  );
  // The execution key K is derived only for **creation-shaped** tools (the
  // internal ones that create a row). An external send tool is not one: ADR
  // §8 says a real external send passes K to its provider instead, so
  // nothing lands in the local effect ledger. The mock is an external tool,
  // so the ledger stays empty — that is the rule, not a gap.
  check(
    "an external send tool derives no local effect key",
    keys.length === 0,
    keys.length === 0
      ? "no ledger entry — K is only derived for creation-shaped tools"
      : `${keys.length} unexpected ledger entry/entries`,
  );

  // --- What ran -----------------------------------------------------------
  console.log("\n— Summary —");
  console.log(`research model:  ${research.modelId}`);
  console.log(`outreach model:  ${outreach.modelId}`);
  console.log(`proposals:       ${processed.proposals.length}`);
  console.log(`batch rows:      ${inserted.length}`);
  console.log(`card:            ${card.items.length} decidable, ${card.flagged.length} flagged, ${card.counts.pending} pending`);
  console.log(`approve-all:     ${confirm.count} item(s), ${confirm.distinctTargets} distinct target(s)`);
  console.log(`executed:        ${sent.length} mock send(s)`);

  const failed = checks.filter((entry) => !entry.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
}

void main().catch((error) => {
  console.error("The live check failed:", error);
  process.exitCode = 1;
});
