# Phase 1 — Open questions

Numbered decisions I cannot make alone. Each cross-references the Phase 1 document that depends on it and the source evidence that makes it a real choice, not a hypothetical. **Blocking phase** tells us when the answer must exist; questions not blocking Phase 2 can be answered during it.

Source verification behind every question is in `assessment.md`; architecture trade-offs in `proposed-architecture.md`; the delegation engine decision in `adr-delegation-engine.md`.

## Status board

| Q | Topic | Status |
|---|---|---|
| **Q1** | Engine of record for delegation | **Revised by ADR §1** — only the supervisor graph delegates. Needs ADR approval |
| **Q2** | Durable approval binding | **Extended by ADR §8** — digest + consume-after-exec + derived key `K` |
| **Q3** | Routine `queue` semantics | Open (blocks Phase 4) |
| **Q4** | Child approval mode | **DECIDED (addendum):** `gate` when user-initiated, `deny`/`queue` when unattended; surfacing in ADR §7 |
| **Q5** | Batch approval shape | **DECIDED (Phase 3B):** one approval row per item sharing a `batch_id`; batch-scoped decision endpoint with per-item decisions + approve-all |
| **Q6** | Memory extraction for durable runs | Open (Phase 3) |
| **Q7** | MCP tools after round 2 | **DECIDED (Phase 3C):** brief-driven, count-capped — the full set in rounds 0–1, then `CORE_TOOLS` plus the named+enabled+in-ceiling MCP tools, capped at 8 (hard max 12) |
| **Q8** | General chat routing | **Revised by ADR §1** — delegating chat turns use the supervisor graph, not `runGroup` |
| **Q9** | Non-private file reads across group members | Open (Phase 5) |
| **Q10** | Linking existing `tasks` / past runs to `work_tasks` | **DECIDED (addendum): no backfill** |
| **Q11** | Which memory scopes ship first | **DECIDED (addendum): `bot` + `task` together, with isolation-matrix tests** |
| **Q12** | Group-targeted routines | Open (Phase 4) |
| **Q13** | Cap defaults | **DECIDED (addendum):** depth 2 · children total 25 · parallel 4 · revisions 2 · plan ≤ 64 KB |
| **Q14** | Workspace retention / TTL / quota defaults | Open (Phase 5) |
| **Q15** | Routine review inbox marker column | Open (Phase 6 planning) |
| **Q16** | Global approvals inbox scope | Open (Phase 6) |
| **Q17** | Realtime vs polling | Open (Phase 6) |
| **Q18** | `work_tasks` visibility beyond RLS | **DECIDED (addendum):** lead reads descendants; child sees only its own task + brief |
| **Q19** | Roster default: open pool vs closed | Open (new, ADR §5) |
| **Q20** | Chat routing depth: explicit delegation vs automatic router | Open (new, ADR §1) |
| **Q21** | Tree-wide child budget (depth × per-parent cap) | Open (new, ADR §4) |

---

## Decisions recorded (Phase 1 addendum, 2026-11-27)

### Q10 — Linking existing `tasks` / past runs to `work_tasks` — **DECIDED: no backfill**

Existing runs stay task-less; no heuristic linking to `tasks.source_run_id`. Productivity `tasks` remain a separate feature. Applied in `data-model.md` §4.1 ("No backfill — confirmed (Q10)") and `migration-plan.md` Step 2. The optional `tasks.work_task_id` link stays deferred (nothing needs it yet).

### Q11 — Which memory scopes ship first — **DECIDED: `bot` and `task` together**

Both scope columns ship in `0025`, both retrieval paths ship in Phase 2, and the isolation-matrix tests cover them (checklist 2.3, 2.8). The schema already adds both; shipping retrieval for one and deferring the other would force a second RPC change later.

### Q13 — Cap defaults — **DECIDED**

