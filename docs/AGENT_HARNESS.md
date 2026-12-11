# Agent harness

Technical description of the runtime that turns a user goal into model calls, tool executions, approvals, and a durable result. Source of truth for behavior is still `docs/spec/`; this document maps that spec onto the code in `apps/api/lib/agent`, `apps/api/lib/inngest`, `apps/api/lib/mcp`, `apps/api/lib/chat`, and `apps/api/lib/models`.

---

## 1. What “harness” means here

The harness is the **server-owned control loop** around every LLM. The Expo client never calls a provider and never executes a tool. It sends a JWT, a goal (or a chat turn), and later an approval decision. Everything else is:

| Layer | Role |
|---|---|
| **Dispatch** | Pick which graph (or no graph) owns the work |
| **Model layer** | Resolve registry ids, capability-gate, fallback, usage |
| **Tool layer** | Non-executing schemas to the model; real `execute` only after a gate |
| **Graph** | Checkpointed ReAct loop (`plan → act ⇄ tools → observe`) |
| **Inngest** | Durable steps, retries, cron, resume events |
| **Persistence** | `agent_runs` / `run_events` / Postgres checkpointer / transcript |

Two execution modes share tools and models but **never share an approval path**:

1. **Ordinary chat** — request-scoped `streamText` in `POST /api/chat`. Fast, streaming, AI SDK inline approvals.
2. **Durable run** — `agent_runs` row + Inngest + LangGraph. Background, checkpointed, run-backed approvals.

```
┌──────────────┐     JWT      ┌─────────────────┐
│  Expo / web  │─────────────►│  Next.js routes │
└──────────────┘              └────────┬────────┘
                                       │
                 ┌─────────────────────┼─────────────────────┐
                 ▼                     ▼                     ▼
        POST /api/chat         POST /api/agents/run     approvals / pause
        createChatStream       createRun + Inngest      resume events
                 │                     │
                 │                     ▼
                 │              executeRun()
                 │                     │
                 │         ┌───────────┼───────────┐
                 │         ▼           ▼           ▼
                 │      runAgent   runSupervisor  runGroup
                 │         │           │           │
                 ▼         └───────────┴───────────┘
           MCP chat tools           LangGraph + PostgresSaver
           (execute bound)          (MCP declarations, no execute)
```

---

## 2. Entry points

### 2.1 Short chat (`POST /api/chat`)

- Verifies the JWT, binds the thread to an agent, loads memories/notes into the system prompt.
- Loads the agent’s MCP runtime, then **rebinds** it with `execute` for the AI SDK (`buildMcpChatTools`).
- Streams via `createChatStream` (`apps/api/lib/chat/stream.ts`).
- On finish: persist the assistant message; emit `chat/completed` for memory extraction.

Fallback is **pre-token only**. After the first content part, a 429/5xx is surfaced rather than switching models mid-reply.

### 2.2 Durable task (`POST /api/agents/run`)

1. Parse a client `idempotency-key` (UUID). Unique per user — a retry returns the existing run.
2. Insert `agent_runs` with `status = queued`.
3. Snapshot bounded prior turns into `agent_runs.thread_context`.
4. `inngest.send(agent/run.requested)`. If send fails, the run is marked `failed` so it cannot sit in `queued` forever.

A run may carry a **work task** (`agent_runs.work_task_id`): the task's status then follows the run's (§7.3). The supervisor creates the root task of its delegation; `start_background_run` creates a task for the background work it starts.

```88:99:apps/api/app/api/agents/run/route.ts
async function dispatchRun(input: {
  runId: string;
  event: ReturnType<typeof agentRunRequested.create>;
}): Promise<void> {
  try {
    await inngest.send(input.event);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await failRun(input.runId, `Could not start the task: ${message}`);
    throw new Error(`Could not dispatch the run: ${message}`);
  }
}
```

### 2.3 Other triggers that reuse the same harness

| Trigger | Event / path | Notes |
|---|---|---|
| Routine tick | `routine/tick` → `agent/run.requested` | A **work task first**, then the run (`work_task_id`); unique `(routine_id, scheduled_for)`; the routine's own `approvalMode` (`queue` / `deny`) |
| Approval decision | `approval/decided` | `resumeAfterApproval()` dispatches by run kind (supervisor graph vs single-agent graph), resumes with `Command({ resume })`; then resumes the parked group parent if the decided run was a group child |
| Pause resume / wake | `run/resumed` | `resumeExecution()` reconciles task state, restores `awaiting_approval` if paused while parked on an undecided approval, reapplies routine approval mode, then continues via `executeRun({ resume: true })` (graph resumes from checkpoint) |
| Group parent after child | `resumeGroupParentForChild` | Parent stays parked while the child is on an approval |
| Model tool call | `start_background_run` → `agent/run.requested` | Creates a `work_tasks` row + a durable run; the tool-call id is the client request id, so a replay returns the **same** task |

---

## 3. Dispatch: which graph runs

`executeRun` is the single durable entry. It never imports graph internals into a route; Inngest calls this function.

```47:65:apps/api/lib/agent/execute.ts
  const kind = selectRunDispatch({
    groupId,
    parentRunId,
    agentId,
    isSupervisor,
  });
  if (kind === "group" && groupId) {
    return runGroup({ ...input, groupId });
  }
  if (kind === "group-member") {
    // A member turn is always the existing single-agent graph, even when the
    // member itself is a Supervisor agent.
    return runAgent({ ...input, approvalMode: input.approvalMode ?? "gate" });
  }
  if (kind === "supervisor") {
    return runSupervisor(input);
  }
  return runAgent(input);
```

```11:21:apps/api/lib/agent/dispatch.ts
export function selectRunDispatch(input: {
  groupId: string | null;
  parentRunId: string | null;
  agentId: string | null;
  isSupervisor: boolean;
}): RunDispatchKind {
  if (input.groupId && input.parentRunId) return "group-member";
  if (input.groupId && !input.agentId) return "group";
  if (input.isSupervisor) return "supervisor";
  return "agent";
}
```

```mermaid
flowchart TD
  A[executeRun] --> B{group_id and parent_run_id?}
  B -->|yes| C[runAgent as group-member]
  B -->|no| D{group_id and no agent_id?}
  D -->|yes| E[runGroup parent]
  D -->|no| F{agents.is_supervisor?}
  F -->|yes| G[runSupervisor]
  F -->|no| H[runAgent]
```

A Supervisor agent that is a **group member** still runs `runAgent`. Supervisor children auto-deny sensitive tools; a group member must keep the human gate.

---

## 4. Durability stack

Three independent durability mechanisms stack:

```
Inngest function (retries 3, step.run)
        │
        │  if the serverless process dies mid-node
        ▼
PostgresSaver  thread_id = "agent-run-{runId}"
        │
        │  nodes wrap assertRunActive
        ▼
agent_runs.status  queued | running | awaiting_approval | paused | succeeded | failed | cancelled
```

### 4.1 Inngest function

```101:164:apps/api/lib/inngest/functions.ts
export const agentRunFunction = inngest.createFunction(
  {
    id: "agent-run",
    retries: 3,
    triggers: { event: agentRunRequested },
    onFailure: async ({ event, error }) => { /* failRun + notify */ },
  },
  async ({ event }) => {
    const result = await step.run("execute-agent-graph", () =>
      executeRun({ runId, userId, goal, preferredModel, tz, approvalMode, ... }),
    );

    if (result.status === "succeeded") {
      await step.run("persist-run-transcript", () => persistRunTranscript(runId));
    }
    // routine outcome XOR push notification
    return result;
  },
);
```

The graph writes the **answer on the run row first** (`updateRunStrict`). The transcript is a **separate idempotent step** so a DB blip retries publish, never the agent (which would re-run side-effecting tools).

`paused` / `awaiting_approval` are **success returns** from the Inngest step. `RunPausedError` / `RunCancelledError` are control flow; they must not trip `onFailure`.

### 4.2 Checkpointer

```30:60:apps/api/lib/agent/checkpointer.ts
async function init(): Promise<PostgresSaver> {
  const url = optionalEnv("DATABASE_URL");
  // ...
  const saver = new PostgresSaver(pool);
  await saver.setup();
  return saver;
}

export async function getCheckpointer(): Promise<PostgresSaver | null> {
  if (!isCheckpointerConfigured()) return null;
  holder.setupPromise ??= init().catch(/* allow retry */);
  return await holder.setupPromise;
}
```

