# Phase 1 — Checklist for Phases 2–7

Small, testable tasks. Each has an **acceptance criterion** (observable) and a **test** that proves it. Test conventions in this repo: `node --import tsx --test 'lib/**/__tests__/*.test.ts'` in `apps/api` (unit, mocked model/tools), `check-providers.ts` / `check-routines.ts` style live scripts (opt-in), `npx tsc --noEmit` + `npx expo lint` for mobile.

Legend: **[B]** blocks later tasks · **[?]** needs an open question answered first.

---

## Phase 2 — Bot layer: identity/config, `work_tasks`, Bot memory scope, work history

**Status after the Phase 2 build (migrations `0023`–`0026` + the approval binding):**

| # | State | Notes |
|---|---|---|
| 2.1 | done | `0023` applies to a clean DB **and** to a copy of the current schema; the rollback is tested. The live assertions (`scripts/check-work-tasks-rls.ts`) prove SELECT-only for `authenticated`: `has_table_privilege(…,'UPDATE') = false`, user-JWT `update`/`delete`/`insert` → `42501`, own-row select works, another user's rows are invisible |
| 2.2 | done | `0024` — nullable column + partial index, no backfill, never `NOT NULL`; verified on the same two databases |
| 2.3 | done | `0025` + the scope predicate on **all 14 paths** of §3a. The isolation matrix is a live script (`scripts/check-memory-scopes.ts`) plus unit tests for the predicate itself |
| 2.4 | done | `packages/shared/src/transitions.ts` (the table as **data**) + `packages/shared/src/work-tasks.ts` (`WorkTask`, `WorkTaskCreate`, `TaskBrief`, `ProposedAction`) |
| 2.5 | **partly** | the single writer (`apps/api/lib/work-tasks/status.ts`) and the storage (`apps/api/lib/work-tasks/store.ts`) exist and are tested — but they are **not wired into the graph** yet (that is Phase 3) |
| 2.6–2.9 | open | `createRun` does not write `work_task_id` yet, there is no work-history route, and Bot/task memory **writes** do not exist yet (only the no-leak predicates do — scope for writes comes from the run context in Phase 3) |
| 3.12 | done (moved here by D-A) | the approval argument binding, the consume semantics and the `K` de-duplication |

| # | Task | Acceptance criterion | Test |
|---|---|---|---|
| 2.1 **[B]** | Migration `0023_work_tasks` (per `data-model.md` §2) | Table exists, RLS enabled, **authenticated clients get SELECT only** (DML revoked at grant level), `notify pgrst` emitted, existing suite green | SQL smoke: `\d work_tasks`; policy list contains **only** the select policy; `has_table_privilege('authenticated','work_tasks','UPDATE') = false`; **user-JWT client `update`/`delete` → `42501`**; own-row `select` works, other user's rows invisible; `npm test` (API) |
| 2.2 | `0024_agent_runs.work_task_id` | Column nullable, index present, no rewrite (plan inspected); Task Mode run still starts | Migration lint + start-run smoke (`check-*` script style) |
| 2.3 | `0025_memories_scope` **plus a scope predicate on every access path** (`migration-plan.md` §3a — all 14 rows) | Every direct query and RPC path carries a scope predicate; default scope = `user`; existing `recall_memory`/`search_notes` results unchanged for current rows | Unit per path: RPC default vs explicit scope; `listMemories` excludes bot/task rows; `deleteMemory` refuses bot/task rows; dedupe is **within** scope; extraction writes `user` scope; chat prompt and canvas see `user` scope only |
| 2.4 | Shared zod schemas in `packages/shared`: `WorkTask`, `WorkTaskStatus`, `WorkTaskCreate`, **transition table** (`data-model.md` §6.1) | API and mobile import the same state machine; status enum matches spec §3; the transition map is **data**, not scattered conditionals | Schema tests: reject unknown status (`awaiting_review` accepted, `paused` rejected); **transition-table tests**: every from→to pair is either in the table or rejected; `completed`/`cancelled` are terminal; `awaiting_approval → running` on denial |
| 2.5 | `work_tasks` service (create/get/list) + **single status writer** `transitionWorkTask` + `reconcileWorkTask` (`data-model.md` §6.3–6.4) | Only the writer changes `status`; conditional update on `expectedFrom`; re-applying the same transition is a no-op (retry-safe); conflict → `409` + run_event; actor rules enforced | Unit: idempotent re-apply → 1 row, same status; conflicting transition → `409`; reconciler converges after a simulated crash; **actor matrix**: child cannot touch parent/sibling task, user can only cancel, client write rejected |
| 2.6 | `createRun` writes `work_task_id`; `listRuns` filters by task | A task lists exactly its runs in order; group-member runs keep `parent_run_id` semantics | Unit: dispatch tests (`dispatch.test.ts` style) + run/task linkage fixture |
| 2.7 | Work history read model: `GET` task history for a Bot (tasks + runs + approvals joined, no new table) | Bot overview can render current task, status, last runs without duplicating data | Route test: response derived only from `work_tasks`/`agent_runs`/`approvals` |
| 2.8 | Bot/task memory scope writes + **isolation matrix across every access path** | A `bot`/`task`-scope row is invisible to another Bot's retrieval **and** to every user-level path (list, search, UI, delete, chat prompt, canvas); visible only in its own Bot/task context | Isolation matrix: scope (user/bot/task) × access path (14 rows of §3a) × actor (Bot A, Bot B, user) — bot/task rows never appear in user-level output |
| 2.9 | Regression gate | No behavior change for existing flows | Full `npm test`, `npx tsc --noEmit`, `npx expo lint` green |