| Cap | Value | Note |
|---|---|---|
| `max_delegation_depth` | **2** | root = depth 0; children may delegate once more |
| `max_children_per_task` | **25** | **total** children of one task, across all stages and waves |
| `max_parallel_children` | **4** | concurrent children — and the briefs-per-delegate-call limit (the old briefs ≤ 4 rule, `supervisor.ts:143`) |
| `max_revisions_per_task` | **2** | revisions per task |
| `plan` size | **≤ 64 KB** | validated at write (jsonb is unbounded otherwise — a real cost/DoS vector on the free tier) |

Applied in `data-model.md` §2, `proposed-architecture.md` §3 rule 4, ADR §4, checklist 3.5.

### Q18 — `work_tasks` visibility rules beyond RLS — **DECIDED**

- A **child** sees only its own task row and its own brief — never the parent, never siblings.
- A **lead** may read **descendant** task rows (traversal via `parent_task_id`).
- The **user** sees their own rows (RLS `user_id = auth.uid()`).
- Clients cannot write at all (select-only RLS — see `data-model.md` §2).

Applied in `data-model.md` §2 ownership rules and §6.4 actor table.

---

## Decisions recorded (Phase 3B, 2026-12-02)

### Q5 — Batch approval shape — **DECIDED**

**Context:** Spec §8 requires one approval for an N-item action, rendering every item's exact content (`execution-flow.md`, checklist 3.13). The original recommendation was one row with `args.items[]` and an atomic whole-batch decision in v1 (per-item reject deferred to a later refinement).

**Decision (as built in Phase 3B):**

