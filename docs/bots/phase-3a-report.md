# Phase 3A — Delegation engine + work-task wiring — report

**Branch:** `phase-3a` (from `phase-2`) · **Date:** 2026-11-28 · **Status:** complete, suite green, **stopped before Phase 3B**.

Phase 3A turns the supervisor graph into a **delegation engine**: every delegated child is a real `work_tasks` row + a real `agent_runs` row, the stages run one after another, the child is bounded by a permission ceiling and by caps, and the root task's outcome is a server-side decision.

---

## 1. What shipped

| # | Item | Where | State |
|---|---|---|---|
| 1 | The central permission policy (`effectiveTools`, `briefCeiling`, the ceiling helpers) | `apps/api/lib/policy/tools.ts` | done |
| 2 | The run → work-task wiring (`agent_runs.work_task_id`, the status→task sync, the cancel cascade, the resume reconcile, `GET /api/runs?task_id=`) | `apps/api/lib/agent/runs.ts`, `lib/work-tasks/run-sync.ts`, `lib/agent/execute.ts`, `app/api/runs/route.ts` | done |
| 3 | The delegation caps (depth 2, children 25, parallel 4, revisions 2, plan ≤ 64 KiB) | `apps/api/lib/policy/caps.ts` | done |
| 4 | The fan-out sizing math (N items × S stages → children, waves ≤ 4) | `apps/api/lib/policy/sizing.ts` | done (pure + tested; **not** wired to an item list — see §8) |
| 5 | The structured child brief (ceiling, caps, memory refs, step limits, stages) | `apps/api/lib/agent/brief.ts`, `packages/shared/src/work-tasks.ts` | done |
| 6 | The delegation roster (`0027_agent_roster`) + the roster-aware pool | `db/migrations/0027_agent_roster.sql`, `apps/api/lib/agent/roster.ts` | done + applied |
| 7 | The pure delegation plan (stages, children, index, refusals) | `apps/api/lib/agent/delegation.ts` | done |
| 8 | The delegation runtime (stage waves, revisions, skips, pause) | `apps/api/lib/agent/delegation-runtime.ts` | done |
| 9 | The supervisor graph rewired onto the plan + the runtime | `apps/api/lib/agent/supervisor.ts` | done |
| 10 | The delegation ceiling enforced in the gate + the offered set | `apps/api/lib/agent/graph.ts`, `apps/api/lib/policy/tools.ts` | done |
| 11 | The completion outcome (verdict → criteria → `completed`/`awaiting_review`/`failed`) | `apps/api/lib/agent/delegation-outcome.ts` | done |
| 12 | The `start_background_run` tool (declaration → gate → task + run → dispatch) | `apps/api/lib/agent/background-runs.ts`, `lib/agent/tools.ts` | done |
| 13 | The `task-complete` message part (idempotent, no mobile rendering) | `apps/api/lib/agent/task-complete.ts` | done |

---

## 2. The suite trajectory

Every step was committed with the **whole** API suite green (the phase rule: stop if red).

| After | Tests | Green | Commit |
|---|---|---|---|
| Phase 2 (the base) | 347 | 347 | `0a13d3c` |
| Step 1–2 — policy layer + run/task wiring | 367 | 367 | `3f3e07b` |
| Step 3–5 — caps, sizing, brief, roster | 437 | 437 | `47446e8` |
| Step 6–7 — plan + runtime | 473 | 473 | `a398f78` |
| Step 8a — ceiling + outcome | 497 | 497 | `3e4075c` |
| Step 8b — the supervisor graph | 501 | 501 | `f65f6b7` |
| Step 9 — `start_background_run` | 514 | 514 | `05ed807` |
| Step 10 — `task-complete` | **524** | **524** | `6f0e7e9` |

Typechecks: `apps/api` clean, `packages/shared` clean, `apps/mobile` clean. `npx expo lint`: **0 errors**, 37 pre-existing warnings (untouched files).

---

## 3. The migration (`0027_agent_roster`)