**Phase 2 exit:** migrations applied, tests green, no regression (spec §11).

---

## Phase 3 — Orchestration: delegation, aggregation, general chat, background tool

**Status after the Phase 3A build** (the delegation engine + the `work_tasks` wiring; the full report is `docs/bots/phase-3a-report.md`, branch `phase-3a`):

| # | State | Notes |
|---|---|---|
| 3.1 | done | `apps/api/lib/policy/tools.ts` — `effectiveTools` (pure intersection) + `briefCeiling`; the property test is green |
| 3.2 | done | the **supervisor graph is the only delegation engine**: a source-level test fails if the agent graph or the group graph creates a work task; the four links are asserted |
| 3.3 | done | `apps/api/lib/agent/brief.ts` — the structured brief (golden snapshot): the ceiling, the caps, the stage order, the parent's memory refs only, summaries never a transcript |
| 3.4 | done | the ceiling is enforced in **two** places: `toolsForStep` (the offered set ⊆ the ceiling) and `tool_gate` (`partitionByPolicy`, before the approval logic); the refusal is a run event |
| 3.5 | done | `apps/api/lib/policy/caps.ts` — depth 2 · children 25 · parallel 4 · revisions 2 · plan ≤ 64 KiB; a violation is a run event, never a hang |
| 3.6 | **partly** | the revision is automatic (a new run on the same task, budget 2, the attempts are the task's runs) and the task's runs are listable — there is **no lead API to request a revision or to poll a child from the UI** |
| 3.7 | done | the `verify` node is the only verification (cross-provider, never a specialist); the merge states the gaps; the root outcome (`completed` / `awaiting_review` / `failed`) is server-owned |
| 3.8 | **partly** | the supervisor graph is the only delegation engine and a chat turn can start durable delegated work (`start_background_run`); the **automatic router for every unbound turn is Q20** (Phase 6+) |
| 3.9 | done (delivery) | `apps/api/lib/agent/task-complete.ts` — the part carries the four ids, round-trips and is idempotent (the message id is derived from the run id). The **card is not rendered** by the app — that is 6.5 (Phase 6) |
| 3.10 | done | `apps/api/lib/agent/background-runs.ts` — declaration → gate → task + run → `agentRunRequested`; the tool-call id is the client request id, so a replay returns the **same** task; 5 live tasks per user; a child may not start background work |
| 3.11 | **partly** | the ceiling is independent of the approval mode, and **ADR §7 records the corrected decision (Phase 3B): every child runs on `deny`** — the child's sensitive action becomes a `proposed_action` and the lead raises one batch approval. The **propose-then-execute path is built (Phase 3B)**; the **unattended** half (`deny`/`queue` never parks, records `not_executed`) is **Q3** — not built |
| 3.12 | done (Phase 2) | the approval argument binding + the consume semantics (`0026`) |
| 3.13 | done (3B) | `0028_approval_batches` (applied) + `approve_actions` raising one row per proposal on a shared `batch_id`, the card `GET`/`POST /api/approvals/batch/:batchId` (atomic, idempotent, expired=denied, flagged never decidable) and the parent executing approved items through the shared gate; the **follow-up** adds the deterministic safeguards, the expiry sweep, the unattended `not_executed` path and the **minimal mobile batch card** (the full approvals inbox stays Phase 6) |
| 3.14 | **partly** | `apps/api/lib/policy/sizing.ts` — the math is implemented and unit-tested (N × S → children, waves ≤ 4); the delegate node does **not** derive per-item children from an item list yet (the model proposes the briefs) |
| 3.15 | open | the MCP late-round policy (Q7) is untouched |
| 3.16 | done | the full suite is green (621/621 after Phase 3B; 524/524 at Phase 3A); the pause / resume / cancel / idempotency tests are unchanged |
| 3.17 | done | `0027_agent_roster` (applied to the real project) + the roster-aware pool; an empty roster keeps the legacy open pool (Q19); a delegation to a non-rostered Bot is refused with a run event |

| # | Task | Acceptance criterion | Test |
|---|---|---|---|
| 3.1 **[B][ADR §1]** | Central policy layer: `effectiveTools(child, parentCeiling, brief)` pure function | Ceiling = intersection; skills/briefs can only narrow (property: output ⊆ each input) | Unit: table-driven intersection cases; attempt to widen → rejected |
| 3.2 **[ADR §1]** | Engine of record: **only the supervisor graph delegates** — delegation = child `work_task` + child run created in the supervisor graph's `delegate`/`fan_out`. Groups and the agent graph never delegate | Links set on every delegated child: `work_tasks.parent_task_id` + `root_task_id` + `agent_runs.work_task_id` + `parent_run_id`; a group-lead turn creates **no** child task | Unit: supervisor fan-out fixture asserts four links; group fixture asserts zero child tasks; agent-graph fixture asserts zero |
| 3.3 | Structured brief builder (spec §4 fields + **ordered `stages[]`**, ADR §2) | Brief contains task id, parent id, objective, expected-output schema, selected memory refs, skills, allowed tools, criteria, workspace manifest, `stages` with `dependsOnStages` — **no** full transcript | Unit: golden brief snapshot; stage ordering asserted; assert no foreign-Bot memory in specialist brief (isolation) |
| 3.4 | **Permission ceiling enforced in `tool_gate`** | A child whose parent lacks tool X cannot call X even if its own config has it; gate logs the refusal | Unit: `toolsForStep`/gate test — child with broad config + narrow ceiling → X absent from offered tools and rejected if forced |
| 3.5 | Caps (**decided**, Q13): `max_delegation_depth` 2 · `max_children_per_task` 25 (total) · `max_parallel_children` 4 (also briefs per delegate call) · `max_revisions_per_task` 2 · plan ≤ 64 KB | Exceeding any cap fails fast with a run_event, not a hang; the old briefs ≤ 4 rule is now the **parallel** limit, not a total | Unit: depth-2 delegation refused at cap 1; total-children cap truncates; ≤ 4 briefs per delegate call; plan > 64 KB rejected at write |
| 3.6 | Lead manager operations: poll child status, read results, request revision (new run on the same task) | Revision increments `revision_count`, reuses task; `listChildRuns` shows attempts; task transition `failed → running` (or `awaiting_review → running`) goes through the single writer | Unit: revision flow fixture; reuse-on-resume still idempotent (`supervisor.ts:264-313` behavior preserved) |
| 3.7 | Aggregation + **the `verify` node** as the only verification step (ADR §3) | Parent task never completes while a child is `failed`/`running` unless criteria say optional; verification is **not** a delegated specialist (no brief slot spent on it) | Unit: merge/verify ordering test; delegate prompt contains no "Verification" specialist |
| 3.8 **[ADR §1]** | General chat: a delegating turn routes to the **supervisor graph** — not to `runGroup`; groups stay handoff-only; direct Bot chat unchanged | Unbound chat that delegates creates a supervisor run (task + run) on that thread; `runGroup` gains **no** delegation path; `private_ok` guards still fire | Unit: dispatch fixture — chat delegation → supervisor dispatch; group turn → no child task; `group.test.ts:184-188` stays green |
| 3.9 | `task-complete` message part + resume/reconnect handling | UI receives part with all four ids; re-fetching history renders the card once | Route/mobile test: parts round-trip; idempotent on transcript rewrite |
| 3.10 | `start_background_run` tool (declaration → gate → create task+run → "on it") **with task-level idempotency** | Tool creates durable work via existing `createRun` + `agentRunRequested`; no direct model-side side effects; a retry returns the **same** task, never a duplicate | Unit: tool declaration exists; execute path calls the service, not storage; two identical calls → one `work_tasks` row and the same id returned |
| 3.11 **[Q4 decided, amended Phase 3B]** | Approval mode vs ceiling separation: **every child runs in `deny`** (ADR §7 amended — the original split "user-initiated → `gate`, unattended → `deny`/`queue`" is withdrawn); the ceiling stays independent of mode | A child's sensitive call is recorded as a proposal and the child continues (never parks); the parent raises one batch approval; **unattended runs record `not_executed` — Q3, not built** (today an unattended run that raised a batch parks on it) | Unit: a delegated child's sensitive call → proposal, child runs to a terminal state with zero child approval rows (**done, 3B**); routine `deny`/`queue` finish without `awaiting_approval` caused by proposals (**Q3**) |
| 3.12 **[Q2 + ADR §8]** | Durable approval argument binding + **consume semantics** (`0026`: `args_digest`, `consumed_at`) | Approval for (run, tool, argsA) does **not** authorize (run, tool, argsB); legacy NULL-digest rows still resolve; the approval is **consumed after a successful `tool_exec`** (conditional `consumed_at` write), never before; retries are safe via `K = sha256(run_id \| tool_name \| args_digest)` | Unit: (a) two same-tool different-args calls → two approval rows; (b) NULL-digest fallback resolves; (c) **retry after successful exec but before the consume write → the tool executes once** (K dedupe) and the approval ends consumed exactly once; (d) retry after exec failure → re-exec allowed with the same K, no double-send; (e) a different child run cannot consume another child's approval |
| 3.13 | **[Q5]** Batch approval: one row per item, all items rendered | 10-item action → one batch whose items each carry their exact content | Unit: batch fixture (`buildBatchView`, `raiseApprovalBatch`), the batch endpoints, `approve-actions` parks once; the E2E round drives 10 proposals → one card (`batch-e2e.test.ts`). **The minimal batch card is built (follow-up step 4): one card per batch on the run screen, per-item approve/deny + approve-all with a count/recipient confirm. The global approvals inbox is Phase 6** |
| 3.14 **[ADR §4]** | Fan-out sizing (items → children): per-item when `N × S ≤ 25`, else batch `b = ceil(N / floor(25/S))`, waves of ≤ 4; briefs per delegate call ≤ 4 | 20 businesses × 2 stages → 20 batch children (b=2) in 3 waves/stage, total ≤ 25, parallel ≤ 4; per-item personalization preserved (each child returns an array of per-item results) | Unit: sizing function table (N = 1, 4, 5, 20, 40 × S = 1, 2, 3) → child count, wave count, per-item result shape; assert total ≤ 25 and ≤ 4 briefs per delegate call |
| 3.15 | **[Q7]** MCP late-round policy decision implemented | Chosen behavior (raise CORE set / configurable / route via child) covered by test | Unit: `toolsForStep` round ≥2 fixture for the chosen policy |
| 3.16 | Regression gate | Pause/resume/cancel/idempotency/crash-recovery unchanged | Existing suite + kill-mid-run resume test (spec §12) |
| 3.17 **[B][ADR §5]** | Migration `0027_agent_roster` + roster-aware specialist pool | Pool = roster rows; a supervisor with **no** roster rows keeps the legacy open pool until **Q19** is decided; delegation to a non-rostered Bot is refused | Unit: roster-empty → legacy pool; roster → exactly those Bots; refusal case with a run_event |

**Phase 3 exit:** parent/child tracking works, permission ceiling tested (spec §11).

---

## Phase 4 — Skills and routines

| # | Task | Acceptance criterion | Test |
|---|---|---|---|
| 4.1 **[B]** | Starter skill set (6 named in spec §6) as real skills: instructions, required/optional tools, input schema, output format, version, access | Each loads via `load_skill`; `agent_skills` attaches to Bots | Unit: skill-parse fixtures (`skill-parse.test.ts` style); load test |
| 4.2 | Skill narrowing invariant tests at Bot layer | A skill's `tools` can never widen ceiling/brief (reuse 3.1 property) | Unit: property test — loaded skill output ⊆ pre-load tool set |
| 4.3 | Server-side **capability and access** validation before accepting a delegation | Delegating to a Bot that lacks the brief's required skill/tool **or is outside the roster** is refused with a clear run_event | Unit: roster/capability-card fixture; refusal cases (capability **and** access) |
| 4.4 | Capability cards for the lead (role, skills, tool summary — no prompts) | Lead sees cards for **rostered** Bots only; full `system_prompt` never appears in the delegate prompt | Unit: delegate prompt snapshot — assert no system_prompt text and no non-rostered Bot names |
| 4.5 | **[?Q12]** Routine creates a `work_task` first (`0030`), then the run links to it | Routine fire → task → run chain visible in history; exactly-once preserved | `check-routines.ts` scenario 5 stays green + new task-link assertion |
| 4.6 | Routine approval inheritance end-to-end | `deny` runs never park; `queue` behavior per **Q3 decision** (documented, not silent) | Unit: mode matrix on routine-fired run incl. resume path (`execute.ts:110-122`) |
| 4.7 | **[?Q12]** Group-targeted routine (if approved) | Routine bound to group/lead runs the group graph; otherwise documented as not implemented | Route test or explicit "not implemented" doc row |
| 4.8 | Routine history/failure reporting surfaces task status | Three failures → auto-pause (existing) **and** task row shows `failed` with streak context | Unit: `handleRoutineOutcome` + task status assertion |
| 4.9 | Regression gate | Ordinary chat extraction, group runs, approvals unchanged | Full suite |

**Phase 4 exit:** routine creates work task and completes end to end (spec §11).

---

## Phase 5 — Workspaces: shared bucket, review, then abstraction/backends

| # | Task | Acceptance criterion | Test |
|---|---|---|---|
| 5.1 **[B]** | `0031_workspace`: private bucket + `workspace_files` + **select-only RLS** (DML revoked from `authenticated, anon`) + `notify pgrst` | Row + bucket policies exist; **cross-user object access denied**; **client writes denied** | Bucket isolation test (user A path vs user B) + **user-JWT client `update`/`delete` on `workspace_files` → `42501`** + SQL privilege assertion (`has_table_privilege('authenticated','workspace_files','UPDATE') = false`) |
| 5.2 | Quota + TTL: env-configured, enforced at write, purge job | Write over quota fails with clear error; expired `temp` object + row removed | Unit: quota fixture; purge fixture (clock-mocked) |
| 5.3 | `ws_write` / `ws_read` / `ws_list` declarations executed only by `tool_exec` with server-derived prefix | Model-supplied path cannot escape `{user}/{root}`; no storage credentials in tool output | Unit: path-traversal attempts (`../`, absolute, foreign user) rejected at gate/exec |
| 5.4 | Manifest-based handoffs/briefs | Handoff carries paths+schema+author, never bulk content | Unit: group handoff fixture — no file body in prompt |
| 5.5 | `private` inheritance + non-private member read denial | Non-private member cannot read private file; private member behavior per Q9 | Unit: access matrix (private flag × member privacy) |
| 5.6 | **[D3]** Approval route accepts + stores `edits`; review applies Keep/Discard | Per-file decisions from one Review Files approval applied atomically; unanswered 24 h → discard | Unit: edits validation (reject unknown file ids), TTL discard fixture |
| 5.7 | Run-end review flow: `pending_review → kept \| discarded`; `keep` is a gated sensitive action | Kept file moves to artifacts prefix only after approval | Unit: status transitions; ungated move rejected by policy |
| 5.8 | Routine (`deny`/`queue`) files land in review inbox, purged on expiry | No parked human wait *caused by files* (files don't block the run) | Unit: routine run finishes with `pending_review` files, no `awaiting_approval` from files |
| 5.9 | Backend abstraction: `filesystem` implemented on 7a; `WORKSPACE_BACKEND`/`BROWSER_BACKEND`/`SHELL_BACKEND` unset ⇒ disabled | With backends unset: tools **not offered**, UI shows "not configured"; Website Analysis degrades to `fetch_page` and states limits | Unit: tool list with unset env; UI state test; no invented UX findings in degraded output |
| 5.10 | Browser/shell **only if** a backend is actually configured | If configured: sandbox has no platform secrets, allowlisted network, tool runs only post-gate | Integration (opt-in) or documented "not implemented" |
| 5.11 | Isolation + crash tests | Cross-user isolation (DB + storage + workspace); kill mid-run → resume keeps files consistent | Spec §12 isolation matrix + resume test |

**Phase 5 exit:** isolation tests pass, disabled backends not offered (spec §11).

---

## Phase 6 — Frontend (Bot-centric, real data)

**Phase 6A (done):** the Bot-centric screens on **real reads** — the read routes, the Bot overview, the task history and detail, the global approvals inbox, the workspace files, the `task-complete` card and the honest degradation. The remaining Phase 6 scope (the browser / shell surfaces) is **not started** — it is Phase 6B, and it stops before Phase 7.

| # | Task | Acceptance criterion | Test |
|---|---|---|---|
| 6.1 **[B]** | Bot overview screen from real reads: current task + status, progress, active specialists, recent activity, pending approvals, completed tasks, generated files, memory, skills, routines | Zero placeholder data; every row traces to an API response | Component tests with fixture API; manual pass — **done (6A)** except **memory**: there is no Bot-scoped memory read path, so the section is **absent** rather than faked. One bounded read (`GET /api/agents/:id/overview`), polled 10 s while focused (30 s after an error) |
| 6.2 | Task history view **separate** from the Bot's conversation | Two distinct routes; conversation unaffected by history view | Navigation test + existing chat regression — **done (6A)**: `/agents/<id>/tasks` (the Bot's history) and `/work-tasks/<id>` (the detail) are separate routes; the productivity list (`/tasks`) is untouched and a source-level test proves neither screen touches the chat state |
| 6.3 | **[Q16]** Global approvals inbox (`GET /api/approvals`) | Pending approvals for all Bots visible and decidable from one place | Route + UI test; decision resumes run (existing `approval/decided`) — **done (6A)**: the inbox reads the grouped `GET /api/approvals/inbox` (one entry per batch, one per lone approval), decides through the **existing** routes (`POST /api/approvals/:id`, `POST /api/approvals/batch/:batchId`) and refetches after every decision; the More hub carries the badge count |
| 6.4 | **[D7]** Mobile chat keeps `message.run_id` | History mapping passes `run_id` through; "View task" links to the right run | Unit on mapper + manual deep-link — **done (6A)**: the mapper (`apps/mobile/src/lib/chat-mapper.ts`) keeps `run_id`; the card's **View task** opens the task detail (which opens the existing run timeline of the attempt) and **Open chat** opens the conversation |
| 6.5 | `task-complete` card rendering ("*<Bot> completed your task*" + Open chat) | Tap opens the conversation at the card | Component test — **done (6A)**: the card renders the Bot's name and the honest status (completed / failed / awaiting review), with **View task** + **Open chat**; the **latest attempt wins** per task, so a refetched history never shows the card twice |
| 6.6 | Workspace file review UI (per-file Keep/Discard from the approval `edits` payload) | Renders every file with path/author/size; submitting writes decisions | Component test with batch fixture — **done (5A card + 6A inbox)**: the per-file Keep/Discard decision is the existing **Review Files** batch card, now reachable from the global approvals inbox; Phase 6A adds the **files screen** (pending review + kept files, plain-text content, confirmed delete, the quota) |
| 6.7 | Disabled-backend honesty (spec §0.5) | Surfaces where browser/shell unavailable say so explicitly | UI state test — **done (6A)**: the workspace is off by default — the More hub hides the files entry and the screen says "The workspace is switched off" (never an empty list); a call the run only **recorded** is labelled "Recorded, not run" with its exact arguments; the browser/shell surfaces are Phase 6B |
| 6.8 | Design-system compliance | Uses existing tokens/components; unrelated screens untouched | Review + `npx expo lint`, `npx tsc --noEmit` — **done (6A)**: the existing design system only, **no new UI library**; the unrelated screens are untouched; `expo lint` 0 errors / 37 warnings (the baseline), `tsc --noEmit` clean for the API and the app |
| 6.9 | Realtime/polling decision **[?Q17]** | Documented approach; stale-status window bounded | Doc row + manual timing check — **decided (Q17 option c)**: **polling, not Realtime** — 10 s while focused, 30 s after a failed read, stopped on blur; the stale-status window is ≤ 10 s while a screen is open. The workspace flag and the hub badge re-read every 60 s |

**Phase 6 exit:** Bot-centric screens working against real data (spec §11) — **6A done; 6B (the browser / shell surfaces) not started.**

---

## Phase 7 — Hardening and full scenario

| # | Task | Acceptance criterion | Test |
|---|---|---|---|
| 7.1 **[B]** | Deterministic Bangalore suite: mock model + mock tools, primary + Research/Website Analysis/Outreach/Verification | Full flow (a) completes with no live web | `npm test` addition; CI-able |
| 7.2 | Spec §12 coverage matrix — each row has a passing test: parent/child links · independent Bot execution · memory isolation · **permission ceiling (child cannot exceed parent)** · approval argument binding · batch approval · pause/resume · retry idempotency · crash recovery · routine in deny/queue · cross-user isolation (DB/storage/workspace) · file review + TTL purge · private-file access denial · frontend updates | 100% of matrix green; any skipped row listed as not implemented | Suite + opt-in live smoke |
| 7.3 | Live smoke (opt-in, separate) | Manual script passes on configured providers | `scripts/` style, documented |
| 7.4 | Docs: update `AGENT_HARNESS.md`, `SYSTEM_ARCHITECTURE.md` (D1 cap=4), `DATABASE_SCHEMA.md` (D2 MCP tables), `API_SPEC.md` (D3), harness §7.1 (D8) | All 8 doc-vs-source rows from `assessment.md` §3 resolved or explicitly deferred | Doc review checklist |
| 7.5 | Configuration runbook | Every env var (`WORKSPACE_BACKEND`, `BROWSER_BACKEND`, `SHELL_BACKEND`, quota/TTL, caps) documented with "unset = disabled" | Runbook review |
| 7.6 | "Not implemented" register | Anything unfinished listed explicitly (spec §13) | Doc review |

**Phase 7 exit:** all tests above pass; docs match source (spec §11).

---

### Cross-phase invariants (re-test every phase)

1. `tool_gate` is never bypassed — every privileged call passes declaration → gate → exec.
2. Identity (`user/agent/run/workspace prefix`) always from server context.
3. Child effective tools ⊆ parent effective tools (3.1 property test stays green).
4. Approvals are server-verified; expired ⇒ deny.
5. `private_ok` boundaries hold (existing `group.test.ts:184-188` never regresses).
6. Idempotency: retries never double-start (`0021` unique index, routine `(routine_id, scheduled_for)`).
7. Nothing claims a backend/feature works unless its test passed.
