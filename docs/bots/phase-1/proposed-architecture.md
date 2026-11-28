# Phase 1 — Proposed architecture

Extends the existing harness. No new orchestration framework, no second scheduler, no run-record duplication.

## 1. One lead-driven engine

Today three graphs share one entry point (`execute.ts:15-66`) but apply three policies. The Bot evolution keeps **one dispatch, one policy layer**:

```
POST /api/agents/run | routine tick | approval resume | chat (future background tool)
        └─ executeRun() ─ selectRunDispatch()          ← unchanged
              ├─ supervisor graph   (lead: delegate → fan_out → verify → merge)
              ├─ group graph        (conversational handoff — unchanged)
              └─ agent graph        (solo / group-member / child Bot)
                        ▲
                        │ every tool call passes through
              central policy layer (new, pure functions)
              decide(userId, agentId, tool, args, context)
              → { allow | require_approval | deny, ceiling }
```

- **Delegation = child work task + child run, and it lives in the supervisor graph only.** The supervisor's `fan_out` node (`supervisor.ts:259`) already creates child runs with `parent_run_id` (`supervisor.ts:297-303`). Phase 3 adds a `work_tasks` row per child so revisions, results and history attach to a *task*, not to one attempt. `agent_runs` stays the only execution record; the checkpointer stays the only state record. **Groups and the agent graph never delegate** — see `adr-delegation-engine.md` §1 (this supersedes the earlier "from the lead path" wording, which was ambiguous about *which* graph).
- **Handoff stays conversational.** `handoff_to` / `ask_agent` / `post_to_group` (`groups/tools.ts:33`) remain group-turn infrastructure. They are not delegation and gain no work-task semantics.
- **Lead as manager** uses existing machinery: `listChildRuns` (`runs.ts:242`), `run_events` fan_out payloads (`supervisor.ts:370-378`), and a revision = new child run on the same `work_task_id` (bounded by a configurable revision cap).

## 2. Entities: reused vs new

| Concept | Storage | Status |
|---|---|---|
| Bot | `agents` | **reused** (spec: UI word only; table not renamed) |
| Conversation | `threads` / `messages` | **reused**; one new message part type `task-complete` (jsonb, no schema change) |
| Work task | `work_tasks` | **new — justified below** |
| Run | `agent_runs` + `run_events` + checkpointer | **reused**; one new nullable column `work_task_id` |
| Skill | `skills` / `agent_skills` | **reused**; starter set + required/optional tools added in Phase 4 |
| Routine | `routines` | **reused**; Phase 4 makes a routine create a `work_task` instead of only a run |
| Workspace | new bucket + `workspace_files` | **new — justified below** |
| Delegation roster | `agent_roster` | **new — justified in ADR §5** (lead → specialist access; not the same relation as group membership) |
| Memory | `memories` | **reused**; new scope columns (§5) |
| Approval | `approvals` | **reused**; new `args_digest` + `consumed_at` columns + indexed lookup (§6) |

### Why `work_tasks` (new table)

`agent_runs` records *attempts*; the spec needs a *goal* that survives attempts: objective, structured brief, plan, parent link, assignee, status including `awaiting_review`, structured result, completion criteria. None of that fits `agent_runs` without overloading `goal text` / `result jsonb` and inventing cross-run parentage on top of `parent_run_id` (which is run-to-run, and is consumed by group-member and supervisor semantics already). A revision is a **new run on the same task** — impossible to express with run columns alone. The duplication rule is respected: `work_tasks` holds no timestamps of execution, no model, no tokens, no event log; everything execution-shaped stays in `agent_runs`/`run_events`.

### Why `workspace_files` (new table)

Storage objects are invisible to RLS-aware queries: review (keep/discard), TTL purge, quotas and manifest handoffs all need rows. The existing `documents` table is chat-attachment-scoped (no status, no agent author, no expiry, no private flag) and cannot be stretched without breaking the chat upload path. One registry row per object is the minimum for the spec's keep-or-discard contract.

### Why `agent_roster` (new table)

A lead may delegate only to Bots it has **access to**. Today `loadSpecialists` loads every non-supervisor agent (`supervisor.ts:498-505`) — no access control. `group_members` cannot carry this: it binds agents to a *conversation* (role=lead, one-lead unique index `0018:62-63`, group-scoped RLS `0018:296-371`), whereas the roster is a **capability relation** (lead → specialist). Full rationale and the transitional default: ADR §5; migration: `0027_agent_roster.sql`.

### Explicitly **not** added