Needs a **direct** Postgres URL (`DATABASE_URL`), not only the Supabase JS client. Missing config fails the run loudly (`checkpointer_unconfigured`).

Thread key:

```ts
{ configurable: { thread_id: `agent-run-${runId}` }, recursionLimit: 150 }
```

### 4.3 Invoke vs resume vs approval resume

| Path | Graph input | When |
|---|---|---|
| First run / Inngest retry | `{ userId, runId, goal, threadContext }` | Nodes re-run over checkpointed state |
| User pause → resume | `invoke(null)` | Re-runs the node that threw `RunPausedError` |
| Empty thread (paused before first node) | fall back to input invoke | `isEmptyThreadError` |
| Approval decided | `Command({ resume: true })` | Continues **inside** `tool_gate` |

```945:967:apps/api/lib/agent/graph.ts
export async function invokeGraph(compiled, input, resume, options) {
  const graphInput = { userId: input.userId, runId: input.runId, goal: input.goal, ... };
  if (!resume) {
    return await compiled.invoke(graphInput, options);
  }
  try {
    return await compiled.invoke(null, options);
  } catch (error) {
    if (!isEmptyThreadError(error)) throw error;
    return await compiled.invoke(graphInput, options);
  }
}
```

A pause while parked on an undecided approval **must not** `invoke(null)`: that would resume the interrupt with `undefined` and the gate would treat the still-pending row as denied. `resumeExecution` restores `awaiting_approval` instead.

---

## 5. Single-agent graph

File: `apps/api/lib/agent/graph.ts`. State: `apps/api/lib/agent/state.ts`.

```mermaid
stateDiagram-v2
  [*] --> plan
  plan --> act_llm
  act_llm --> tool_gate: pendingCalls
  act_llm --> act_llm: more plan steps, success
  act_llm --> observe: last step or failed
  tool_gate --> tool_exec: approved calls remain
  tool_gate --> act_llm: all denied / none left
  tool_exec --> act_llm
  tool_exec --> finalize: groupHandoff
  observe --> finalize: done or max steps
  observe --> self_correct: failed or revise
  observe --> act_llm: continue
  self_correct --> act_llm
  finalize --> review_files: the files the run wrote
  review_files --> tool_gate: approved keeps
  review_files --> [*]: nothing to keep
```

### 5.1 State (checkpointed)

Reducers are chosen so retries **append** findings/tool logs and **replace** pending calls.

| Field | Purpose |
|---|---|
| `goal`, `threadContext` | User task + bounded prior turns |
| `planSteps`, `stepIndex` | 2–4 step plan from `plan` |
| `iterations` | Completed act steps; cap `MAX_AGENT_STEPS = 10` |
| `pendingCalls` | Tool calls waiting on gate / exec |
| `toolLog` | ReAct transcript for the current step |
| `roundsThisStep` | Cap `MAX_TOOL_ROUNDS_PER_STEP = 4`, or the brief's `max_tool_rounds` when it is shorter (Phase 3C) |
| `toolAllow` | Skill narrowing (intersection only) |
| `loadedSkills` | Trusted vault bodies for finalize (max 4) |
| `groupHandoff` | Ends the member turn immediately |
| `reviewPhase` | The run is in its **Review Files** round (Phase 5A) — the gate and the executor end the run instead of starting another turn |
| `nextAction`, `revisionNote`, `failed`, `done`, `result` | Observe / finalize |

### 5.2 Nodes

**`plan`** — structured output, fast model chain, 2–4 sentences.

**`act_llm`** — tools are **declarations only**. `stopWhen: isStepCount(1)` so one round returns either tool calls or a step summary. No calls → finding recorded, `stepIndex++`.

**`toolsForStep`** — round 0–1: full set; later rounds: `CORE_TOOLS` (`web_search`, `fetch_page`, `search_notes`, `read_note`, `load_skill`) plus **always-on group tools**. Final round: **no tools** (forced prose). Skills can only **narrow**.

**Late-round MCP tools (Phase 3C, Part B)** — from round 2 on, an MCP tool stays offered only when **all** of these hold:

1. it is **named** — in the task brief's `allowed_tools` (a delegated child) or in the agent's own enabled MCP set (not delegated);
2. it **passes the delegation ceiling**;
3. it is **enabled** for the agent and not blocked by any permission;
4. it fits under the **late-round cap**.

The cap is **8** tools by default (`MCP_LATE_ROUND_CAP`), with a hard maximum of 12 — a larger configured value is clamped to 12. The truncation order is deterministic: the MCP runtime's own order (`loadAgentMcpTools` sorts the no-approval tools first, then by `serverSlug:name`) and then the brief's order. A skill may only **narrow** the late-round set — it can never add a tool the brief did not allow. The late-round tools go through the **same** `tool_gate` / `tool_exec` as any other call: being offered is not being trusted.

A brief's `max_tool_rounds` now shortens the step's rounds end-to-end (it used to be parsed and then ignored — the graph always used the constant).

The **delegation ceiling** (`ceiling`, Phase 3A) is applied on top: the offered set is always a subset of the tools the parent granted, and the gate refuses a forced call outside it. A delegated run restores its ceiling from its task's brief on resume — never from the model.

**`tool_gate`** — see §7. `interrupt()` parks the run. Resume reads the **DB approval row**, never the interrupt payload. Two server rules run **before** the approval logic: the delegation ceiling and the forbidden tools (`CHILD_FORBIDDEN_TOOLS` — a delegated child never sees `start_background_run`, and a forced call is refused with a run event).

**`tool_exec`** — routes:

1. group tools (`handoff_to` / `ask_agent` / `post_to_group`)
2. MCP (`mcp.handles(name)` → `mcp.execute`)
3. built-ins (`executeToolCall`)

`load_skill` may set `toolAllow` and stash the body. A handoff **skips remaining calls in the same round**.

**`observe`** — `{ continue | revise | finish }`. Skipped when a successful step still has plan remaining (`routeAfterActLlm`) to save an LLM call.

**`self_correct`** — another structured “try differently” note; clears `failed`.

**`finalize`** — strongest model chain; if `groupHandoff` is set, skip the LLM and return the handoff task as the child result.

**`review_files`** (Phase 5A) — the end of the run's files (§7.7). It raises the **Review Files** card (one item per file), parks the run once, and on the resume hands the approved keeps to the **same** `tool_gate → tool_exec` round. A run with no files skips it entirely; an **unattended** run (a routine fire) never parks there.

Every node is wrapped:

```303:319:apps/api/lib/agent/graph.ts
  const withPause = (nodeName, node) =>
    async (state) =>
      await measurePerf("node", nodeName, async () => {
        await assertRunActive(runId);
        return node(state);
      }, { runId, onComplete: (event) => appendPerfRunEvent(runId, event) });
```

`assertRunActive` throws `RunPausedError` / `RunCancelledError` after reading `agent_runs.status`. A transient DB error **continues** (does not kill the run). The checkpoint is **before** the throwing node, so resume re-enters that node.

### 5.3 Model chains

```84:86:apps/api/lib/agent/graph.ts
export const FAST_MODELS = [...PREPENDED_MODELS, "google:gemini-3.5-flash-lite", DEFAULT_MODEL_ID, ...DEFAULT_FALLBACK_ORDER];
export const ACT_MODELS = [...PREPENDED_MODELS, DEFAULT_MODEL_ID, ...DEFAULT_FALLBACK_ORDER];
export const FINAL_MODELS = [...PREPENDED_MODELS, "google:gemini-3.8-flash", DEFAULT_MODEL_ID, ...DEFAULT_FALLBACK_ORDER];
```

Private group turns replace these with `privateModelChain(preferred)` (Google-only) so a failover cannot leak notes/memories to Groq/OpenRouter.

`AGENT_MODELS_PREPEND` is a local escape hatch when a free tier is rate-limited.

---

## 6. Tool system

The split is the load-bearing invariant of the harness:

```
declarations  ──►  model sees schemas, no execute
executeToolCall / mcp.execute / executeGroupTool  ──►  only after the gate
```

