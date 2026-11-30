# ADR — Delegation engine

**Status:** Proposed (Phase 1 addendum) — requires explicit approval; Phase 3 tasks 3.2/3.8/3.14 wait on it.
**Supersedes:** Q1 and Q8 as originally drafted in `open-questions.md` (both are revised here; numbers kept).
**Date:** 2026-11-27 · Source: `docs/prompts/BOT_MASTER_SPEC.md`, verified against `apps/api/lib/agent/*`.

## Context

Today only the **supervisor graph** delegates (`delegate → fan_out → verify → merge`, `supervisor.ts:484-492`). The group graph only hands off between members; the agent graph never creates child runs. Meanwhile the Phase 1 drafts said delegation happens "from the lead path" (Q1 option A) and that general chat becomes "an ephemeral group whose lead is the supervisor" (Q8 option A). Both are incoherent against source:

1. A **group lead cannot create child work tasks** — `runGroup`'s lead is a conversational router (`group.ts:43`), so routing general chat through `runGroup` would give chat *no* path to delegation.
2. The Bangalore scenario has **dependent stages** (Outreach needs Research + Website Analysis outputs), but `fan_out` is one parallel loop (`supervisor.ts:259-383`), and my flow (a) put all four specialists in it — including a "Verification" specialist that logically cannot verify siblings whose outputs do not exist yet.
3. `loadSpecialists` loads **every** non-supervisor agent, oldest first, limit 6 (`supervisor.ts:498-505`) — no access control, contradicting the requirement "agents it has access to".
4. The brief cap is `min(4, specialists)` (`supervisor.ts:143`), which caps a *total*, while the new caps split total (25) from parallel (4).

## Decision

**The supervisor graph is the single delegation engine.** Delegation = creating a child `work_task` + child run, and it may happen only in the supervisor graph's `delegate`/`fan_out` nodes. Groups remain conversational handoff infrastructure and never delegate. The agent graph (solo runs, group-member turns, child Bots) never delegates. The central policy ceiling (`child ∩ parent ∩ brief`) is enforced in every graph's `tool_gate` regardless.

Everything below follows from that sentence.

---

## 1. Where delegation lives — and what general chat does (revises Q1 + Q8)

**Decision: general-chat turns that delegate route to the supervisor graph directly. Groups stay handoff-only.**

| Path | Engine | Delegates? |
|---|---|---|
| Unbound general chat (no Bot bound to the thread) | streaming chat today; a delegating turn starts a **supervisor run** on that thread | yes — via supervisor graph only |
| Direct chat with a specific Bot (ordinary chat stream) | AI-SDK chat route | no (unchanged) |
| Task Mode (`POST /api/agents/run`) | supervisor graph if `is_supervisor`, else agent/group per `dispatch.ts:11-21` | same as today |
| Group conversation | `runGroup` | **no** — handoff only |
| Child Bot run | agent graph | no (depth cap) |

Evaluation of the two alternatives:

- **A — every unbound chat turn executes on the supervisor graph.** Truest to BOT_MASTER_SPEC §4 ("general chat is routed by the supervisor") and one engine end-to-end. Cost: ordinary chat today is a token-streaming AI-SDK route that never creates runs (`chat/route.ts:102-137,370-376`); the supervisor graph is a multi-call act loop (delegate → children → verify → merge), so even "hi" would pay ≥2 LLM round-trips and lose token streaming. Heavy.
- **B — chat keeps streaming; turns that delegate start a supervisor run (recommended).** The chat route gains a routing decision (cheap router or model tool proposal): delegate ⇒ create task + supervisor run via existing `createRun` + `agentRunRequested`, reply streams "on it", completion posts the `task-complete` card; answer inline ⇒ today's stream. **The invariant that matters is engine-of-record, not who calls it:** only the supervisor graph ever creates child work tasks, whether the turn came from chat or Task Mode. Groups never gain a delegate tool.

**Chosen: B**, staged: Phase 3 ships explicit delegation from chat (the `start_background_run` tool + Task Mode); the automatic router for *every* unbound turn is Phase 6+ (recorded as **Q20** — scope question, not an engine question).

`runGroup` is deliberately not given child-task creation: that would be a second delegation path with different idempotency/ceiling semantics — exactly the divergence the spec forbids.