`db/migrations/0027_agent_roster.sql` — `agent_roster (owner_agent_id, agent_id)`, a **capability relation**, not a conversation membership (ADR §5).

- Applied to the real project `jygslsiqxjacwnwmfsgn` through the pooler (`supabase db push --db-url …`, the CLI itself is logged into the wrong account). The migration history in `supabase_migrations.schema_migrations` now reads `0023, 0024, 0025, 0026, 0027`.
- Verified on the real project just now: the table exists, **RLS enabled**, `authenticated` holds **SELECT only** (`insert=false update=false delete=false`), and there is exactly **one** policy (`agent_roster_select_own`, SELECT).
- The rollback (`drop table if exists agent_roster`) was tested on the local `copy_schema` database.
- The transitional default (Q19): a supervisor with **no** roster row keeps the legacy open pool; adding any row switches it to the restricted pool. A delegation to a Bot outside the roster is **refused** with a run event.

---

## 4. The policy tables

### 4.1 The ceiling (ADR §1)

`effectiveTools(childPermissions, parentCeiling, briefAllowedTools)` = the pure intersection. `null` = unconstrained, `[]` = nothing allowed. The result is always a subset of every constrained input — a brief or a skill can only **narrow**.

The **stored** form of the ceiling is `brief.allowed_tools` (an empty list means "no restriction" there). The gate enforces it in two places:

| Where | What it does |
|---|---|
| `toolsForStep` | the offered set is a subset of the ceiling — a child never even *sees* a tool its parent did not grant |
| `tool_gate` (`partitionByPolicy`) | a forced call outside the ceiling is refused **before** the approval logic and logged as a run event |

The group tools (`handoff_to` / `ask_agent` / `post_to_group`) survive the ceiling — a member turn is never a delegated child and a narrowed ceiling must not break the handoff.

### 4.2 The caps (Q13)

| Cap | Value | Enforced in |
|---|---|---|
| `max_delegation_depth` | 2 | the delegation runtime (`depth` + a run event) |
| `max_children_per_task` | 25 (total) | the planner (the plan is truncated, the violation is a run event) |
| `max_parallel_children` | 4 | `stageWaves` — the waves of a stage |
| `max_revisions_per_task` | 2 | the writer (`failed → running`; the third attempt is refused) |
| `max_plan_bytes` | 65 536 | the planner (a plan over the cap is refused outright) |

The old "≤ 4 briefs" rule is now the **parallel** limit, not a total.

### 4.3 The fan-out sizing (ADR §4)

`sizeFanOut(N, S)`: per-item when `N × S ≤ 25`, otherwise batch `b = ceil(N / floor(25/S))`, `B = ceil(N / b)` children per stage, waves of ≤ 4.

| N | S | Children | Per stage | Waves/stage |
|---|---|---|---|---|
| 1 | 1 | 1 | 1 | 1 |
| 4 | 1 | 4 | 4 | 1 |
| 5 | 1 | 5 | 5 | 2 |
| 20 | 2 | 20 | 10 (b = 2) | 3 |
| 40 | 2 | 25 (truncated) | 13 / 12 | 4 / 3 |

### 4.4 The root outcome

| Outcome | When |
|---|---|
| `completed` | the criteria hold **and** the verification ran and was clean |
| `awaiting_review` | the criteria do not hold (or the task asks for a review) — a human decides |
| `failed` | there is no answer at all |

The criteria live on the task row (`completion_criteria`: `require_all_children`, `min_successful_children`, `require_verification`), the verdict is parsed from the verifier's own `VERDICT: OK | ISSUES` line, and the outcome is a function of the two. **The model never decides any of them.**

---

## 5. The preserved guarantees — and their proofs