- No new scheduler — Inngest cron + `agent/run.requested` remain the only triggers (`functions.ts:101,420`).
- No new run/event table — `agent_runs`, `run_events`, checkpointer are the execution record.
- No new approval *table* — `approvals` gains digest + consume-marker columns; the chat grant table stays chat-specific (different lifecycle: HMAC-bound, single-use, thread-scoped).
- No dependency scheduler — `work_tasks.depends_on` is checked by the lead before launching a child, never by a cron/trigger (ADR §2).

## 3. Permission ceiling for delegation

Central, server-side, computed **at child-run creation** and re-checked **inside `tool_gate`** (the gate is never bypassed):

```
effective(child, brief) =
    tools(child.permissions)                — child's own enabled tools/skills/MCP
  ∩ tools(parent_effective)                 — parent's ceiling at delegation time
  ∩ tools(brief.allowedTools)               — explicit list in the structured brief
```

Rules:

1. **Skills only narrow.** `skills.tools` already "can only narrow the agent's tools" (`0015:19`); the same invariant extends to briefs.
2. **Identity is server-derived.** `user_id`, `agent_id`, `run_id`, workspace prefix come from run context, never model arguments (spec §2).
3. **Approval mode is not the ceiling.** Supervisor children currently get `approvalMode: "deny"` (`supervisor.ts:330,339`) — that is a *parking policy*, not a permission set. Phase 3 separates the two: the ceiling decides what the child may ever do; `deny`/`gate`/`queue` decide whether an allowed-but-sensitive call waits for a human. **Decided (Q4):** children of a *user-initiated* run default to `gate`; children of an *unattended* (routine) run inherit `deny`/`queue` from the routine's `approval_mode`. Parallel children's approvals surface in the user-wide pending list (`approvals/route.ts:8-15`) and the parent run parks with "N approvals pending" (ADR §7).
4. **Caps (decided, Q13):** `max_delegation_depth` **2** · `max_children_per_task` **25** (total children per task, across all stages) · `max_parallel_children` **4** · `max_revisions_per_task` **2** · `plan` ≤ 64 KB. The existing briefs ≤ 4 rule (`supervisor.ts:143`) becomes the **parallel** limit — one delegate call carries ≤ 4 briefs — not a total. Other hard caps stay: `MAX_AGENT_STEPS = 10`, `MAX_TOOL_ROUNDS_PER_STEP = 4`.
5. **MCP late-round cutoff** (open question Q7): interim rule — MCP tools stay in `CORE_TOOLS` *only if* the Bot's brief names them; otherwise round ≥2 keeps today's behavior. Decision needed before Phase 3 exit.

## 4. General chat delegates through the supervisor graph (ADR §1)

Per spec §4 a chat with no bound Bot is routed by the supervisor. **Revised after the ADR:** it does **not** become an ephemeral group — a group lead cannot create child work tasks, so `runGroup` would give chat no delegation path at all. Instead:

- **Only the supervisor graph delegates.** A general-chat turn that delegates creates a supervisor run (task + run) on that thread via the existing `createRun` + `agentRunRequested` machinery. Groups stay **handoff-only**; the agent graph never delegates. Chat itself keeps its streaming path for ordinary conversation (ADR §1 evaluates and rejects re-routing *every* chat turn through the multi-call graph; the automatic router for all turns is **Q20**).
- A direct chat with a specific Bot keeps today's paths (ordinary chat stream, or Task Mode durable run) — no supervisor in the middle.
- **Completion card:** when a delegated work task completes, the run posts a message part `{ type: "task-complete", work_task_id, run_id, agent_id, conversation_id }` into the conversation; UI renders "*<Bot> completed your task*" + **Open chat**. Parts are `jsonb` (`0002:23`) — no migration.
- **Chat-to-background:** a new `start_background_run` tool (declaration → `tool_gate` → server creates `work_task` + `agent_runs` row via the existing `createRun` + `agentRunRequested`). Verified: no equivalent tool exists today (assessment #8); Task Mode is a client feature, not a model capability. The tool is idempotent via `work_tasks.idempotency_key` (unique per user), so retries return the same task.

## 5. Memory hierarchy

Reuse `memories` + `extract.ts` + `searchMemories`; add scope, do not fork:

- New columns: `scope text check in ('user','bot','task')` default `'user'`, `agent_id uuid null`, `work_task_id uuid null`. Existing rows backfill as `user` (default) — no data loss.
- **Retrieval:** relevance-only, filtered by scope the caller is allowed to see: a Bot sees `user` (subject to `private_ok`) + its own `bot` + `task` rows of tasks it is assigned to. **Every access path** — not only the `search_*` RPCs — gains the scope predicate; the full 14-path enumeration (list, delete, dedupe, insert, extraction, tools, UI, chat prompt, canvas) is in `migration-plan.md` §3a, with isolation tests in checklist 2.3 and 2.8. Default scope everywhere = `user`, so a caller that forgets an argument can only ever see less.
- **Briefs carry memory explicitly:** a specialist receives only what the parent selected into the structured brief, within the parent's own access. No ambient cross-Bot memory.
- **Promotion is explicit:** `task → bot/user` only via user action or an approved promotion tool. `save_memory` keeps writing `user`-scope (`tools.ts:350-358`); tool output is never auto-saved as a permanent fact (extraction stays as-is: chat + routine outcome only, assessment #10 — extending extraction to durable runs is an open question, Q6).
- **Ship both scopes together (decided, Q11)** with the isolation-matrix tests.

## 6. Approval hardening (reuse the chat-grant pattern)

One mechanism family, two lifecycles:

| | Ordinary chat (exists) | Durable runs (Phase 3) |
|---|---|---|
| Binding | HMAC call id + canonical input digest (`approval-grant.ts:73-81`) | `approvals.args_digest` = same canonical digest of `args` |
| Lookup | by grant row | `findLatestApprovalForRunTool(runId, toolName, argsDigest)` — indexed `(run_id, tool_name, args_digest)` |
| Consume | atomic `pending → consumed` (`:235-246`) | **after** a successful `tool_exec`: conditional `UPDATE approvals SET consumed_at = now() WHERE id = ? AND consumed_at IS NULL`; the decision authorizes one (run, tool, digest); a different-args call creates a **new** approval (ADR §8) |
| Retry safety | grant is single-use | execution idempotency key `K = sha256(run_id \| tool_name \| args_digest)` — derived, never model-supplied; internal writes use natural keys, external sends pass `K` to the provider |
| Batch | n/a | one approval row whose `args` holds every item; UI renders all items (spec §8) |

Why consume **after** execution (ADR §8): consuming at the gate makes an Inngest retry re-park the run for a human; consuming only after leaves a crash window between the side effect and the consume write — closed by `K`, not by the approval row.

Backfill note: existing pending approvals keep working — lookup falls back to the legacy `(run_id, tool_name)` path when `args_digest is null`, and the fallback is removed once pending rows drain (24 h TTL, `approvals.ts:74`).

`edits` support on `POST /api/approvals/:id` (doc drift D3) lands with file review (Phase 5): route accepts an optional `edits` payload, validated server-side, stored on the approval row, applied by the resume path.

## 7. Workspace

### 7a. Shared group/run workspace (Phase 5, first)

- Private bucket `workspace`; path `{user_id}/{work_task_root_id or group_run_id}/...`; `.temp/` prefix with TTL + per-user quota sized against the Free-tier 1 GB / 50 MB-upload limits (assessment R-4).
- `workspace_files` registry (columns in `data-model.md`); agents never see credentials — `ws_write` / `ws_read` / `ws_list` are declarations executed only by `tool_exec`, prefix derived from run context.
- Handoffs and briefs pass a **manifest** (path, schema, author), never bulk content.
- `private` flag inherited from the writer's privacy context; non-private group members cannot read private files (mirrors `private_ok` intent).
- **Keep-or-discard:** every write registers a row; at run end one **Review Files** approval carries per-file Keep/Discard in its `edits` payload (needs D3). Keep moves to the permanent artifacts prefix — a gated sensitive action; unanswered after 24 h → discard; routine runs (`deny`/`queue`) leave files in a review inbox purged on expiry. Optional `deliverable` flag prompts immediately.

### 7b. Persistent per-Bot workspace (Phase 5, second)

- Backend abstraction `filesystem | browser | shell` selected by `WORKSPACE_BACKEND` / `BROWSER_BACKEND` / `SHELL_BACKEND`. **Unset = disabled = tool not offered and UI says so** (spec §0.5).
- `filesystem` is backed by 7a. Browser/shell only ship if a backend is actually configured; until then Website Analysis degrades to `fetch_page` and reports what it could not check (spec §12).

## 8. Frontend orientation (Phase 6 detail)

Chat-first IA stays. New/changed surfaces: Bot overview (task status, progress, active specialists, pending approvals, files, memory, skills, routines), a **task history** view separate from the Bot's conversation, and a **global approvals** inbox (`GET /api/approvals` already exists, `approvals/route.ts:8`). Known fix: mobile chat must keep `message.run_id` (D7). All against the existing design system; no unrelated screen redesign.
