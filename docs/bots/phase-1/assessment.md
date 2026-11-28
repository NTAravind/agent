# Phase 1 — Assessment: current architecture as it actually is

Verified against source on 2026-11-27 (branch `main`). Verdicts: **confirmed** (spec/doc matches source), **differs** (source contradicts spec/doc), **not found** (feature does not exist).

## 1. How execution works today

One durable run = one row in `agent_runs` + LangGraph state in a Postgres checkpointer keyed `agent-run-{runId}`. `executeRun()` reads the run row and the agent's `is_supervisor` flag, then picks one of three graphs (`apps/api/lib/agent/execute.ts:15-66`, `dispatch.ts:11-21`):

| Dispatch | Graph | Approval policy |
|---|---|---|
| `group` | `runGroup` — parent `route → agent_turn → … → finalize` (`group.ts:43,769`) | member children `gate` |
| `group-member` | `runAgent` (always, even for supervisor-configured members) (`execute.ts:56-61`) | `gate` |
| `supervisor` | `runSupervisor` — `delegate → fan_out → verify → merge` (`supervisor.ts:484-492`) | children `deny` (`supervisor.ts:330,339`) |
| `agent` | `runAgent` research graph | `gate` |

Entry points: Inngest `agent-run` (`lib/inngest/functions.ts:101-165`), `POST /api/agents/run` inline or dispatched (`app/api/agents/run/route.ts:310-348,468-499`), and resume (`execute.ts:75-132`). Pause/resume/cancel, idempotency (`0021_run_idempotency_key.sql`, `runs.ts`), and the declaration → `tool_gate` → `tool_exec` separation (`graph.ts:818-827`) all work as designed.

## 2. Verification of the 15 items