| Guarantee | Proof (a passing test) |
|---|---|
| **Only the supervisor graph delegates** | `delegation-engine.test.ts` reads the sources: the agent graph and the group graph never create a work task; the supervisor does. The four links (`parent_task_id`, `root_task_id`, `work_task_id`, `parent_run_id`) are asserted on the child task row and the child run row. |
| **The gate is never bypassed** | `ceiling.test.ts` (the offered set ⊆ the ceiling; the gate refuses a forced call), `approval-gate.test.ts`, `approval-exec.test.ts` (the approval is consumed *after* the effect, once). The ceiling check runs **before** the approval logic in `tool_gate`. |
| **A child may not exceed its parent** | `effective-tools.test.ts` (the intersection property), `ceiling.test.ts` (a broad child config + a narrow ceiling → the tool is absent *and* refused). |
| **The pause/cancel cascade still works** | `run-task-wiring.test.ts` (cancelling a run cancels the task of the run **and of its children**; a resume reconciles the task), `delegation-runtime.test.ts` ("pauses the lead when a child parks"). |
| **The fan-out is idempotent** | `delegation-runtime.test.ts` ("never runs a child twice when its run already finished", "resumes a parked child instead of starting a new one"); the child index is `stage * B + position` with `B` = the widest stage, so the index is unique and stable. |
| **The fan-out is parallel and bounded** | `delegation-runtime.test.ts` ("runs at most four children at the same time", "runs the stages one after another"), `sizing.test.ts`. |
| **A failed prerequisite skips the dependents** | `delegation-runtime.test.ts` ("skips a stage whose prerequisite did not succeed"). |
| **The revision budget is real** | `delegation-runtime.test.ts` ("revises a failed child while the budget allows", "fails a child when the revision budget is spent"). |
| **The verification is cross-provider** | `supervisor.test.ts` ("never picks a worker's provider", "stays within the remaining keyed providers"). |
| **The verification is a node, not a specialist** | the plan builder refuses an unknown stage / a duplicate and the delegate prompt offers no "Verification" specialist; `delegation.test.ts`. |
| **Answer then transcript** | `run-persistence.test.ts` (the answer lives on the run row first; the transcript row is written by a separate idempotent step; group/child/routine runs own their own transcript). |
| **A child's status is written by one writer** | `status.test.ts` + `run-sync.test.ts`; no other module writes `work_tasks.status`. |
| **The background tool is idempotent** | `background-runs.test.ts` ("two identical calls return the same task and the same run" — one task row, one run row). |
| **A child may not start background work** | `background-runs.test.ts` (the service refuses a caller with a `parent_run_id`) + the declaration is filtered out of a child's tool set (`declarationTools(..., CHILD_FORBIDDEN_TOOLS)`). |
| **The completion card appears once** | `task-complete.test.ts` ("writes the same row twice — the card appears once"). |

---

## 6. The live checks

| Check | Command | Result |
|---|---|---|
| The work-task RLS with a **real** JWT | `npx tsx --env-file=.env.local scripts/check-work-tasks-rls-jwt.ts` | **12/12** (a real 948-char access token minted through the Auth Admin API; the client's UPDATE/DELETE/INSERT → `42501`, the owner's row readable, a foreign filter → 0 rows) |
| The migration state on the real project | `psql $DATABASE_URL -c "select version from supabase_migrations.schema_migrations …"` | `0023 … 0027` |
| The roster's live posture | `psql $DATABASE_URL` | `agent_roster` exists · RLS on · `authenticated` has SELECT only · exactly one SELECT policy |
| The local two-user RLS proof | `scripts/check-work-tasks-rls.ts` against `copy_schema` | green (Phase 2 precondition, re-verified) |

The unit suite is the primary gate; the live scripts are opt-in and were run against the **real** project.

---

## 7. The file map of the phase