## 2. Dependent stages: stage-by-stage fan-out (not a DAG)

**Decision: ordered stages; parallel waves within a stage; stage k+1 starts only when every child of stage ≤ k is terminal.**

- The structured brief gains `stages: [{ name, dependsOnStages: number[] }]`. Each child run/task carries `work_tasks.stage smallint`.
- The lead's `fan_out` launches **one stage at a time**. Within a stage: waves of ≤ `max_parallel_children` (4). A wave = one delegate call carrying ≤ 4 briefs — this is what the existing `normalizeBriefs` cap of 4 (`supervisor.ts:114-143`) becomes (per the Q13 decision: briefs ≤ 4 = *parallel* limit, not a total).
- Children of stage k+1 receive stage-k outputs as **structured summaries in their brief** (result jsonb excerpts), never full transcripts (spec §4).
- `work_tasks.depends_on uuid[]` records the rare *cross-task* dependency (a child needing one specific earlier child's artifact). The lead checks it before launching that child. **There is no dependency scheduler**: no cron, no trigger, no DB-side DAG engine — that would be a second scheduler, explicitly out of scope.

**Why not a general DAG:** `fan_out` resume idempotency is index-based — children are reused by index on re-entry after pause/resume (`supervisor.ts:264-313`). Stage×position indexing preserves that (**D-D**: child index = `stage * B + position`, where `B` = the number of children in that stage — *not* the parallel limit `P`; `B` is the stage's child count, which depends on the batching math of §4). A DAG needs topological resume state, new merge semantics, and cycle detection — machinery with no current requirement beyond one linear chain (Research/WA → Outreach).

Bangalore shape: **stage 0** = Research + Website Analysis (parallel, 2 children), **stage 1** = Outreach (depends on stage 0), verify node after all stages.

## 3. Verification: the `verify` node, not a specialist

**Decision: verification is the supervisor graph's `verify` node only** (`supervisor.ts:390-434`).

Reasons:
1. **Position.** `verify` runs *after* all children complete. A "Verification" specialist placed in the `fan_out` loop runs *in parallel* with its siblings and only sees its own brief — it cannot verify results that do not exist yet. (A stage-2 Verification child could see stage-1 outputs, but then it duplicates `verify`.)
2. **Independence.** `verify` deliberately uses a **cross-provider** model (`supervisor.ts:390-434`); a Verification specialist runs on whatever model it is configured with and is merged by the same lead — weaker and cheaper-looking than it is.
3. **Cost.** It already exists. Removing it removes working machinery; removing the specialist changes no schema or tool.

**Spec disagreement to resolve (needs your approval per repo rules):** BOT_MASTER_SPEC §12 line 136 enumerates the deterministic suite as "primary plus Research, Website Analysis, Outreach, **Verification**". The ADR interprets that "Verification" as the `verify` step of the suite, not a fifth delegated specialist, and proposes amending the line to: *"…primary plus Research, Website Analysis, Outreach, with the independent verify step."* Flow (a) in `execution-flow.md` is updated accordingly (specialists: Research, Website Analysis, Outreach).

## 4. Per-item fan-out for 20 businesses — batching math

Caps (per Q13 decision): `max_children_per_task` **T = 25** (total direct children of one task, across all stages), `max_parallel_children` **P = 4** (also the briefs-per-delegate-call cap), `max_delegation_depth` = 2.

Given N items and S stages:

```
if N × S ≤ T:            per-item children — each stage gets N children
                         waves per stage = ceil(N / P)
else:                    B_max = floor(T / S)          // children budget per stage
                         b      = ceil(N / B_max)        // items per batch-child
                         B      = ceil(N / b)            // children per stage (S × B ≤ T)
                         waves per stage = ceil(B / P)
```

**Bangalore (N=20, S=2):** 20×2 = 40 > 25 → `B_max = 12`, `b = 2`, `B = 10` → 10 batch-children per stage, 20 total, 3 waves of ≤4 per stage. Each batch-child handles 2 businesses and returns a **per-item array** (the brief's `expected_output_schema` is per-item, so personalization is preserved). With S=1 and N=4 or fewer, true per-item fan-out (one child per business) is used.

Rule of thumb stated in the brief: *per-item when it fits the total budget; otherwise batch — never exceed T, never run more than P in parallel.*

**Note (new Q21):** T is **per parent**. With `max_delegation_depth = 2`, a child that itself delegates can theoretically reach 25×25 leaf tasks. If that is unacceptable we need a tree-wide budget — open question Q21.

## 5. Delegation roster (new table, justified)

**Decision: new join table `agent_roster (owner_agent_id, agent_id, created_at)`.** The lead's specialist pool = roster rows for `owner_agent_id`, excluding supervisors and deleted Bots (replacing the "all non-supervisor, limit 6" load at `supervisor.ts:498-505`).

**Why not reuse `group_members`:** `group_members` binds agents to a **conversation** — `role = 'lead'` with a one-lead unique index (`0018:62-63`), group-scoped RLS with membership checks (`0018:296-371`), and `replace_group_members` semantics (`0018:392`). Reusing it would require a fake group per supervisor, conflate "who can this Bot talk to" with "who can this Bot delegate to", and make handoff permissions silently change delegation permissions. The roster is a **capability relation**, not a conversation.

**Transitional default (your call — Q19):** a supervisor with **no roster rows = open pool** (today's behavior; nothing breaks on migration). Adding any row flips it to restricted. The alternative, default-closed, is safer but changes behavior the moment Phase 4 ships and needs a UI for roster management in the same release. Recommended: default-open in Phase 4, default-closed candidate for Phase 6 once roster UI exists.

Checklist 4.3/4.4 gain roster validation: delegation to a Bot outside the roster is refused with a run_event (access), separately from missing skill/tool (capability).

## 6. What `agents.is_supervisor` becomes

**Decision: keep the boolean. No schema change.**

- Semantics: *"this Bot is a lead — it may delegate."* It is read at dispatch (`execute.ts:36-52`) and excluded from every specialist pool (`supervisor.ts:503`), so leads can never be children — nesting is already blocked.
- **Several primary Bots already work today:** dispatch is per-run (each run reads its own agent's flag), so two supervisors both run their own runs; each thread binds to one. What does *not* exist is UI/config to present "primary Bots" — Phase 6 material.
- Rejected: an enum role (`lead | specialist | member`) — every query touching `is_supervisor` changes, and it buys nothing the boolean lacks. Rejected: a per-thread "lead" column — thread-level leadership is already implied by which agent a run was created with.

## 7. Child approval mode and how approvals surface (Q4)

**Decision (amended, Phase 3B): children always run in `deny` mode — no exceptions.** The original mode split — children of a *user-initiated* run defaulting to `gate`, children of an *unattended* run inheriting `deny`/`queue` — is **withdrawn**: a delegated child never parks on a human, whatever the parent's mode. Its sensitive call is recorded as a proposal (D-B below) and the child continues to a terminal state. The **ceiling is independent of mode**: the ceiling decides whether a tool may ever run; `deny` decides that an allowed-but-sensitive call in a child becomes a proposal instead of an execution.

**Phase 2 decision (D-B) — children never execute sensitive external actions.** A child run that wants to run a sensitive external tool does **not** run it: it returns a `proposed_action` (`tool`, `args`, `args_digest`, `rationale`). The parent (lead) collects the proposals of the round, raises **one** batch approval for them, and executes the approved calls itself. A child therefore never holds an approval of its own, and the approval a human sees belongs to the parent run.

**Surfacing: one batch on the parent, never a child's own approval.**

1. A child never becomes `awaiting_approval`: its sensitive calls become proposals and it runs to a terminal state, carrying `proposed_actions` in `work_task.result`.
2. The parent raises one approval row **per proposal** (digest-bound, Phase 2 semantics), all sharing a `batch_id`, and parks **once** — a single interrupt for the whole batch.
3. The batch lands in the user-wide inbox (`GET /api/approvals?status=pending`, Q16). Every item is individually decidable (`approve | deny`, plus an "all" shorthand); an unknown or foreign item id rejects the whole request.
4. On decision the parent executes the approved proposals itself, in proposal order, through the normal `tool_gate → tool_exec` path — §8's consume-after-exec and `K` de-duplication unchanged, keyed per `args_digest`, so one approval never authorizes another.
5. Siblings already running keep running (`Promise.allSettled`) until they finish; since no child ever waits on a decision, one decision never unblocks or blocks a sibling.

## 8. Approval consumption point (Q2 addendum)

**Decision: consume *after* successful `tool_exec`; make retries safe with a derived idempotency key — not by the approval row.**

> **Phase 2 (D-A):** this decision — the argument binding (`args_digest`), the `consumed_at` marker and the `K` de-duplication — is **built in Phase 2** (migration `0026_approvals_args_digest.sql`), not Phase 3. The Phase 3 work is the roster and the graph wiring.

- **Key:** `K = sha256(run_id | tool_name | args_digest)` — server-derived; the model never supplies it.
- **Gate:** reads approval status only (approve → proceed, deny/expired → refuse). It does **not** mutate `consumed_at`.
- **Exec:** runs with `K` in context. On success, atomically `UPDATE approvals SET consumed_at = now() WHERE id = ? AND consumed_at IS NULL` — audit + one-decision-one-use for UI. A conditional update makes the post-exec write itself idempotent across retries.
- **Why not consume at the gate:** an Inngest retry of a step whose gate already consumed would find no usable approval and re-park for a human — a retry loop punishing the user for infrastructure flakiness.
- **Why post-consume alone is not enough:** crash between successful exec and the `consumed_at` write leaves the approval unconsumed; a retry would re-exec → double-send. Closed by the key:
  - *LangGraph layer:* gate and exec are separate nodes; the checkpoint commits the gate before exec runs, so a retried step re-enters at exec, not at the gate.
  - *Internal tools:* natural idempotency — `write_note` is path-keyed, `delete_*` no-ops on repeat, `update_*` upsert; creation-shaped sensitive tools dedupe on `K` (unique index where a new row would be created).
  - *External side effects (future send/pay tools):* pass `K` as the provider idempotency key.
  - *If exec throws:* approval stays unconsumed — the human decision (same digest) remains valid; re-exec uses the same `K`, so the retry cannot double-send.

Retry tests added to checklist 3.12 (exec-success-then-crash replay; exec-failure retry).

---

## Consequences

- **Updated by this ADR:** Q1, Q8, Q4 text in `open-questions.md`; flow (a) in `execution-flow.md` (stages, waves, verify node, no Verification specialist); checklist 3.2, 3.8, 3.14 (and 4.3/4.4 roster, 3.12 retry); `proposed-architecture.md` §1/§3/§4 pointers.
- **Phase 2 decisions taken after this ADR was written:**
  - **D-A** — the approval argument binding moves into Phase 2 (`0026`): `args_digest`, `consumed_at`, the digest-bound lookup and the `K` de-duplication are built now (see §8).
  - **D-B** — children never execute sensitive external actions; they return `proposed_actions` and the parent raises one batch approval and executes (see §7).
  - **D-C** — **no `routines.group_id`**: a routine targets a Bot; Phase 4 creates one `work_task` per fire.
  - **D-D** — the fan-out child index is `stage * B + position` (`B` = children per stage) (see §2).
  - **D-E** — `work_tasks.idempotency_key = sha256(user_id | agent_id | thread_id | client_request_id)`; `client_request_id` is caller-supplied (a fresh uuid when absent) and **never** derived from the goal text.
  - **D-F** — `work_tasks.status` gains `skipped` (terminal): the lead may skip a task that is still `pending`.
- **New schema touched (Phase 2/3, documented not built):** `agent_roster` (justified §5), `work_tasks.stage`, `work_tasks.depends_on` (§2).
- **New open questions:** Q19 (roster default-open vs default-closed), Q20 (automatic chat routing scope), Q21 (tree-wide child budget).
- **Spec edit proposed:** BOT_MASTER_SPEC §12 line 136 wording (§3 above) — needs your sign-off before the spec file is touched.

## Alternatives rejected

1. **Delegation in the group graph** (`runGroup` gains child creation) — second engine, second idempotency model; group lead has no verify/merge. Rejected.
2. **General DAG scheduler with `depends_on` evaluation in the DB** — new scheduler; violates "no second scheduler". Rejected.
3. **Verification as a stage-2 specialist** — duplicates `verify`, loses cross-provider independence, burns a brief slot. Rejected.
4. **Reuse `group_members` as the roster** — conflates conversation membership with delegation access (§5). Rejected.
5. **Consume approval before exec** — retry re-parks the run (§8). Rejected.
6. **Enum role instead of `is_supervisor`** — churn, no gain (§6). Rejected.