| # | Item | Verdict | Evidence |
|---|---|---|---|
| 1 | `executeRun`/`runAgent`/`runSupervisor`/`runGroup` dispatch | **confirmed** | `execute.ts:15-66`; `dispatch.ts:11-21`; `graph.ts`, `supervisor.ts:526`, `group.ts:769` |
| 2 | `agents.is_supervisor` usage | **confirmed** | column `0008_mcp_marketplace.sql:30`; read for dispatch `execute.ts:36-52`; specialist pool excludes supervisors `supervisor.ts:503`; ignored for group-member turns `dispatch.ts:17` |
| 3 | LangGraph state + checkpointing | **confirmed** | `state.ts:21` (Annotation.Root); `checkpointer.ts:6,46` (PostgresSaver, needs `DATABASE_URL`, else run fails `graph.ts:1026-1029`); thread id `graph.ts:1061,1159`; resume re-reads DB approval rows, never the interrupt value (`graph.ts:465-467,512`); `resumeExecution` refuses graph-resume while approvals pend (`execute.ts:95-108`) |
| 4 | Declaration → `tool_gate` → execution | **confirmed** | declarations `tools.ts:57-274`, MCP `tools-loader.ts`, group `groups/tools.ts:36`; gate `graph.ts:468-574`; exec routes: group `graph.ts:589-594`, MCP `:595-596`, builtin `:597` → `executeToolCall` (`tools.ts:284`). Separate route: ordinary chat runs AI-SDK `toolApproval` + HMAC, never through `tool_gate` (`chat/route.ts`, `chat/approval-grant.ts`) |
| 5 | Durable approval binds run + tool only, **not arguments** | **differs** (from BOT_MASTER_SPEC §8) | `findLatestApprovalForRunTool` keys `(run_id, tool_name)` only — `approvals.ts:176-189`, called `graph.ts:512`. Args are stored (`approvals.ts:92`) but never matched. Chat path *does* bind a canonical input digest + atomic single-use consume (`approval-grant.ts:73-81,108,119,235-246`; `0020_chat_approval_grants.sql:17`) |
| 6 | MCP `requires_approval` defaults, per-agent overrides, routine modes | **confirmed with nuance** | catalog default `true` `0008:140`; per-agent override `0008:199`; high risk always approval `tools-loader.ts:189`, `risk.ts:51-75`. Routine `deny` → auto-denied in gate (`graph.ts:480-495`); routine `queue` → mapped to `gate` (`scheduler.ts:208`) so the run **parks** awaiting a human. Approval-free MCP reads work in both modes — but see #7: MCP tools vanish after round 2 anyway |
| 7 | Per-step tool availability, caps | **confirmed** | `toolsForStep` `graph.ts:133-166`: rounds 0–1 full set (`:160`), round ≥2 → `CORE_TOOLS` only (`:161-165`), final round → no tools (`:142`). `CORE_TOOLS = {web_search, fetch_page, search_notes, read_note, load_skill}` `:121`. Caps: `MAX_AGENT_STEPS = 10`, `MAX_TOOL_ROUNDS_PER_STEP = 4` (`state.ts:142,144`); briefs ≤ 4 (`supervisor.ts:143`); recursionLimit 150 (`graph.ts:1061`) |
| 8 | Chat turn starting a durable run | **not found as a model tool**; exists as UI | ordinary chat never creates runs (`chat/route.ts` only sends `chatCompleted`, `:370-376`). Mobile **Task Mode** toggle calls `startRun → POST /api/agents/run` (`chat.tsx:175,491-517`; `lib/agents.ts:23`). No `start_background_run`-style tool exists among the 28 tool declarations (`tools.ts:57-274`) |
| 9 | Productivity tasks (name-collision check) | **confirmed, separate feature** | `tasks` table `0016:45-65`, tools `create_task/list_tasks/update_task/complete_task/delete_task` (`tools.ts:124-223`), `tasks.source_run_id` `0016:60`. `work_tasks` appears nowhere in code or migrations |
| 10 | Memory scopes / extraction / vault | **confirmed user-scoped only** | `memories` has `user_id` only (`0003:78-87`), RLS `:95-101`; retrieval `knowledge/search.ts:61,195`; extraction `extract.ts:50` triggered **only** by `chat/completed` (`functions.ts:63-73`), sent from ordinary chat (`chat/route.ts:370-376`) and routine outcome (`scheduler.ts:338-344`) — durable Task Mode runs do **not** extract memories. Vault = GitHub (`vault/github.ts`). No Bot/Task scope exists to attach to |
| 11 | Skills: loading, narrowing, storage | **confirmed** | `skills.tools` allowlist that "can only narrow" `0015:19`; join `agent_skills` `0015:39-44`; narrowing enforced in `toolsForStep` allow branch (`graph.ts:147-157`) + `state.toolAllow` (`state.ts:76`); `load_skill` in `CORE_TOOLS` (`graph.ts:121`); storage = Supabase index + vault `SKILL.md` (`lib/skills`, `skills/[id].tsx:36-37`) |
| 12 | Routines: schema, Inngest, approval inheritance, group target | **confirmed; group target not found** | table `0017:19-39` (`thread_id NOT NULL`, `agent_id` nullable, `approval_mode queue\|deny` default `queue` `:32-33`); no `group_id` column anywhere. Scheduling: cron `* * * * *` → `routine-tick` (`functions.ts:420-426`) → `fireRoutine` creates run with unique `(routine_id, scheduled_for)` (`scheduler.ts:152-172`), dispatches `agentRunRequested` with `approvalMode deny\|gate` (`:197-209`); inheritance re-applied on resume (`execute.ts:110-122`) |
| 13 | Group privacy (`private_ok`) enforcement | **confirmed** | flag lives on **model registry** entries (`models/registry.ts:10`, `catalog.ts:285`), not on agents/groups. Enforced: handoff refusal `groups/privacy.ts:88-93` used `groups/tools.ts:234,280`; tool stripping `privacy.ts:106-117` used `graph.ts:207`; private-only model chain `graph.ts:279-286`; group context `group.ts:532-534`. Tests `groups/__tests__/group.test.ts:184-188` |
| 14 | `agent_runs` / `run_events` coverage | **confirmed** | `agent_runs` `0005:4-19` + `routine_id` `0017:73` + `group_id/group_depth` `0018:107` + `idempotency_key` `0021:7` + `thread_context` `0022:6` + status incl. `paused` `0014:12`. `run_events` `0005:24-30` (`node_start\|node_end\|tool_call\|tool_result\|message\|error`, jsonb payload). **Missing for work history:** no work-task link, no `awaiting_review`, goal is free text |
| 15 | Storage: buckets, RLS, limits | **confirmed; no workspace** | two **private** buckets: `attachments` (`0002:74-89`, app cap 20 MB `upload/route.ts:7`) and `avatars` (`0011:8-22`, 5 MB `avatar/route.ts:9`), both `storage.foldername(name)[1] = auth.uid()` RLS. No workspace bucket/table (only Notion description text matches "workspace"). Supabase Free (verified against live pricing docs): 500 MB DB, 1 GB file storage, 50 MB max upload, 5 GB egress |

## 3. Doc-vs-source differences (report, do not silently pick)