```
apps/api/lib/policy/
  tools.ts             effectiveTools · briefCeiling · the ceiling + forbidden tools
  caps.ts              the delegation caps and their checks
  sizing.ts            the per-item / batch fan-out math
apps/api/lib/agent/
  brief.ts             the structured child brief (the server owns the ceiling)
  roster.ts            the roster-aware specialist pool (Q19: empty = open pool)
  delegation.ts        the pure plan (stages, children, index, refusals, waves)
  delegation-runtime.ts stage-by-stage execution (waves, revisions, skips, pause)
  delegation-outcome.ts the verdict, the criteria and the root outcome
  background-runs.ts   the start_background_run service (task + run + dispatch)
  task-complete.ts     the task-complete message part
  supervisor.ts        delegate → fan_out → verify → merge, rewired
  graph.ts             the ceiling + the forbidden tools in the gate and the offered set
  runs.ts              loadRunContext · linkRunToTask · the task sync
apps/api/lib/work-tasks/run-sync.ts   the status→task bridge
packages/shared/src/work-tasks.ts      TaskBrief gains items / max_steps / max_tool_rounds
db/migrations/0027_agent_roster.sql    the delegation roster
```

`docs/AGENT_HARNESS.md` was updated **only** for behavior that exists and is tested: the ceiling in `toolsForStep` / `tool_gate`, the task wiring (§7.3), the rewritten supervisor section (§8), the `task-complete` card (§12.1), the new file map (§14) and five new invariants (§15).

---

## 8. The checklist, item by item (honest)