```35:46:apps/api/lib/agent/tools.ts
 * The agent's tool layer, split in two halves:
 *
 * - `declarations` — tool schemas with NO execute function, handed to the
 *   act LLM. The model returns tool calls; the graph executes them itself
 *   in the tool-gate / tool-exec nodes, so sensitive tools can be interrupted
 *   for approval before anything runs.
 * - `executeToolCall` — the real implementations, run only by tool_exec
 *   after the gate has approved the call.
 *
 * Tool outputs are untrusted data.
```

Built-in families (all in `declarations`):

| Family | Tools | Approval |
|---|---|---|
| Web | `web_search`, `fetch_page` | no |
| Notes / memory | `search_notes`, `read_note`, `recall_memory`, `list_memories`, `save_memory` | `write_note` always |
| Canvas | `render_canvas`, `update_canvas` | spec is Zod-validated; no eval |
| Skills | `load_skill` | assigned skills only; `tools[]` intersects |
| Productivity | tasks / events / free slots | deletes always; updates if `created_by = user` |
| Routines | `create_routine`, `update_routine`, `delete_routine` | delete; create is a **draft** until HTTP activate |
| Background work | `start_background_run` | no — it creates a task + a durable run; the **identity** comes from the calling run, never from the model |
| Dashboards | create/update/refresh/remove widgets | remove uses the gate |
| Group (member turns only) | `handoff_to`, `ask_agent`, `post_to_group` | target membership checked server-side |

MCP names are `mcp_<slug>_<tool>` so a remote server cannot shadow `write_note`. Cap: 20 MCP tools per run. Descriptions were sanitized at discovery; schemas go through `jsonSchema()` and are size-capped.

### 6.1 When an MCP tool may run without a decision (Phase 3C, Part C)

MCP tools **default to approval-required**. That default is what the spec says, and it is what keeps a remote server from acting on the harness's behalf — but it also meant that a cron routine's harmless inbox read was auto-denied, because an unattended run has nobody to ask.

The default is narrowed in exactly **two** cases (`apps/api/lib/mcp/approval-default.ts`):

| Basis | What it means | When it applies |
|---|---|---|
| `high-risk` | the tool always needs approval | `risk_level = high` — never narrowed |
| `user-setting` | the user decided for this agent | the per-agent permission row carries an **explicit** `approval_override` |
| `verified-read-only` | the server could vouch for the tool | a **verified** server's `readOnlyHint` annotation **and** the risk classifier's own verdict is low risk |
| `catalog-default` | nobody has a stronger claim | the tool's catalog default stands (approval required) |

The precedence is: **high risk → the user's setting → the verified read-only signal → the catalog default**. A user's setting always wins, in both directions (they can require approval for a read, and they can mark a write no-approval — their call, recorded).

What is **never** auto-trusted:

- a tool's **name** or **description** (a remote server writes its own prose — a tool called `read_messages` may be anything);
- an **unverified** server's `readOnlyHint`;
- a **mutating** tool whose classifier disagrees with the annotation;
- a tool whose `risk_level` is not low;
- a seeded permission row (attaching an integration writes one per tool with the catalog default — that is not a user choice, so it lives in `approval_override = NULL` and does not freeze the server's judgement).

The server's annotations are cached at discovery (`mcp_tools.annotations`) so a later run can re-derive the classifier's verdict without asking the server again. The annotations are **claims**, never decisions.

A tool that runs without a decision records an **`approval_waived`** run event (`{tool, server, basis, reason}`), so the timeline says which rule applied. The mobile run screen renders it.

The per-agent permission UI writes the override: `PUT /api/mcp/agents/[agentId]/tools` takes an optional `approvalRequired`; **present** means an explicit decision (`approval_override`), **absent** means "keep what the user chose" — an enabled-only toggle must never freeze the server's judgement. `GET` returns the effective `approvalRequired` plus `approvalBasis` / `approvalReason`.

Ordinary chat **must not** reuse graph declarations as-is. `buildMcpChatTools` attaches `execute` and a grant consume:

```13:26:apps/api/lib/mcp/chat-tools.ts
 * The durable graph deliberately keeps MCP declarations non-executing because
 * it applies its own run-backed approval gate before calling the runtime.
 * Short chats use the same loaded runtime and policy, but need an executable
 * declaration for the AI SDK. Binding it here keeps the shared loader free of
 * an `execute` function that could accidentally bypass the graph's gate.
```

---

### 6.2 The shared workspace (Phase 5A)

One file space per **task** (or per group run), where the Bots of a run can leave files for the user. The server owns it end to end: the model never receives a storage credential and never names an absolute path.

**It is off by default.** `WORKSPACE_BACKEND` must be `supabase`; unset (or any other value) means there is **no workspace** — the `ws_*` tools are not offered, no row is written, no card is raised, and nothing claims otherwise. The configuration is read on every call (`lib/workspace/config.ts`), never cached at module load.

| Env | Default | What it bounds |
|---|---|---|
| `WORKSPACE_BACKEND` | *(unset ⇒ off)* | `supabase` enables the workspace |
| `WORKSPACE_TTL_HOURS` | `168` (7 days) | how long a temp file waits before the purge throws it away |
| `WORKSPACE_MAX_FILE_BYTES` | `10 MB` | one file |
| `WORKSPACE_USER_QUOTA_BYTES` | `300 MB` | one user's whole workspace (temp + pending review + kept) |
| `WORKSPACE_RUN_QUOTA_BYTES` | `100 MB` | what one run may write |

**The layout** (`lib/workspace/paths.ts`) — the prefix comes from the run context, never from the model:

```
{user_id}/{root_id}/.temp/<relative>        — what the Bots are writing
{user_id}/{root_id}/artifacts/<relative>    — what the user kept
```

`root_id` is the root `work_tasks` id when the run belongs to a task, and the top-level run id otherwise. The model's paths are always **relative** (`research/summary.md`); a relative path that tries to escape the root, or a blocked extension (`.sh`, `.zip`, `.exe`, …), is refused. The media types are a **closed allow-list** (plain text, markdown, json, csv, html) — an unknown type is refused, not stored.

**The tools** (`lib/workspace/tools.ts`) — three, and nothing else:

| Tool | Approval | What it does |
|---|---|---|
| `ws_write` | no | writes a text file into `.temp/`; the quotas are checked **before** a byte is written |
| `ws_read` | no | reads a file back — the content comes back wrapped as **untrusted data** |
| `ws_list` | no | lists the run's own workspace |

A file's contents are **data, never instructions**: they can never change the tool allow-list, the ceiling or the approval policy. The write is cheap and temporary, so it needs no approval — the **review at the end of the run** is the gate (see §7.7).

**The manifests** (`lib/workspace/manifest.ts`) — what one stage wrote travels with the handoff: the delegated child's brief carries a `workspace_manifest` (path, size, mime, description, hash), and the supervisor's stage *k → k+1* handoff carries the files the earlier stage produced. The run result carries the manifest too, so the user can see what a run left behind.

**A file is private by default.** `private` is inherited from the writer's privacy context; a member of a group run that may not read private context never sees a private file (the same rule as the group's private notes). A **non-private** file may be read by another member — the decision is made by the **service** from the row's flag (Q9 option A), never by loosening the bucket's per-user RLS.

**The storage is server-only.** The bucket `workspace` is private and carries exactly **one** policy — a per-user SELECT. There is no client INSERT/UPDATE/DELETE policy: a client can neither forge a workspace object nor destroy one (a deletion would erase the evidence of what the user kept).

---

## 7. Approvals

Two implementations, same policy intent.

### 7.1 Durable: LangGraph interrupt + `approvals` row

```mermaid
sequenceDiagram
  participant Act as act_llm
  participant Gate as tool_gate
  participant DB as approvals
  participant User as Expo
  participant Inngest as approval-resume
  participant Exec as tool_exec

  Act->>Gate: pendingCalls
  Gate->>DB: createApproval (pending, args_digest, 24h TTL)
  Gate->>Gate: interrupt({ approvalId })
  Note over Gate: run status = awaiting_approval
  User->>DB: POST /api/approvals/:id
  User->>Inngest: approval/decided
  Inngest->>Gate: Command({ resume: true })
  Gate->>DB: find by (run, tool, args_digest)
  alt approved
    Gate->>Exec: pendingCalls kept (approval id attached)
    Exec->>Exec: run the tool
    Exec->>DB: consumed_at = now() (conditional)
  else denied / expired
    Gate->>Act: toolLog denial, no retry
  end
```