- **One row per item**, all sharing a `batch_id` (`0028_approval_batches.sql`) — not one row with `args.items[]`. Each item keeps its own stored args and digest, so one item can be denied while another is approved, and every decision stays auditable on its own row.
- **One batch-scoped decision endpoint** (`POST /api/approvals/batch/:batchId`): per-item `decisions[]` plus an `all` shorthand. **Per-item reject ships in v1** (the recommendation had deferred it) — a mixed approve/deny decision is one atomic request.
- **The item list lives in the approval rows.** The card renders the stored rows and never re-derives them from run state; the round's proposals stay on `work_task.result.proposed_actions` as the source the rows were raised from.
- **Approve-all is confirmed, not assumed:** the client restates `{ count, distinctTargets }` and the server recomputes both from the stored rows — a mismatch is rejected (`400`). Flagged rows (the verifier's verdict, or a deterministic provenance flag) are excluded from approve-all; a provenance-flagged row stays individually decidable as the user's override.
- **Expiry = denial** per row (24 h TTL), and one expiry-sweep cron resumes a batch whose rows are all decided or expired.

**Still deferred:** the global approvals inbox and the Phase 6 review UI (Q16, task 5.6's `edits` payload) reuse this shape later; `edits` on the single-item route remains doc drift D3 — the batch route does not use `edits` either.

Applied in `0028_approval_batches.sql`, `0029_approval_flags.sql`, `lib/agent/approval-batch.ts`, `docs/bots/phase-3b-report.md`.

---

## Revised questions (ADR-driven)

### Q1 — Engine of record for delegation — **REVISED by ADR §1**

The original option A ("delegation happens from the lead path") was ambiguous: only the **supervisor graph** delegates today. The ADR resolves it:

- **Only the supervisor graph creates child work tasks** (`delegate` → `fan_out` → `verify` → `merge`, `supervisor.ts:484-492`). Groups are conversational handoff and never delegate; the agent graph (solo, group-member, child Bot) never delegates.
- The central ceiling (`child ∩ parent ∩ brief`) is enforced in **every** graph's `tool_gate` regardless of who delegates.
- Rejected: delegation in `runGroup` (second engine, different idempotency semantics); a fourth graph (duplicative orchestrator).
- ADR also fixes: stage-by-stage fan-out (§2), verification = the `verify` node (§3), batching math (§4), the roster (§5), `is_supervisor` semantics (§6), child approval surfacing (§7).

**Status:** needs explicit ADR approval before Phase 3 tasks 3.2/3.8/3.14 start.

### Q8 — General chat routing — **REVISED by ADR §1**

The original option A (general chat = ephemeral group led by the supervisor) was incoherent: a group lead only hands off (`group.ts:43`) and cannot create child work tasks, so `runGroup` would give general chat **no** delegation path.

**Revised options:**
- **A (chosen):** a general-chat turn that delegates routes to the **supervisor graph** directly (task + supervisor run on that thread); groups stay handoff-only; the chat surface keeps streaming for ordinary conversation.
- **B:** every unbound chat turn executes on the supervisor graph — truest to spec §4 but turns "hi" into ≥2 LLM round-trips and loses token streaming (the chat route is a streaming AI-SDK path that never creates runs today, `chat/route.ts:102-137,370-376`).
- **C:** defer general-chat delegation entirely — simplest, leaves spec §4 unimplemented.

**Status:** needs explicit ADR approval; the *depth* of automatic routing is **Q20**.

### Q2 — Durable approval binding — **EXTENDED by ADR §8**

Still open on the **mechanism** (digest column vs. reusing `chat_approval_grants`), but the addendum settles the **consume semantics**, which is now specified:

- Approval is **consumed after a successful `tool_exec`** (conditional `consumed_at` write), never before — consuming at the gate makes an Inngest retry re-park the run for a human.
- Retry safety comes from a **derived idempotency key** `K = sha256(run_id | tool_name | args_digest)`: internal writes use natural keys, external sends pass `K` to the provider.
- Gate + exec are separate graph nodes, so the checkpoint commits the gate before exec runs; a retried step re-enters at exec, not at the gate.
- Retry tests added to checklist 3.12 (exec-success-then-crash replay; exec-failure retry; cross-child non-consumption).

**Status:** mechanism still open (recommendation: option A — nullable `args_digest` + legacy fallback until the 24 h TTL drains); see the original options below.

### Original Q2 options (mechanism)

- **A (recommended):** Add nullable `args_digest` to `approvals`, extend the lookup to `(run_id, tool_name, args_digest)`, keep a legacy fallback for `NULL` digests until the 24 h TTL drains them (`approvals.ts:74`). Reuses the proven chat pattern; no third mechanism.
- **B:** Reuse the `chat_approval_grants` table for durable runs too — one table, but different lifecycle (HMAC-bound, thread-scoped, single-use) would need loosening; risk of breaking the chat path.
- **C:** Do nothing — rejected: violates the spec's approval contract and becomes critical once batch/multi-item actions ship (risk R-1).

---

## Still open

### Q3 — Routine `queue` semantics: park, or degrade?
**Context:** Spec §8 says a routine in `queue` mode should let the run continue and handle approval later. Today `queue` maps to `gate` (`scheduler.ts:208`): a sensitive call parks the run as `awaiting_approval`, and because `LIVE_RUN_STATUSES` includes that status (`scheduler.ts:33`), every later occurrence is skipped until a human decides or the 24 h TTL expires (treated as deny, `graph.ts:537-544`). Gap 6 / risk R-3.
**Options:**
- **A:** Keep parking, but stop counting `awaiting_approval` as live for overlap purposes so new occurrences still fire (parked run waits, schedule keeps moving).
- **B (spec-literal):** `queue` = never park: skip the sensitive call, record it in the outcome ("3 items skipped, need approval"), continue the run; pending items go to an approvals inbox.
- **C:** Keep today's behavior and correct the spec — unattended routines silently stall; probably unacceptable.
**Recommendation:** B, with A as fallback if B is too large for Phase 4.
**Blocking:** Phase 4 (task 4.6) — but decide before Phase 3 designs batch approvals, since the two interact.

### Q5 — Batch approval shape
**Context:** Spec §8 requires one approval for an N-item action, rendering every item's exact content (`execution-flow.md`, checklist 3.13). No `edits` support exists on the route today (doc drift D3: `API_SPEC.md:170` vs `approvals/[id]/route.ts:17-26`).
**Decision:** see **Q5 — DECIDED (Phase 3B)** above.
**Blocking:** Phase 3 (task 3.13) and Phase 5 review (task 5.6, which reuses `edits`) — the batch shape is decided; the review inbox reuses it later.

### Q6 — Memory extraction for durable runs
**Context:** Extraction fires only on `chat/completed` (`functions.ts:63-73`), sent by ordinary chat (`chat/route.ts:370-376`) and routine outcomes (`scheduler.ts:338-344`) — durable Task Mode runs never extract memories, so a Bot cannot learn from its own work (gap 4).
**Options:**
- **A:** Emit a `chat/completed`-equivalent at durable-run completion (routine path already proves the pattern) — Bot/task-scope rows via the new scope columns.
- **B:** Keep extraction chat-only; Bots learn only through explicit `save_memory` / promotion — conservative, less autonomous.
- **C:** Extract during the run (mid-run) — rejected: cost, instability, and tool output must not become permanent facts (proposed architecture §5).
**Recommendation:** A at run completion, scoped `bot`/`task`, with promotion to `user` still explicit.
**Blocking:** Phase 2 schema is scope-ready either way (task 2.3); the trigger itself is Phase 3.

### Q7 — MCP tools after round 2 (late-round cutoff) — **DECIDED (Phase 3C): brief-driven, count-capped**

**Context:** `toolsForStep` offers the full set only in rounds 0–1 of each step; from round 2 only `CORE_TOOLS` = `web_search, fetch_page, search_notes, read_note, load_skill` (`graph.ts:121,133-166`) — all MCP, group, task and calendar tools disappear mid-step. Probably an accidental consequence of the original design, but it bounds long tool chains.
**Options:**
- **A:** Add MCP tools to the late-round set when the Bot's brief/skills name them (bounded by count).
- **B:** Keep cutoff but raise `MAX_TOOL_ROUNDS_PER_STEP` — more rounds, more tokens, same cliff.
- **C:** Keep as-is and document — a Bot delegated an MCP-heavy task fails after round 2 with no clear reason.
**Decision:** A, count-capped, on by default. From round 2 on, a late-round MCP tool is offered only when **all** of these hold: it is named in the task brief's `allowed_tools` (a delegated child) or in the agent's own enabled MCP set (not delegated), it passes the delegation ceiling, it is enabled for the agent, and it is not blocked by any permission. The late-round set is capped at **8** tools by default (`MCP_LATE_ROUND_CAP`), with a hard maximum of 12; the cap truncates deterministically in the MCP runtime's own order (`loadAgentMcpTools` sorts the no-approval tools first, then by `serverSlug:name`) and then by the brief's order. A skill may only **narrow** the set — it can never add a tool the brief did not allow. The final round of a step offers no tools at all. Group tools remain always-on.
**Also decided here:** `max_tool_rounds` was in the brief but never enforced end-to-end (the graph always used `MAX_TOOL_ROUNDS_PER_STEP = 4`); it is now plumbed through `runPolicy` into the graph, so a brief can shorten a step's tool rounds.
**Blocking:** closed — Phase 3C, Part B.

### Q9 — Non-private file reads across group members
**Context:** `workspace_files.private` mirrors `private_ok` intent (data-model §3), but storage bucket RLS is strictly per-user (`foldername[1] = auth.uid()`, `0002:81-89`) — a group member Bot cannot read another member's non-private object through RLS at all.
**Options:**
- **A (recommended):** All object reads go through a definer-signed server path (`ws_read` in `tool_exec`) that checks row-level membership + `private` flag; bucket RLS stays strict. RLS protects users; the service enforces Bot/group rules.
- **B:** Shareable-prefix bucket policies (path prefix per group) — pushes group logic into storage policies, hard to audit, easy to get wrong (risk: silent cross-exposure).
- **C:** No cross-member file reads in v1 — handoffs carry manifests only, each Bot writes to its own subtree; simplest, may block collaborative pipelines.
**Blocking:** Phase 5 (tasks 5.3–5.5).

### Q12 — Group-targeted routines
**Context:** Spec §9 says a routine may target "a group/lead Bot", but `routines` has no group target (doc drift D6; `0017:19-39` has `agent_id` nullable, no `group_id`).
**Options:** (a) add nullable `routines.group_id` in Phase 4 and fire the group graph; (b) approximate: routine targets the group's lead agent — no schema change, but the run is a solo run, not a group run; (c) document as not implemented for now.
**Recommendation:** decide by evidence: if any real workflow needs a *group* run on a schedule, (a); otherwise (b) with an explicit note.
**Blocking:** Phase 4 (tasks 4.5, 4.7).

### Q14 — Workspace retention, TTL and quota defaults
**Context:** Supabase Free: 1 GB file storage, 50 MB max upload, 5 GB egress (assessment #15 / R-4). `attachments` today allows 20 MB per file (`upload/route.ts:7`). The workspace needs `WORKSPACE_TTL_HOURS`, `WORKSPACE_USER_QUOTA_BYTES`, per-file max, and what happens to `kept` artifacts (forever? separate quota?).
**Open:** Is there a per-run quota too? Do `kept` files count against the same quota as `.temp`? Should `deliverable` files get a longer TTL than scratch?
**Recommendation:** defaults chosen in Phase 5 design against measured free-tier headroom; scratch (`.temp`) short (e.g. 72 h), kept artifacts longer (e.g. 30 d) with an explicit "storage full" UI state — exact numbers before Step 7 migration.
**Blocking:** Phase 5 (tasks 5.2, 5.7).

### Q15 — Routine review inbox: needs a marker column?
**Context:** Routine-created files in `pending_review` need a place to surface ("review inbox") after the run ends. If a query "my pending_review files" suffices, no schema change; if the inbox must independently track routine context, a marker may be needed (migration-plan Step 9 mentions this).
**Recommendation:** start with a query over `workspace_files` (`status='pending_review'`) — defer any `0033_*` migration until proven necessary.
**Blocking:** Phase 6 planning (before migration-plan Step 9 is either executed or cancelled).

### Q16 — Global approvals inbox scope
**Context:** `GET /api/approvals?status=pending` already returns the user's pending approvals across runs (`approvals/route.ts:8-15`); mobile decides them one at a time (`lib/agents.ts:144-151`). The Bot-centric frontend wants one inbox across all Bots.
**Open:** Does it show group/child approvals too (today `listPendingByRunTree` covers one run tree, `approvals.ts:149-167`)? Sort/filter by Bot, age, TTL urgency? Does batch approval (Q5) change the row rendering?
**Recommendation:** v1 = the existing pending list + Bot/run context joined from `agent_runs`, TTL countdown; batch rendering follows Q5. Parallel children's approvals land here automatically (ADR §7).
**Blocking:** Phase 6 (task 6.3).

### Q17 — Realtime vs polling for run/approval status
**Context:** The mobile app uses no Supabase realtime/channel subscriptions today (frontend audit); run and approval status updates arrive via push notifications + manual refetch. Bot overview screens (task status, active specialists, approvals) need bounded staleness.
**Options:** (a) Supabase Realtime on `agent_runs`/`approvals` (RLS-filtered) — more moving parts, native to the stack; (b) keep polling with an explicit refresh interval + optimistic UI; (c) hybrid: push on transitions (exists today) + poll while a screen is focused.
**Recommendation:** (c) for v1 — least new infrastructure; revisit if the Bot overview feels stale.
**Blocking:** Phase 6 (task 6.9).

---

## New questions from the ADR

### Q19 — Roster default: open pool or closed?
**Context:** ADR §5 adds `agent_roster` (lead → specialist access). A supervisor with **no** roster rows keeps today's behavior (all non-supervisor agents, `supervisor.ts:498-505`); adding any row makes the pool restricted.
**Options:**
- **A (recommended, transitional):** no rows = open pool (Phase 4); Phase 6 adds roster management and flips the default to closed.
- **B:** default-closed from the start — a supervisor with no roster cannot delegate at all; safer, but breaks the current behavior the moment the table lands and needs roster UI in the same release.
- **C:** default-closed but with a server-side fallback to the open pool and a visible warning per delegation — mixed semantics, easy to misread.
**Blocking:** Phase 3 (task 3.17) — the migration can ship either way; the *runtime* rule needs deciding before the roster-aware pool lands.

### Q20 — Chat routing depth: explicit delegation vs automatic router
**Context:** ADR §1 chooses "a delegating chat turn routes to the supervisor graph" but leaves *how* a turn is judged delegating open. Today ordinary chat never creates runs (`chat/route.ts:370-376`).
**Options:**
- **A (recommended, Phase 3):** explicit — the user asks for background work, or the model proposes it via `start_background_run`; the chat stays streaming otherwise.
- **B (Phase 6+):** automatic — every unbound turn gets a cheap router decision (fast model or rule) before answering; delegates via the supervisor graph, answers inline otherwise.
- **C:** both, user-toggleable per thread.
**Blocking:** Phase 3 (chat delegation path) for A; Phase 6 for B. This is a scope question, not an engine question — the supervisor graph remains the only delegation engine either way.

### Q21 — Tree-wide child budget
**Context:** `max_children_per_task` = 25 is **per parent** (decided, Q13). With `max_delegation_depth` = 2, a child that itself delegates can theoretically reach 25 × 25 = 625 leaf tasks.
**Options:**
- **A (recommended):** keep per-parent only, and rely on the ceiling + `max_parallel_children` + a wall-clock budget per run to bound reality; document the theoretical maximum.
- **B:** add a tree-wide budget (e.g. 100 tasks per root) enforced by the lead before launching a child.
- **C:** make `max_children_per_task` a tree-wide counter instead of per-parent — simplest, but punishes a lead that legitimately fans out at several levels.
**Blocking:** Phase 3 (task 3.5) — can ship A and tighten later.

---

## Frontend gaps found in review (informational, mostly not blocking)

These came from the frontend surfaces audit; fixes are scheduled, not questions — listed so nothing is silently forgotten:

1. **Mobile chat drops `message.run_id`** when mapping history (`chat.tsx:329-333`) although the API returns it (`chat/persist.ts:172`); the client TODO at `chat.tsx:281-282` is stale. Fix = checklist 6.4 (doc drift D7).
2. **Approvals UI exists** in `run.tsx:117-357` and `message-bubble.tsx:272-671` but only for the current run's tree; the global inbox (Q16) is new.
3. **No `edits` anywhere in the mobile client** — consistent with the API (D3); both land together in Phase 5/6.
4. **No realtime subscriptions** — see Q17.
5. **Bot detail screen** (`agents/[id].tsx`) already renders routines/skills/sections from real data — the Phase 6 Bot overview extends this screen rather than replacing it.

## Summary: what is still needed from you before Phase 2

Phase 2 blockers are now **resolved** by your addendum (Q10, Q11, Q13, Q18) plus the Phase 2 schema as written in `data-model.md` §2 / `migration-plan.md` Steps 1–3.

Still worth a nod before Phase 2 starts (all cheap, all documented defaults):
- **Q19** (roster default) — Phase 3, but the table ships in Phase 3 migration `0027`.
- **Q21** (tree-wide budget) — Phase 3 task 3.5.
- **Q20** (chat routing depth) — Phase 3 scope.
- **Q3** (routine `queue`) before Phase 4; **Q5** (batch shape) before batch UI.

Before Phase 3 starts: **ADR approval** (Q1/Q8 as revised), **Q2** mechanism, **Q4** (already decided — confirm the ADR's surfacing rule), **Q6**, **Q7**.