| # | State | Note |
|---|---|---|
| 3.1 | **done** | the intersection is a pure function; the property test is green. |
| 3.2 | **done** | the engine-of-record test + the four links. |
| 3.3 | **done** | the golden brief snapshot; the stage order; no foreign memory; no transcript. |
| 3.4 | **done** | the ceiling in `toolsForStep` **and** in `tool_gate`; the refusal is a run event. |
| 3.5 | **done** | the caps; exceeding one is a run event, never a hang. |
| 3.6 | **partly** | the revision is automatic (a new run on the same task, budget 2, the attempts are the task's runs) and the task's runs are listable — but there is **no lead API to request a revision or to poll a child from the UI**. |
| 3.7 | **done** | the verify node is the only verification; the merge states the gaps; the outcome is server-owned. |
| 3.8 | **partly** | the supervisor graph is the only delegation engine and a chat turn can start durable delegated work (`start_background_run`). The **automatic router for every unbound turn is Q20** (Phase 6+). |
| 3.9 | **done (delivery)** | the part carries the four ids, round-trips and is idempotent. The **card is not rendered** by the app — that is 6.5 (Phase 6). |
| 3.10 | **done** | the declaration, the gate, the service, the task-level idempotency. |
| 3.11 | **partly** | the ceiling is independent of the approval mode. But **the Phase 3A decision keeps every child on `deny`** (D-B: a child's sensitive action becomes a `proposed_action` and the lead raises one batch approval) — that path is Phase 3B. **This differs from ADR §7** (children of a user-initiated run default to `gate`); see §9. |
| 3.12 | **done (Phase 2)** | the argument binding + the consume semantics. |
| 3.13 | **open (3B)** | the batch approval row. |
| 3.14 | **partly** | the sizing math is implemented and unit-tested (the table in §4.3). The delegate node does **not** derive per-item children from an item list yet — the model proposes the briefs and the plan's cap truncation applies. |
| 3.15 | **open** | the MCP late-round policy (Q7) is untouched. |
| 3.16 | **done** | the full suite is green; the pause / resume / cancel / idempotency tests are unchanged and still pass. |
| 3.17 | **done** | `0027` + the roster pool + the refusal with a run event. |

---

## 9. The differences between the spec and the code (for your sign-off)

**Both items were signed off and applied on 2026-12-01 (the start of Phase 3B):** ADR §7 now states that children always run in `deny` — the mode split is withdrawn, a child's sensitive call becomes a proposal and the parent raises one batch approval — and BOT_MASTER_SPEC §12 line 136 now reads "…primary plus Research, Website Analysis, Outreach, **with the independent verify step**". The text below is kept as filed at Phase 3A completion.

The repo rule is "if the code and the spec disagree, ask, then update the spec". Two differences were **open** at Phase 3A completion:

1. **The child approval mode.** ADR §7 / checklist 3.11 say a child of a **user-initiated** run defaults to `gate` (a human is present). The Phase 3A decision in this session is that **every child runs with `deny`**, because D-B (the child's sensitive action becomes a `proposed_action` that the lead executes as one batch approval) is **Phase 3B**. Until 3B lands, a child cannot perform a sensitive external action at all — the lead must do it. Either ADR §7 §"Decision" is amended to say "Phase 3A: deny; Phase 3B: gate + proposed_actions", or the behaviour changes.
2. **The spec wording for the verification.** BOT_MASTER_SPEC §12 line 136 lists "Verification" among the deterministic suite's runs. The ADR reads it as the independent **verify step** (not a fifth specialist). The proposed wording — "primary plus Research, Website Analysis, Outreach, **with the independent verify step**" — is still unratified.

---

## 10. Not implemented (deliberately out of Phase 3A)

| Item | Where it lands |
|---|---|
| Batch approval / `proposed_actions` (one row, all the items) | Phase 3B (3.13) |
| The child → `proposed_action` path (D-B) | Phase 3B |
| The send / external side-effect tools | later phases |
| The MCP late-round policy (Q7, 3.15) | later phases |
| The durable-run memory extraction, the Bot/task memory **writes** | later phases |
| Routines → a work task per fire (4.5) | Phase 4 |
| The workspace (files, review, backends) | Phase 5 |
| The mobile card, the Bot overview, the approvals inbox | Phase 6 |
| The automatic chat router (Q20, 3.8) | Phase 6+ |
| The roster UI (the rows are written by the server) | Phase 6 |
| The tree-wide child budget (Q21: 25 × 25 leaves at depth 2) | open question |
| The lead's explicit "request a revision" API (3.6) | open |

---

## 11. The new risks

1. **A child cannot do a sensitive external action until 3B.** With `deny`, a child's `write_note` / delete / send is auto-denied and the specialist works around it. The lead's answer may therefore miss something only the child could have done. Mitigation: the merge states the gaps; 3B restores the path via `proposed_actions`.
2. **The plan is the delegate model's proposal.** The server bounds the plan (the pool, the caps, the ceiling, the pad-to-two rule) but the *shape* of the work is the model's. A model that proposes one stage with one specialist gets a padded second specialist; a model that proposes an empty stage gets a stage with no children (a no-op stage). Mitigation: the pool refusal, the padding rule and the run events make the deviation visible.
3. **`start_background_run` creates a run the lead never sees.** The lead's own answer may say "on it" while the background run later posts its own answer into the same thread. Two messages, two runs. The card disambiguates, but the lead must relay "the result will be posted later" rather than claim the work is done — the tool's result text says so, and the model decides whether to repeat it.
4. **A resumed child restores its ceiling from its brief, not from the plan.** Correct (the brief is the durable record), but the root task's brief still carries the *first* attempt's stage list when the delegate node re-runs before its checkpoint — a cosmetic inconsistency in an informational field, not in the execution.
5. **The delegate node may re-propose on an Inngest retry that lands inside the node.** No child task exists at that point (the delegate node creates only the root task), so nothing is duplicated; the first plan that reaches `fan_out` is the one that runs. If the plan ever changes *after* children exist, the children are reused **by index** and the first brief wins — the deliberate rule, but it means a changed plan is silently ignored rather than reported.
6. **The `work_tasks` tree grows with every delegation.** 25 children per task, depth 2 → up to 625 leaves under one root (Q21 is still open). The live-task rate limit (5 per user) bounds the *background* tool only, not the delegation tree.

---

## 12. The commits

```
3f3e07b phase 3a: policy layer and work-task wiring
47446e8 phase 3a: caps, sizing, structured brief and the delegation roster
a398f78 phase 3a: the delegation plan and the delegation runtime
3e4075c phase 3a: the delegation ceiling and the completion outcome
f65f6b7 phase 3a: the supervisor graph delegates as a task tree
05ed807 phase 3a: the start_background_run tool
6f0e7e9 phase 3a: the task-complete message part
```

**Phase 3A stops here. Phase 3B (batch approval / `proposed_actions`) has not been started.**