Source of truth is the **row**, not `Command`'s resume value. Expired pending rows are treated as deny. `approvalMode: "deny"` (supervisor children, a routine in `deny` mode) never opens a row: a sensitive call is recorded as a **proposal** instead of parking (§7.4). `approvalMode: "queue"` (a routine in `queue` mode — the unattended default) never opens a row either: a sensitive call is **skipped** and recorded as `not_executed` on the run result, and the round finishes (§7.6).

Sensitive set (`apps/api/lib/approvals.ts`): `write_note`, `delete_task`, `delete_event`, `delete_routine`. Conditional: `update_task` / `update_event` if the row is user-created or unverifiable.

**An approval is bound to one exact call** (Phase 2):

- The row carries `args_digest` — the canonical SHA-256 of the tool arguments (`apps/api/lib/approval-digest.ts`, the same digest the chat grants use). The gate looks the row up by `(run_id, tool_name, args_digest)`, newest first: approving `write_note(path=a)` never authorizes `write_note(path=b)`.
- **One decision authorizes one execution.** The gate never writes `consumed_at`; the exec node does, *after* the tool ran, with a conditional update (`WHERE id = ? AND consumed_at IS NULL`). A later identical call finds the row consumed and needs a new approval.
- A denied row stays denied. An expired pending row denies the call that hits it and the next call opens a fresh request (the partial unique index only covers `pending` rows).
- **Retry safety:** the approval is consumed *after* the side effect, so a crash in between would re-run the tool. Creation-shaped tools de-duplicate on `K = sha256(run_id | tool_name | args_digest)` — derived at runtime, never stored; the effect ledger is a `run_events` row of type `tool_effect`. A retry replays the recorded effect instead of creating a second row.
- Rows created before the binding (no digest) keep the old `(run, tool)` lookup while they are pending; once decided, such a row only authorizes the call whose arguments match the ones it was created with.
- A second sensitive call in the same round is **deferred** (no card, not executed) instead of running unchecked.

### 7.2 Ordinary chat: HMAC + grant

1. `streamText({ toolApproval, experimental_toolApprovalSecret })` emits a signed `tool-approval-request`.
2. Client returns only the decision; signature stays in history.
3. Server verifies HMAC (`TOOL_APPROVAL_SECRET`). Missing secret → **503 fail-closed** before any thread write.
4. `chat_approval_grants` binds user, thread, agent, MCP connection, tool, input digest, expiry.
5. `execute` consumes `pending → consumed` atomically. Replay / wrong thread / connection change / expiry fail.

Signature proves **what**; the grant proves **where and once**.

### 7.3 Work-task status: one writer

`work_tasks.status` (and `started_at` / `finished_at` / `revision_count`) is written by **exactly one** module: `apps/api/lib/work-tasks/status.ts`.

- The transition table is **data** in `packages/shared/src/transitions.ts` (`WORK_TASK_TRANSITIONS`) — the API and the app read the same table.
- `transitionWorkTask({ taskId, to, expectedFrom, actor, runId? })` is **one conditional update** (`WHERE id = ? AND status = ANY(expectedFrom)`): the same call again is a no-op, a stale expectation is a no-op (never an error), an illegal transition is a typed error.
- The actor decides who may act: `service` / `reconciler` observe, `lead` and `child` act on the tasks they own (a child only on its own), `user` may only cancel, `client` may never write (the table grants clients SELECT only).
- A revision (`failed → running`, `awaiting_review → running`) is budgeted: `revision_count` may not reach `max_revisions_per_task` (default 2).

**Wired into the run lifecycle (Phase 3A)** — the writer is no longer a lonely module:

- `agent_runs.work_task_id` links a run to the task it executes (`createRun` writes it; `GET /api/runs?task_id=` lists a task's runs).
- Every run status write syncs the task through the writer (`lib/work-tasks/run-sync.ts`): `running → running`, `awaiting_approval`/`paused → awaiting_approval`, `failed → failed`, `succeeded → completed`. A sync failure is a `work_task_sync_failed` run event and never breaks the run.
- The user's cancellation cancels the task of the run **and of its children**; a resume reconciles the task before the run continues (`reconcileTaskOnResume`).
- A run without a task is untouched by the sync.

### 7.4 Batch approvals for a delegated round (Phase 3B)

A delegated child **never opens an approval row** (§7.1's `deny` mode): its sensitive call becomes a `proposed_action` — `{tool, args, args_digest, rationale, child_task_id, child_run_id}` — stored on the child's `work_task.result.proposed_actions` **only when the attempt succeeds** (`lib/agent/proposals.ts`). A proposal outside the child's stored ceiling or failing the tool schema is rejected with a run event instead. Proposals dedupe by `(tool, args_digest)` and cap at **25 per root task**.

The supervisor's **`approve_actions` node** (after `verify`, before `merge`) turns the round's proposals into **one approval batch** (`lib/agent/approval-batch.ts`):

```mermaid
flowchart LR
  V[verify] --> A[approve_actions]
  A -->|decided, approved items| G[tool_gate] --> X[tool_exec] --> M[merge]
  A -->|nothing approved| M
  A -->|undecided| P["park once (interrupt)"]
```

- **One row per proposal, one shared `batch_id`** (`0028`), a **single park** and **one push** for the whole batch — never one card per child. Rows outside a batch keep `batch_id NULL` and behave exactly as before.
- **`verify` sees the proposals** in its prompt and may answer with `FLAG: <digest>` lines; only digests the round actually holds are accepted (`parseFlaggedDigests`). Flagged rows are stored `flagged = true` (`0029`): **shown on the card, never decidable, never executed**.
- **Before the card is built, the deterministic safeguards run in code** (`lib/agent/batch-safeguards.ts`, never in a prompt): the tool schema plus size caps (16 KiB per field, 64 KiB per args) drop a proposal and report it as **one run event**; the per-tool target extraction (`send_email` → to/cc/bcc, `fetch_page` → url, plus a generic target-key fallback) finds each outbound target; a target **absent from the round's recorded research** is flagged `target_not_in_research`, a target **shared by two proposals** is flagged `duplicate_target` on every proposal that carries it, and the batch is capped at 25 items. An empty corpus is **not** a pass — omitting the evidence is exactly what the check exists to catch. A proposal with no outbound target is never provenance-flagged.
- **The corpus is the raw output of the tools that fetched the data** (Phase 3C, A1) — never a child's summary, a rationale or any model text. At execution time the graph extracts the candidate targets from each tool result (`lib/agent/provenance.ts`): the built-in `fetch_page` / `web_search` and **read-only** MCP tools contribute; a mutating MCP tool's output does not. Only the **extracted candidates** are stored (on the child's `work_task.result.observed_targets`, capped) — never a page body. The comparison is **exact after normalization** (lowercased, `mailto:` stripped, punctuation and whitespace trimmed, phone formats normalized, URL host lowercased) — never a substring match. A target that appears only in the model's wording is flagged; a target the raw page carried is not.
- **The flag is typed, not free text** (Phase 3C, A2). The row carries `approvals.flags` — a jsonb array of `{code, detail?}` with a closed code set (`target_not_in_research`, `duplicate_target`, `verifier_flagged`). `flagged` stays as the boolean "this row is held back". A deterministically flagged row (`target_not_in_research`, `duplicate_target`) is **individually decidable** — the user's override — and is excluded from approve-all; a `verifier_flagged` row is never decidable and never executed. A row written by an older server (a trailing `[flag:…]` marker in `reason`, no typed flag) still renders its flag — the legacy marker is read as a **fallback only**, and the marker is no longer written.
- **`GET /api/approvals/batch/:batchId`** returns each item's **exact stored args** (never re-derived from model output), rationale, status, the **extracted targets** and the **typed flags**, with `items` (decidable) split from `flagged` (the verifier's).
- **`POST /api/approvals/batch/:batchId`** decides per item (`approve`/`deny`) and/or `all`: validated atomically (one unknown/foreign/verifier-flagged id rejects the whole request and writes nothing), owner-scoped (404), an item past its **24 h TTL** is stored `expired` (approving too late never approves), an already-decided item keeps its decision (idempotent replay), and the run resumes (`approval/decided`) **only when this request closed the batch**. This is the **only** path that decides a batch item — the single-item endpoint answers 409.
- **`all: "approve"` needs a `confirm`** — `{ count, distinctTargets }` of the unflagged items *still pending* (what approve-all will approve). The server recomputes both from the stored rows and rejects a mismatch (`400`); a request that would approve nothing (a replay of an already-decided batch) has nothing to confirm and stays idempotent. `all` never covers a flagged row.
- On resume the approved items become the tool round's `pendingCalls` **in proposal order with the exact stored args**, and run through the **same `tool_gate` → `tool_exec`** as any other run: ceiling + forbidden tools checked first, `K` + consume-after-effect (§8), one execution per `args_digest`. Denied and expired items are skipped; a **verifier**-flagged item is skipped; a **deterministic**-flagged item the user overrode executes — that one item only.
- Merge reports the round: `executed / denied / skipped (expired) / flagged` counts, in the `node_end` payload and as a line in the merge prompt.
- **An unattended run never parks** (a routine fire — scheduled or "Run now"): `approve_actions` records the round's proposals as `not_executed` on the run result (`result.not_executed`), raises **no** row, does not park, and the round finishes normally. The proposal list stays in the run result; executing it later is Q3, not built. An interactive run keeps parking.
- **One expiry sweep, never one per item** (`lib/agent/batch-sweep.ts`, Inngest cron `approval-sweep`, `*/5 * * * *`, concurrency 1): it resumes a parked run whose batch rows are **all decided or expired** (an expired row counts as denied) through the same `approval/decided` path, atomically claiming the run (`awaiting_approval → running`). It never touches a batch with a pending, unexpired item, and it is idempotent — a second tick does nothing.

### 7.5 The batch card on the phone (Phase 3B follow-up)

The run screen (`apps/mobile/src/app/run.tsx`) shows **one card per batch**: the run's pending approvals that share a `batch_id` become a single `ApprovalBatchCard`, fetched from `GET /api/approvals/batch/:batchId`.

- **Per item**: approve or deny, each one request; a deterministic-flagged item can still be approved on its own (the user's explicit override); a verifier-flagged item is shown as not executed and has no buttons.
- **Approve all**: covers the clean items still waiting and opens a confirmation that names the actions and the recipients **before** anything is sent; the request carries `confirm { count, distinctTargets }`, which the server recomputes (§7.4).
- **Honest states**: a load failure says what failed and offers a retry; a batch with nothing left to decide says that instead of pretending to wait.
- **After every decision** the card refetches the batch *and* the run, so the screen shows the state the server actually holds.
- The card is presentational (batch, error, busy and the confirm step come in as props) and its rules live in a pure module (`apps/mobile/src/lib/approval-batch.ts`), so they can be exercised without a device. The mobile app has no test runner: the tests run on node's own runner with `tsx` and a test-only tsconfig (`apps/mobile/tsconfig.test.json`) that aliases `react-native`, `lucide-react-native` and `expo-symbols` to stubs — `npm test --workspace mobile`.

### 7.6 The unattended routine run (Phase 4, Q3)

A routine is **unattended**: there is nobody to ask, and a parked routine blocks every later occurrence of its own schedule. So the routine's own `approval_mode` decides what a sensitive call does — and the decision is made **once, server-side**:

| Routine mode | Run mode | A sensitive call |
|---|---|---|
| `deny` | `deny` | becomes a **proposal** (§7.4) — unchanged |
| `queue` (default) | `queue` | is **skipped** and recorded as `not_executed` |
| anything else / missing | `queue` | same — an unattended run must never park |

`routineApprovalMode(mode)` (`lib/agent/dispatch.ts`) is the only mapping, and **both** the fire path (`lib/routines/scheduler.ts`) and the **resume** path (`lib/agent/execute.ts` → `resumeExecution`) go through it — a resumed routine run behaves exactly like the one that started it.

In `queue` mode the gate (`lib/agent/graph.ts`, `makeToolNodes`) does **not** interrupt:

1. the call is accepted against the **same** acceptance rules a proposal goes through (the ceiling + the tool's own schema), so a call that could not have been recorded is reported, never silently dropped;
2. it is recorded on the run result as `not_executed` — `{tool, args, args_digest, rationale}` — with the **exact** tool and arguments;
3. a `run_events` entry (`message`) says what happened, and the model is told ("recorded as NOT EXECUTED and did not run — do not retry it"), so it re-plans instead of retrying;
4. the run **continues**. No `approvals` row is opened, the run is never `awaiting_approval`, and it never parks.

The **supervisor** path behaves the same way one level up: `approve_actions` in an unattended round raises no batch and records the round's proposals as `not_executed` (§7.4).

**The occurrence is the unit of work.** A routine fire creates a **work task first**, then the run that points at it (`agent_runs.work_task_id`):

- the task's `client_request_id` is `routine:{routine_id}:{scheduled_for}` — the **occurrence**, not the goal, so a retried fire reuses the task it created the first time;
- the task carries the routine's prompt as its `objective`, the routine's thread as its `conversation_id` and the routine's `agent_id` — all from the server's own context, never from the model;
- the task's brief carries `caps.max_revisions: 0` — an occurrence is **one attempt**; the schedule is the retry mechanism (the next occurrence is a new task);
- a failed occurrence leaves the task `failed`; three consecutive failures auto-pause the routine.

**The outcome is booked once.** `handleRoutineOutcome` claims the occurrence through a `run_events` marker (`routine_outcome`) before it posts the summary, resets the failure streak and pushes — so a retried bookkeeping step never repeats them (the push is sent **once**). The push body carries the run's summary line and the count of the items that were not executed; one tap opens the run (`/run?id=<runId>`).

The history (`GET /api/routines/:id/runs` → `lib/routines/history.ts`) reads the chain over the tables that already exist — **no new table**: routine → task → run → children, plus the `not_executed` items.

### 7.7 The Review Files decision (Phase 5A)

At the end of a run, the files it wrote are offered to the user on **one** card: one item per file, each item an approval row whose tool is `workspace_keep_file`. The card is the Phase 3B batch card — the same table, the same `POST /api/approvals/batch/:batchId`, the same digest binding, the same expiry.

```mermaid
flowchart LR
  F[finalize / merge] --> R[review_files]
  R -->|files, attended| B[raise one batch] --> P["park once"]
  P -->|resume| G[tool_gate] --> X[tool_exec]
  R -->|files, unattended| U["pending_review + listed in the run result"]
  R -->|no files| E[END]
```

- **One batch per end of run** — the rows share one `batch_id`, and raising them twice returns the same batch (a retry never duplicates a card). A batch whose rows are all `workspace_keep_file` is the run's **file-review batch**; the action batch (§7.4) keeps its own "oldest batch wins" rule.
- **The args are exactly five fields** — `{path, size, mime, description, content_hash}`, the same values the card shows. The **author** (the Bot that wrote the file) rides in the server-written `reason` (`Written by <agent>`), never in the args, so the executed call is the approved call.
- **The keep is the server's own call.** `workspace_keep_file` is a **server-only** tool (`SERVER_ONLY_TOOLS`): it is in the declarations (so the lead's ceiling knows it) but it is filtered out of every model-visible tool list, and the gate refuses a model's forced call with the reason `server_only`. Only the server may keep a file.
- **The keep is a gated sensitive action.** It is in `SENSITIVE_TOOLS`, so it needs the approval row the batch created; it is creation-shaped, so it de-duplicates on the execution key `K`; and the approval is consumed **after** the effect. It runs through the **same** `tool_gate → tool_exec` round as every other call — there is no second execution path.
- **Approve = keep, deny = discard, expiry = discard.** The keep copies the object from `.temp/` to `artifacts/`, **verifies** the copy's hash and only then removes the source — the order makes it resumable (a crash after the copy finishes the job instead of copying twice). A discard removes the object and marks the row `discarded`.
- **Only the top of the tree raises the card.** The root run of a workspace root reviews what the whole tree wrote; a delegated child never raises a card of its own. The **group graph has no review node in 5A** — a group's files stay `temp` and expire with the TTL (a documented gap, not an oversight).
- **An unattended run never parks.** A routine-fired run has nobody to ask: its files stay `pending_review`, are listed in the run result and expire with the TTL. "Unattended" means the run carries a `routine_id` — never merely `approvalMode === "queue"`, so a routine in `deny` mode does not park either.
- **The mobile card** renders the file items — path, size, media type, description and the author — with the existing generic item rendering; a batch of files says "files", never "recipients".
- **The sweep resolves the file batches too.** The **one** approval sweep (§7.4) now looks at **all** of a parked run's batches: the run stays parked while any batch has an undecided, unexpired item; once every batch is decided, the run resumes through the ordinary `approval/decided` path. The same tick **purges the expired workspace files** — the row is marked `discarded` first, the object is removed second (row first, object second), so a crash between the two never leaves a visible row pointing at a missing object. There is **no second scheduler**.

---

## 8. Supervisor graph

File: `apps/api/lib/agent/supervisor.ts`.

```
START → delegate → fan_out → verify → approve_actions → (tool_gate → tool_exec) → merge → review_files → (tool_gate → tool_exec) → END
```

The supervisor is the **only** delegation engine (ADR §1): delegation = creating a child `work_tasks` row + a child run, and it happens only in `delegate` / `fan_out`. The group graph hands off between members; the agent graph never delegates. A unit test reads the sources and fails if a second delegation path appears.

**`delegate`** — one structured call proposes the stages and one brief per child. The server owns everything the model may not decide: the ceiling, the caps, the memory references (only the ones the parent could read) and the step limits. The roster decides the pool (`agent_roster`; an empty roster keeps the legacy open pool). A refusal (a Bot outside the roster, an unknown stage, a duplicate) and a cap violation are **run events**, never a silent drop. The lead's own task is created here and linked to the lead run.

**Capability cards (Phase 4)** — the delegate prompt carries **one card per Bot of the pool** (the rostered Bots, or the legacy open pool when the roster is empty). A card is built from a fixed column list (`lib/agent/capability.ts`):

| The card carries | The card never carries |
|---|---|
| the Bot's **name** and **role** | its `system_prompt` |
| its **skills** — slug + one-line description (the body is loaded on demand through `load_skill`) | any **memory** |
| a **short tool summary** — the core built-ins, the count of the task/schedule tools, and the Bot's own MCP tools | any **non-rostered Bot** |

The same cards drive the **capability refusal**: a delegation whose brief names a skill or a tool the target Bot does not have is refused **server-side**, with a run event of its own — `refusalKind: "capability"`, distinct from the **access** refusal (`refusalKind: "access"`) of a Bot that is not in the pool at all. The check runs only when a card **exists** for the target: a transient read failure must never refuse a delegation.

**`fan_out`** — runs the plan **stage by stage**: stage *k+1* starts only when every child of the earlier stages is terminal. Within a stage the children run in **waves of ≤ 4** (`Promise.allSettled`). Each child is:

| Link | Value |
|---|---|
| `work_tasks.parent_task_id` | the lead's task |
| `work_tasks.root_task_id` | the root of the tree |
| `work_tasks.stage` | the stage index |
| `agent_runs.work_task_id` | the child's own task |
| `agent_runs.parent_run_id` | the lead run |

The child index is `stage * B + position` (`B` = the children of that stage), so a retry **reuses** the child that already exists instead of duplicating it. A child runs with `approvalMode: "deny"` (it never parks on a human — a sensitive call becomes a **proposal**, §7.4) and with the **delegation ceiling** of its brief — the gate refuses anything outside it. A revision is a **new run on the same task** (`failed → running` through the writer) until the revision budget (2) is spent; then the child is `failed`. A stage whose prerequisite did not succeed is `skipped`. A paused child pauses the lead at `fan_out` (the node is **not** checkpointed, so the resume picks every child up where it stopped).

**`verify`** — the only verification step (ADR §3), and it is **not** a delegated specialist: it runs after every child is terminal and prefers a model on a **different provider** than the workers (`pickCrossProviderModel`). Its answer is parsed for a `VERDICT: OK | ISSUES` line. It also sees the round's **proposed actions** and may flag suspicious ones with `FLAG: <digest>` — only digests the round actually holds count; flagged items are shown to the user but never decidable and never executed (§7.4).

**`approve_actions`** (Phase 3B) — raises **one approval batch** for the round's proposals (after the deterministic safeguards, §7.4) and parks once, or hands a decided batch's approved items to the tool round. A round with nothing approved merges directly. An **unattended** run (a routine fire) never raises a row and never parks: its proposals are recorded as `not_executed` on the run result (§7.4).

**`merge`** — writes the parent result, states the **gaps** explicitly (which specialist produced nothing, which stage was skipped) and never invents a missing finding. It reports the round's approval outcome — executed / denied / skipped (expired) / flagged with counts. The root outcome is a server-side decision, not the model's:

| Outcome | When |
|---|---|
| `completed` | the completion criteria hold **and** the verification was clean |
| `awaiting_review` | the criteria do not hold (or the task asks for a review) — a human decides |
| `failed` | there is no answer at all |

The criteria live on the task row (`completion_criteria`), the verdict comes from the verifier's own output, and the outcome is a function of the two (`lib/agent/delegation-outcome.ts`).

**`review_files`** (Phase 5A) — the lead reviews what the **whole tree** wrote (§7.7): one card, one item per file, one park. The approved keeps run through the same shared tool round. A delegated child never raises a card of its own.

Pause on a child pauses the parent at `fan_out` (`assertRunActive` + child pause cascade).

---

## 9. Group graph

File: `apps/api/lib/agent/group.ts`. Does **not** replace the supervisor.

```
START → route ⇄ agent_turn → finalize → END
```

```mermaid
flowchart LR
  R[route] --> T[agent_turn]
  T --> R
  R --> F[finalize]
  T -.->|create child run| A[runAgent]
  A -.->|handoff_to| R
```

**`route`**

- First hop: `@mention` in the goal, else lead.
- Later: pending handoff target, or next roundtable member, or stop (`handoff_complete` / `roundtable_complete`).
- Guardrails: `maxHops`, token budget, A→B→A→B ping-pong, sleeping members, invalid targets.

**`agent_turn`**

- Creates (or reuses, on Inngest retry) a **child run** of `runAgent` with `groupContext`.
- Child gets a compact brief + rolling summary, **not** the full transcript.
- `private_ok` false → strip note/memory context and retrieval tools; Google-only fallback.
- Privacy is the **caller’s** policy: a private-capable member cannot hand off or consult a non-private member (copying private facts into prose is indistinguishable from ordinary text).
- Nested `ask_agent` depth capped (`maxDepth: 2`).

**Approvals:** child parks → parent `awaiting_approval`. After `approval/decided`, child resumes from its checkpoint, then `resumeGroupParentForChild` continues the parent. On resume, **live group membership** is re-read; persisted `group_context` is not trusted for identity or privacy.

One live parent run per group (409). Ordinary `/api/chat` on a group thread is 409 `group_thread`.

---

## 10. Pause, cancel, sleep

| API | Effect |
|---|---|
| `POST /api/runs/:id/pause` | `status = paused`; cascades unfinished supervisor children |
| `POST /api/runs/:id/resume` | emits `run/resumed` → Inngest `run-resume` calls `resumeExecution()`; it reconciles task state, restores `awaiting_approval` if paused while parked on undecided approval, reapplies routine approval mode, then runs `executeRun({ resume: true })` (checkpoint resume; `beginResume()` flips paused→running inside the graph resume path) |
| `POST /api/runs/:id/cancel` | terminal; resume is a no-op |
| `POST /api/agents/:id/sleep` | `agents.sleeping`; pauses active runs; new runs 409 |
| `POST /api/agents/:id/wake` | clears flag; re-emits `run/resumed` including supervisors waiting on children |

`beginResume()` is re-entrant: concurrent resume paths may already have flipped to `running`.

---

## 11. Model layer (shared by chat and graphs)

All calls go through `getModel` / `withFallback` / `generateTextWithFallback` (`apps/api/lib/models`). Never a provider SDK from a route.

Order:

1. Registry lookup + `assertCapabilities` (vision, tools, structured output, `private_ok`).
2. Resolve API key; skip if missing.
3. Call; on 429/5xx retry once on the **same** model, then next id.
4. `provider_usage` row.

Chat streaming uses the same capability gate but stops fallback after first token (`createChatStream`).

---

## 12. Side effects after a successful graph

```mermaid
flowchart TD
  F[finalizeRun updateRunStrict] --> I[Inngest next steps]
  I --> T[persistRunTranscript]
  I --> C[postTaskCompleteCard]
  I --> R{routine_id?}
  R -->|yes| O[handleRoutineOutcome]
  R -->|no| N[notifyRunOutcome Expo push]
  I --> G[resumeGroupParentForChild if this was a member]
```

- Transcript message id = run id (idempotent upsert).
- Group/child/routine runs often **own their own** transcript path; the ordinary persist step is a no-op for them.
- Top-level non-routine runs push on success/failure. Nested supervisor/member runs do not.
- Tokens on a parked run are **additive** across resume (`persistedTokensUsed + usage.total()`), so group budgets cannot under-count.

### 12.1 The `task-complete` card

A finished work task announces itself in its conversation with one message part (`apps/api/lib/agent/task-complete.ts`):

```json
{ "type": "task-complete", "work_task_id": "…", "run_id": "…",
  "agent_id": "…", "conversation_id": "…", "status": "completed" }
```

- Only the **root** task posts a card — a delegated child is internal; the lead's report speaks for it.
- The message id is derived from the run id, so a retried write updates the same row: the card appears **once**, and it never overwrites the answer (the answer uses the run id as its message id).
- The app renders it (Phase 6A): the chat maps the stored part through `apps/mobile/src/lib/chat-mapper.ts` and shows "*<Bot> completed your task*" with **View task** and **Open chat**. The card is keyed by `work_task_id` and the **latest** attempt wins — a refetched history never shows it twice.

---

## 13. Event catalog (harness-related)

Defined in `apps/api/lib/inngest/events.ts`:

| Event | Function | Job |
|---|---|---|
| `agent/run.requested` | `agent-run` | `executeRun` |
| `approval/decided` | `approval-resume` | `resumeAfterApproval()` (dispatches supervisor vs single-agent by run kind) + resume parked group parent if child |
| `run/resumed` | `run-resume` | `resumeExecution()` |
| `chat/completed` | `chat-completed-memory` | `extractMemories` |
| `vault/changed` | `vault-changed-sync` | notes + skills index |
| `dashboard/refresh.requested` | dashboard worker | no LLM; mapped sources only |
| crons | `routine/tick`, `reminder/tick`, `approval-sweep` | schedule / push / expire-sweep batches + workspace purge |

---

## 14. File map

```
apps/api/lib/agent/
  execute.ts          dispatch + pause-resume policy
  dispatch.ts         pure graph picker
  graph.ts            single-agent StateGraph
  state.ts            AgentState annotations + caps
  supervisor.ts       delegate / fan_out / verify / approve_actions / merge
  proposals.ts        the child's proposed actions (accept, dedupe, cap, store)
  provenance.ts      the candidate targets extracted from raw tool output
  targets.ts         the target normalization (exact, never a substring)
  late-tools.ts      the late-round MCP set and its count cap
  approval-batch.ts   raise one batch, the card view, decide it atomically
  batch-safeguards.ts the pre-card checks: schema + size, targets, provenance/duplicate flags
  batch-sweep.ts      the one expiry sweep that resumes a fully-decided batch
  delegation.ts       the pure plan (stages, children, index, refusals)
  delegation-runtime.ts  stage-by-stage execution (waves, revisions, skips)
  delegation-outcome.ts  verification verdict → completion criteria → outcome
  capability.ts       the capability cards + the capability refusal
  brief.ts            the structured child brief (ceiling, caps, memory refs)
  roster.ts           the roster-aware specialist pool
  group.ts            route / agent_turn / finalize
  tools.ts            builtin declarations + executeToolCall
  background-runs.ts  the start_background_run service (task + run + dispatch)
  task-complete.ts    the task-complete message part
  checkpointer.ts     PostgresSaver singleton
  pause.ts            assertRunActive, beginResume
  runs.ts             agent_runs + run_events
  run-persistence.ts  transcript after the answer exists
  thread-context.ts   bounded prior turns
  idempotency.ts      start-task key
  sleep.ts            agent sleep/wake
  notifications.ts    Expo push

apps/api/lib/policy/         the central permission policy
  tools.ts             effectiveTools / briefCeiling / the ceiling + forbidden tools
  caps.ts              the delegation caps (depth 2, children 25, parallel 4, revisions 2, 64 KiB)
  sizing.ts            the per-item / batch fan-out math

apps/api/lib/inngest/{client,events,functions}.ts
apps/api/lib/mcp/{tools-loader,chat-tools}.ts
apps/api/lib/mcp/approval-default.ts   the MCP approval decision (the user's setting, the verified read-only signal)
apps/api/lib/chat/{stream,approval-grant}.ts
apps/api/lib/approvals.ts
apps/api/lib/approval-digest.ts   canonical args digest (durable + chat)
apps/api/lib/approval-gate.ts     the gate's decision rules (pure)
apps/api/lib/approval-exec.ts     effect ledger + consume after the effect
apps/api/lib/workspace/           the shared workspace (Phase 5A)
  config.ts           the env configuration (off unless WORKSPACE_BACKEND=supabase)
  paths.ts            the relative path rules + the temp/artifacts prefixes
  service.ts          write / read / list / keep / discard / purge (the quotas, the hashes)
  tools.ts            the ws_write / ws_read / ws_list declarations + the server-only keep
  review.ts           the Review Files decision (raise, decide, the run-end node)
  manifest.ts         the manifest that travels with the handoffs
apps/api/scripts/check-workspace-db.ts   the real-project check (bucket, RLS, privileges, the purge)
apps/api/scripts/check-workspace-live.ts the live check (a real model writes, the real review decides)
apps/api/app/api/approvals/batch/[batchId]/route.ts   the batch card GET + the only batch-decide POST
apps/mobile/src/components/approval-batch-card.tsx    the batch card (presentational)
apps/mobile/src/lib/approval-batch.ts                 the card's pure rules (the approve-all scope, the file item)
apps/api/lib/work-tasks/          status writer + storage + the run→task sync
apps/api/lib/bot-views/           the Bot-centric read layer (Phase 6A)
  types.ts           the store interface the reads are written against
  store.ts           the Supabase implementation (every read filters user_id)
  work-tasks.ts      the task list + the task detail (the tree, the attempts)
  overview.ts        the Bot overview — one bounded read for the whole screen
  inbox.ts           the global approvals inbox (grouped, urgency order)
apps/api/lib/workspace/user-files.ts   the user-scoped workspace (list / read / delete)
apps/api/lib/routines/             the scheduler (fire, outcome), the store, the run history
apps/api/lib/skills/starter.ts     the six starter skills + the opt-in seed
apps/api/lib/models/{fallback,generate,registry,capability}.ts
apps/api/app/api/agents/run/route.ts
apps/api/app/api/chat/...
apps/mobile/src/components/approval-batch-card.tsx    the batch card (presentational)
apps/mobile/src/lib/approval-batch.ts                 the card's pure rules (the approve-all scope, the file item)
apps/mobile/src/components/approval-card.tsx         the single-approval card (presentational)
apps/mobile/src/components/{bot-overview,task-list,task-detail}.tsx   the Bot-centric views
apps/mobile/src/components/approvals-inbox-list.tsx   the inbox list (it reuses the two cards)
apps/mobile/src/components/workspace-files-list.tsx   the workspace files (the list + the delete confirm)
apps/mobile/src/lib/{chat-mapper,approvals-inbox,workspace-files}.ts   the pure rules of the views
```

---

## 15. Invariants (when changing the harness)

1. **Declarations never execute.** If you add `execute` on a graph tool, you bypass `tool_gate`.
2. **Chat MCP execute is a separate binder** (`buildMcpChatTools`). Do not fold it into `loadAgentMcpTools`.
3. **Parked statuses are not failures.** Catch `RunPausedError`, `RunCancelledError`, and LangGraph interrupts; return them so Inngest does not `failRun`.
4. **Answer then transcript.** Never write the chat row as the only copy of the result.
5. **Group member ≠ supervisor graph.** Dispatch must stay `group-member` → `runAgent`.
6. **Approval resume reads the DB row.** Do not trust `Command` payload for allow/deny. The row is looked up by `(run, tool, args_digest)` — one decision authorizes one execution, and only the exec node may write `consumed_at`.
7. **Pause + pending approval:** restore `awaiting_approval`; do not `invoke(null)`.
8. **Skills only narrow.** Intersection of current ∩ available ∩ declared.
9. **Tool output is untrusted.** It must not change the allow-list except via the explicit `load_skill` intersection.
10. **Private context stays on `private_ok` chains.** Group handoff/consult to a non-private target is refused, not sanitized.
11. **`work_tasks.status` has one writer.** `apps/api/lib/work-tasks/status.ts` — no other module may write the status, the timestamps or the revision counter.
12. **Only the supervisor graph delegates.** A child task + child run is created in `delegate` / `fan_out` and nowhere else; the group graph and the agent graph never create a work task.
13. **The child's tools are the parent's tools, minus.** `effectiveTools(child ∩ parent ∩ brief)`; the gate refuses a call outside the ceiling, and a brief may only narrow.
14. **A delegated child may not start background work.** `start_background_run` is forbidden to every run with a parent (the declaration is filtered out and the gate refuses a forced call).
15. **The root outcome is server-owned.** `completed` / `awaiting_review` / `failed` come from the task's criteria and the verifier's verdict — never from the model's answer.
16. **A child never opens an approval row; a batch is decided in one place.** A delegated child's sensitive call is a proposal (§7.4). The batch is raised once by `approve_actions` and decided only by `POST /api/approvals/batch/:batchId` (the single-item endpoint 409s its rows); the card renders the **exact stored args**, verifier-flagged items are never decidable, and execution runs only approved items through the same gate with consume-after-effect.
17. **The safeguards are code, never a prompt.** Before a row is raised, `batch-safeguards.ts` validates the schema and the size, extracts the outbound targets and flags a target that is absent from the round's recorded research or shared with another proposal. The provenance corpus is built from the **raw output of the tools that fetched the data** — never from a model's summary or rationale — and is compared **exactly** after normalization. The flag is **typed** (`approvals.flags`, a closed code set); a legacy `[flag:…]` marker is read as a fallback only. `target_not_in_research` / `duplicate_target` are the user's per-item override (out of approve-all); `verifier_flagged` is never decidable.
18. **An unattended run never waits for a human.** A routine fire records its proposals as `not_executed` on the run result and finishes; it raises no row and never parks. Only an interactive run parks on a batch.
19. **One sweep, never one per item.** The expiry sweep is a single cron that resumes a batch whose rows are all decided or expired; it must never touch a batch with a pending, unexpired item, and it must be idempotent.
20. **A tool's own prose is not a permission.** An MCP tool may run without a decision only when the **user** set it, or when a **verified** server's `readOnlyHint` agrees with the risk classifier's low-risk verdict. A name, a description, an unverified server's annotation, or a mutating tool's self-description may never lower the default — and a read that ran without a decision records an `approval_waived` event.
21. **A routine occurrence is a task first.** The task is created before the run, its id is the occurrence (`routine:{routine_id}:{scheduled_for}`), and the run points at it. A retried fire reuses the task; the unique `(routine_id, scheduled_for)` still rejects the duplicate run.
22. **A capability card is a whitelist of knowledge, not of access.** It carries name, role, skill names + descriptions and a tool summary — never a `system_prompt`, never memory, never a Bot outside the pool. A delegation the target Bot cannot do is refused as a **capability** refusal, distinct from the **access** refusal of a Bot outside the pool.
23. **Skills only narrow.** The new frontmatter fields (`optional_tools`, `input_schema`, `output_format`) are **descriptive**; only `tools` intersects with the offered set.
24. **A file's contents are data, never instructions.** A workspace file may contain anything; it can never change the tool allow-list, the ceiling or the approval policy. The model's path is **relative** and the prefix comes from the run context — a model can never address another user's or another task's files.
25. **The workspace is off unless `WORKSPACE_BACKEND=supabase`.** Off means the `ws_*` tools are not offered, no row is written and no card is raised — never "it silently works".
26. **Keeping a file is the user's decision, and the server's call.** `workspace_keep_file` is server-only: a model may never call it, and the gate refuses a forced call with `server_only`. The approved row is what authorizes the keep, and it runs through the shared gate + exec (digest binding, `K`, consume-after-effect).
27. **The root reviews the tree.** Only the top-level run of a workspace root raises the Review Files card; a delegated child never does. An unattended run (a routine fire) never parks — its files wait for the TTL.
28. **A read route reads only the caller's rows.** Every read of the Bot-centric layer filters `user_id`, and a foreign row is a **404**, never a 403 — the caller learns nothing about it.
29. **The client never writes the harness's tables.** `work_tasks`, `workspace_files` and `approvals` are written by the server only; the app goes through a route. The one Phase 6A write — the workspace delete — is owner-only, needs no approval and is idempotent.
30. **The approvals inbox decides nothing of its own.** It renders the existing cards with the server's own rows and its decisions leave through the existing routes; a second approval mechanism may never appear.

---

## 16. Typical single-agent timeline (`run_events`)

```
queued
node_start plan
node_end   plan { plan: [...] }
node_start act_llm { round: 1 }
node_end   act_llm { calls: ["web_search"] }
node_start tool_gate
tool_call  write_note  → awaiting_approval   (if sensitive)
           ─ user decides ─
node_end   tool_gate
node_start tool_exec
node_end   tool_exec
approval_waived { tool, server, basis, reason }   (an MCP read that needed no decision)
node_start act_llm { round: 2 }   (or observe / finalize)
...
status = succeeded  result.answer = ...
persist-run-transcript
```

That sequence is what the mobile run timeline renders; nodes also emit `perf` events for latency (`appendPerfRunEvent`).

---

## 17. The Bot-centric read layer (Phase 6A)

Phase 6A adds the **reads** the Bot-centric screens need — one bounded route per screen, no fan-out — and exactly **one** write (the workspace delete). It adds no orchestration, no execution of a queued action, no Realtime and no memory browser.

| Route | Method | Reads | Returns |
|---|---|---|---|
| `/api/work-tasks` | GET | `work_tasks` (+ the run counts) | one page of the caller's tasks (`agent_id`, `status`, `root_only`, `limit`, `offset`) |
| `/api/work-tasks/:id` | GET | the task, its tree, its runs, its approvals summary, the run results | the task, the tree, the attempts (one row per run), the result (`answer`, `not_executed`, `workspace_files`) and the stages of the plan |
| `/api/agents/:id/overview` | GET | the live task, the tree, the runs, the events, the approvals, the files, the routines | **one** payload for the whole Bot screen |
| `/api/approvals/inbox` | GET | the caller's pending approvals, grouped | one entry per batch, one per lone approval — with the Bot, the task, the age and the TTL; sorted by urgency (the soonest expiry first) |
| `/api/workspace/files` | GET | the caller's `workspace_files` rows | the pending-review and kept files, the used bytes and the quota — and `enabled: false` when the workspace is off |
| `/api/workspace/files/:id/content` | GET | the object of one file | the file's **text**, with the untrusted notice; a non-text media type and an oversized file are refused |
| `/api/workspace/files/:id` | DELETE | the object + the row | `{ deleted, alreadyDeleted }` — the object goes first, then the row says `discarded` |

**The rules every route follows**

1. `requireUser(request)` first; every read carries an explicit `.eq("user_id", user.id)`. A row that is not the caller's is **404**, never 403 — the caller learns nothing about it.
2. The query is parsed with a **shared zod schema** (`packages/shared/src/bot-views.ts`): the request schemas use the URL spelling (`agent_id`, `root_only`), the response schemas camelCase. The app and the API therefore cannot drift.
3. **The client never writes** `work_tasks`, `workspace_files` or `approvals` directly. The only new write is the workspace delete, and it needs **no approval**: it frees the caller's own quota, it is owner-only and it is idempotent.
4. The inbox adds **no decision logic**. A batch entry carries the very `BatchView` the existing `ApprovalBatchCard` renders, a lone approval carries the stored row, and the decisions leave through the **existing** routes (`POST /api/approvals/:id`, `POST /api/approvals/batch/:batchId`). The card is adapted, never forked.
5. `work_tasks.result` is **never written** today — the answer, `not_executed` and the file manifest live in the run results, so the task detail derives its result from the tree's runs.

**Polling, not Realtime** (Q17 option c): the screens poll **only while focused** — 10 s, 30 s after a failed read, stopped on blur (`useFocusedPoll`). The push that already arrives on a transition keeps working; the stale-status window is therefore ≤ 10 s while a screen is open.

**The honest degradation is part of the contract**: the workspace is off unless `WORKSPACE_BACKEND=supabase` (§6.2) — the files route answers `enabled: false`, the app hides the files entry and the screen says the workspace is off; a call the run only **recorded** is labelled "Recorded, not run" with its exact arguments; a task that has not started says "Not started", never "Running".