| # | Doc says | Source says | Proposed resolution |
|---|---|---|---|
| D1 | `SYSTEM_ARCHITECTURE.md:385` — `MAX_TOOL_ROUNDS_PER_STEP = 5` | `4` (`state.ts:144`) | Update doc to 4 (code is authoritative; no behavior change wanted) |
| D2 | `docs/spec/DATABASE_SCHEMA.md:111,121-128` — `mcp_connections`, `agent_mcp_tools` (line 497 inconsistently says `user_mcp_connections`) | real tables: `user_mcp_connections`, `mcp_tools`, `agent_mcp_servers`, `agent_mcp_tool_permissions` (`0008:86,130,158,193`) | Rewrite that doc section from the migrations; mark "verify" items checked |
| D3 | `docs/spec/API_SPEC.md:170` — `POST /api/approvals/:id` accepts `{decision, edits?}` | route reads only `decision` (`approvals/[id]/route.ts:17-19`); mobile sends only `decision` (`lib/agents.ts:144-151`) | Implement `edits` when file review lands (Phase 5, batch approvals need it) — until then fix the doc; **do not claim it works** |
| D4 | BOT_MASTER_SPEC §8 — durable approval must bind tool + argument digest | binds `(run_id, tool_name)` only (#5) | Adopt chat-path digest pattern for durable approvals (see `proposed-architecture.md`) |
| D5 | BOT_MASTER_SPEC §4 — general chat routes through the supervisor | ordinary chat has no supervisor routing (`chat/route.ts:102-137` resolves an agent or null) | Phase 3 work; listed as not built |
| D6 | BOT_MASTER_SPEC §9 — routines may target "a group/lead Bot" | `routines` has no group target (#12) | Phase 4 decision (open question Q12) |
| D7 | Mobile `chat.tsx:281-282` TODO: "once the API exposes `run_id` on messages" | API already returns `run_id` (`persist.ts:172`); the client drops it when mapping history (`chat.tsx:329-333`) | Frontend fix in Phase 6; stale comment removed with it |
| D8 | `docs/AGENT_HARNESS.md` §7.1 sequence | accurate, but omits that the durable lookup ignores arguments | Add one line when D4 is implemented |

`AGENT_HARNESS.md` is otherwise accurate (`:275-278` caps match source).

## 4. Architectural gaps (6)

1. **Durable approvals are not argument-bound.** Within one run, an approval for `tool X` unlocks *any* later call to `X` with different args (`approvals.ts:176-189`). The chat path already solved this with a digest + single-use grant.
2. **Three graphs, three policies, no permission ceiling.** Supervisor children auto-**deny** everything sensitive (`supervisor.ts:330,339`); group members and solo runs **gate**. Nothing computes `child ∩ parent ∩ brief` — delegation as specified in BOT_MASTER_SPEC §4 has no enforcement point today.
3. **No work-task entity.** Goals live only as `agent_runs.goal` text. No plan, no structured brief/result, no parent link beyond `parent_run_id`, no `awaiting_review`, no way to attach a *revision* (a second run) to the same goal except by convention.
4. **Memory is user-scoped and chat-extracted only.** No Bot scope, no Task scope (`0003:78-87`); extraction never runs for durable runs (#10), so a Bot cannot learn from its own work.
5. **No workspace/artifact layer.** No bucket, no `ws_*` tools, no keep-or-discard review, no TTL/quota — only chat `attachments` (20 MB) and `avatars` (5 MB).
6. **Routine `queue` mode parks unattended runs.** `queue → gate` (`scheduler.ts:208`); a sensitive call sets `awaiting_approval`, and `LIVE_RUN_STATUSES` includes it (`scheduler.ts:33`), so subsequent occurrences skip until a human decides or the 24 h TTL expires (`approvals.ts:74`, treated as deny `graph.ts:537-544`).

Secondary: MCP tools disappear after round 2 of every step (#7); chat→durable exists only as a UI toggle (#8); the mobile chat drops `message.run_id` (D7); no realtime store (frontend polls); supervisor brief is `{agentId, task}` text only (`supervisor.ts:64`).

## 5. Risks

1. **R-1 Approval replay across arguments** (gap 1) — highest severity; becomes critical once batch/multi-item actions exist.
2. **R-2 Divergent graph policies** (gap 2) — delegation built on the supervisor graph inherits auto-deny; built elsewhere it forks the engine. Either path without a central ceiling violates the spec's non-negotiables.
3. **R-3 Unattended routines silently park** (gap 6) — users believe `queue` means "handle later"; runs block their own schedule.
4. **R-4 Free-tier storage ceiling** — 1 GB total, 50 MB max upload; a shared workspace with `.temp` TTL must be quota'd before Phase 5 or artifacts will fail mid-run.
5. **R-5 Silent capability overclaiming** — browser/shell backends are not configured; any UI or tool description implying otherwise violates spec §0.5. Website Analysis must degrade to `fetch_page` and say what it could not check.

### Risks added by the Phase 1 addendum

6. **R-6 Client-writable task rows** — Supabase grants DML on public tables to `authenticated` by default, so RLS *policies* alone do not stop a user-JWT client from writing `work_tasks.status` / `result` / `brief.allowed_tools` — i.e. forging completion, the audit trail, or the delegation ceiling. Mitigation: grant-level `revoke insert, update, delete … from authenticated, anon` in `0023` and `0029`, plus a privilege assertion and a JWT-negative test (checklist 2.1, 5.1).
7. **R-7 Fan-out arithmetic** — with 20 businesses × 2 stages, per-item children would be 40 > the 25 total cap; wrong batching math either breaches the cap or silently drops per-item personalization. Mitigation: one sizing function with a table-driven test (ADR §4, checklist 3.14).
8. **R-8 Post-execution approval consume window** — consuming an approval after a successful side effect leaves a crash window in which a retry can double-send. Mitigation: every side-effecting tool must honour the derived key `K = sha256(run_id | tool_name | args_digest)`; a new send tool that skips `K` re-opens risk R-1 (ADR §8).

Nothing in this assessment modifies code, schema, or migrations.
