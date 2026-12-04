# Phase 3B — Propose-then-execute batch approval — report

**Branch:** `phase-3b` (from `phase-3a`) · **Date:** 2026-12-01 · **Status:** complete, suite green (**621/621**), **stopped before Phase 3C**.

> **Follow-up (2026-12-04):** the five-step follow-up has its own report — **`docs/bots/phase-3b-follow-up-report.md`**. It adds the unattended `not_executed` path, one expiry sweep, the deterministic safeguards before the card and the minimal mobile batch card (suite now **672/672** + **8/8** mobile; one live check against a real provider). Where this report's risks contradict the follow-up, the follow-up wins — see the risk notes below.

Phase 3B makes the delegation round safe for sensitive actions: a **child never executes and never parks** — its sensitive call becomes a `proposed_action` on its work task; the **lead raises one digest-bound approval batch** after `verify`, parks once, and after the human decides, **executes exactly the approved items** through the same `tool_gate → tool_exec` path every other run uses. Ordinary chat approvals are untouched.

---

## 1. The migration result

| Migration | What | State |
|---|---|---|
| `db/migrations/0028_approval_batches.sql` | `approvals.batch_id uuid` — **nullable**, plus index `idx_approvals_batch`; documented rollback | **applied to the real project** `jygslsiqxjacwnwmfsgn` |
| `db/migrations/0029_approval_flags.sql` | `approvals.flagged boolean NOT NULL DEFAULT false` — verification's flags; documented rollback | **applied to the real project** `jygslsiqxjacwnwmfsgn` |

- Verified live with `psql $DATABASE_URL`: `supabase_migrations.schema_migrations` reads `0029, 0028, 0027, 0026, 0025, 0024 …`; both columns exist on `approvals` (`batch_id`, `flagged`).
- **Nullable by design:** rows raised outside a batch (ordinary chat, routines, single approvals) keep `batch_id NULL` and behave exactly as before — asserted by *"an approval raised outside a batch keeps batch_id NULL"* (`lib/__tests__/approval-batch.test.ts`).
- The migration file itself is under test: *"the migration adds a nullable, indexed batch_id"* asserts the `ADD COLUMN`, the index and the documented rollback.
- Zero batch rows exist in production so far (nothing has run the new path live); the suite is the gate for this phase.
- **✅ Numbering conflict — resolved (2026-12-02, with your approval):** `docs/bots/phase-1/migration-plan.md` now records `0028_approval_batches` and `0029_approval_flags` as the Phase 3B migrations (both already applied, so they cannot be renumbered without a data migration) and moves the Phase 4/5 steps to `0030`+ (`routines_work_task`, `workspace`, `approvals_drop_legacy_lookup`; a possible Phase 6/7 marker moves to `0033_*`). **Only the numbering changed** — no step's content, order or risk changed.

---

## 2. What shipped — behavior and its proving tests

### 2.1 The proposal (child side) — `apps/api/lib/agent/proposals.ts`, `graph.ts`

| Behavior | Proving test (`apps/api/…`) |
|---|---|
| A delegated child's sensitive call becomes a proposal and the child **keeps working** (no park, no execution) | `lib/agent/__tests__/proposals.test.ts` — *"becomes a proposal and the child keeps working"* |
| The proposal carries the **exact args** + the Phase 2 `args_digest` the approval will bind to | same file — *"carries the exact args and the Phase 2 digest the approval will bind to"* |
| A tool outside the child's **stored ceiling** is rejected with a run event | same file — *"rejects a tool outside the stored ceiling, with a run event"* |
| Args that fail the tool schema are rejected with a run event | same file — *"rejects args that do not match the tool schema, with a run event"* |
| Dedupe by `(tool, args_digest)`; different tools never collapse | same file — *"collapses duplicate proposals by (tool, args_digest)"*, *"never collapses two different tools with the same args"* |
| **Cap 25** proposals per root task (checkpoint + write time) | same file — *"caps one root task at 25 proposals"*, *"counts the root's already-stored proposals against the budget"*, *"keeps the checkpoint state deduped and capped across gate re-entries"*, *"enforces the root-wide cap at write time"* |
| Stored on `work_task.result.proposed_actions` **only from the success path** — only the final successful attempt counts | same file — *"writes proposed_actions onto the child's work task result"*, *"replaces the task's earlier proposals — only the final attempt counts"*, *"proposals are stored only on a run's success path"* (source), *"skips a run that has no work task"* |
| Storage is best-effort: a store failure never fails a finished run (`proposal_store_failed` event) | same file (source) + `graph.ts` success path |
| **A child's gate round in `deny`: proposes, never parks, opens ZERO approval rows** (every store method throws — reaching the end is the proof) | same file — *"proposes the sensitive call, never parks, and opens no approval row"* (step 7) |
| The deny branch contains no row-creation code (`resolveApprovalForCall` / `awaiting_approval` absent) | same file — *"the deny branch opens no approval row and writes no awaiting_approval (step 7)"*, *"proposals are recorded only in the deny branch of the gate"* |
| Mode resolution: **every child runs `deny`**; a solo run keeps `gate` by default; a group member keeps the caller's mode | same file — *"a delegated child always runs in deny"*, *"a non-delegated (solo) run keeps today's behavior: gate by default"*, *"a group member turn keeps the caller's mode even though it is a child run"* |
| Gate-mode runs still park (the ordinary path is unchanged) | same file — *"the gate still parks a gate-mode run on an approval"* |

### 2.2 One batch, one park (lead side) — `apps/api/lib/agent/approval-batch.ts`, `supervisor.ts`

| Behavior | Proving test |
|---|---|
| The `approve_actions` node sits **after `verify`, before `merge`** | `lib/agent/__tests__/approval-park.test.ts` — *"raises the batch between verify and merge"* (source) + graph edges in `supervisor.ts` |
| **One row per proposal, shared `batch_id`, a single park** for the whole batch | same file — *"raises one row per proposal on one batch and parks exactly once"*, *"runs the tested step, with one interrupt call site for the whole batch"* |
| No proposals → no batch, no park; no root task → skip | same file — *"skips when the round proposed nothing"*, *"skips without a root task"* |
| A decided batch's approved items go to merge **without parking again**; a still-open batch re-parks | same file — *"returns a decided batch's items to merge without parking"*, *"parks again when a resume arrives with items still open"* |
| **One push for the whole batch** (only when the batch was created), flagged count included | `lib/__tests__/approval-batch.test.ts` — *"the lead raises the batch with one push for the whole batch"* (source); runtime: `approval-park.test.ts` — *"raises verify's flagged proposals as flagged rows (step 6)"* asserts `items: 2, flagged: 1` |
| Pause/cancel cascade includes batch rows: cancelling a run **expires its pending batch approvals**, and an expiry failure never breaks cancellation | `lib/agent/__tests__/run-task-wiring.test.ts` — *"cancelling a run expires its pending batch approvals"*, *"a failing approval expiry never breaks the cancellation"* |

### 2.3 The decision endpoints — `apps/api/approvals/batch/[batchId]/route.ts`

| Behavior | Proving test |
|---|---|
| `GET` returns the **exact stored args**, the rationale, and the **flagged split** (`items` decidable / `flagged` shown-only) | `lib/__tests__/approval-batch.test.ts` — *"returns the exact stored args, the rationale and the flagged split"* |
| Empty/unknown batch → 404; owner-scoped (a foreign batch → 404) | same file — *"reports an empty batch as missing"*, *"404s a batch that is not the caller's"*, *"scopes both endpoints to the signed-in user"* |
| TTL: an item past **24 h** counts expired and the batch counts decided; a late approval is stored `expired` (**approving too late never approves**) | same file — *"counts an item past its 24h TTL as expired and the batch decided"*, *"stores an approval requested after the TTL as expired"* |
| `POST` accepts per-item `approve\|deny` **and** `all`, plans one status per pending item | same file — *"plans one status per pending item, 'all' included"*, *"mixes per-item approve and deny"* |
| **Atomic:** one unknown/foreign/flagged item id rejects the whole request and writes nothing | same file — *"rejects the whole request when an item id is not in the batch"*, *"writes nothing when one item id is unknown"* |
| **Idempotent replay:** a decided item keeps its decision; a replay reports the same statuses and **never resumes twice** | same file — *"leaves an already-decided item alone (idempotent replay)"*, *"a replay reports the same statuses and never resumes twice"* |
| The run resumes (`approval/decided`) **only when the request closed the batch** | same file — *"resumes the run only when the request closed the batch"*, *"applies the plan and resumes the run on the open → decided transition"* |
| **No other approve path:** the single-item endpoint refuses batch items (409); the ordinary non-batch approval still works | same file — *"blocks a batch item with no write"*, *"the single-item endpoint answers 409 for a batch item"*, *"still decides an ordinary (non-batch) approval"* |
| Malformed body never plans decisions | same file — *"needs decisions or all, and never plans from a malformed body"* |
| TTL closing the batch without a decision still resumes the run | same file — *"resumes when the TTL closes the batch without a decision"* |
| **Flagged items:** never decidable (POST refuses them), `all` skips them, they never hold the batch open, and they are split out of `items` so a client cannot approve one by accident | same file — *"refuses a flagged item, and 'all' skips flagged items"*, *"a flagged item never holds the batch open"*, *"returns the exact stored args, the rationale and the flagged split"* |

### 2.4 The parent executes approved only — `apps/api/lib/agent/supervisor.ts`, `graph.ts`

| Behavior | Proving test |
|---|---|
| Approved items become pending calls **in proposal order** with their **exact stored args** and approval id | `lib/agent/__tests__/batch-execution.test.ts` — *"takes the approved items in proposal order with their exact args and approval id"* |
| **One call per `args_digest`** — one approval authorizes one execution; no batch → no calls | same file — *"emits one call per args_digest — one approval authorizes one execution"*, *"returns nothing when the round had no approval"* |
| 7-of-10 decided: the 7 approved go to the tool round, **nothing parked**; all-denied merges directly | same file — *"hands the approved items to the tool round — 7 approved of 10, nothing parked"*, *"merges directly when every item was denied"* |
| Real `tool_gate → tool_exec`: the supervisor wires the **same** gate and executor as the agent graph, ceiling checked **before** any approval logic, `K` + consume-after-effect in the executor | same file — *"wires approve_actions → tool_gate → tool_exec → merge"*, *"the supervisor runs the same gate and executor as the agent graph"*, *"the gate checks the ceiling before any approval logic"*, *"the executor runs with K and consumes after the effect"*, *"the lead's own ceiling and MCP tools reach the shared gate"* |
| The gate decides **from the rows**: an approved item passes with its approval id and opens no new approval and no park; a whole approved batch passes; **a denied item is skipped and never executed** | same file — *"lets an approved item through with its approval id — no new approval, no park"*, *"passes a whole approved batch through — one row per item, every approval id kept"*, *"skips a denied item — it is never executed"* |
| The lead's **ceiling and forbidden tools are still enforced** at execution time | same file — *"refuses a call outside the lead's ceiling before the approval logic"*, *"refuses a tool this run may never call"* |
| **Consume-after-exec + `K`, exactly once:** effect runs once, approval consumed once; a crash before the consume replays the recorded effect (no double send); a failing effect consumes nothing | same file — *"runs the approved call once and consumes its approval after the effect"*, *"a retry after a crash replays the recorded effect instead of re-running it"*, *"a failing effect consumes nothing — the decision stays valid for a retry"* |
| Executed args = approved digest (args travel from the row, never re-derived from model output) | same file (order/args assertions) + `batch-e2e.test.ts` *"the parent executes exactly the 7 approved — order, args, K, once"* |

### 2.5 Verify sees proposals; merge reports the round — step 6

| Behavior | Proving test |
|---|---|
| The verifier's prompt lists **every proposed action** (digest/tool/args/rationale) and the `FLAG: <digest>` contract | `lib/agent/__tests__/supervisor.test.ts` — *"shows the verifier every proposed action, and how to flag one"*; the cross-check survives an empty round — *"keeps the cross-check when the round proposed nothing"* |
| Flags are **digest-bound to proposals we actually hold** (the model cannot invent a flag), deduped, case-insensitive | `lib/agent/__tests__/delegation-outcome.test.ts` — *"keeps only the digests we actually proposed"*, *"dedupes a repeated flag and ignores its case"*, *"returns nothing when the verifier flags nothing"* |
| Verify's flags reach the rows (`flagged = true`, bound to the proposal's own digest); the push counts decidable items separately | `lib/agent/__tests__/approval-park.test.ts` — *"raises verify's flagged proposals as flagged rows (step 6)"* |
| State wiring: verify loads proposals → `flaggedDigests` → `raiseApprovalBatch` | same file — *"verify sees the proposals, flags them, and merge reports the decisions (step 6)"* (source) |
| Merge reports **executed / denied / skipped (expired) / flagged** with counts — partitioning a decided batch exactly | `lib/__tests__/approval-batch.test.ts` — *"partitions the step-8 shape: 7 executed, 3 denied"*, *"counts expired items as skipped and flagged items apart"*, *"reports nothing when the round raised no batch"* |

### 2.6 The deterministic end to end — `lib/agent/__tests__/batch-e2e.test.ts`

| Behavior | Proving test |
|---|---|
| **primary + Research + Outreach**: both children store **10 mock sends** (5+5) → **one** batch card (one shared `batch_id`, exact stored args), **one park, one push** | *"stores Research's and Outreach's 10 sends as ONE batch card"* |
| The human **approves 7 and denies 3 in one request** (atomic plan, counts 7/3/0, decided → resume) | *"the human approves 7 and denies 3 in one request"* |
| The parent executes **exactly the 7** — proposal order, exact args, one consume each, one `K` per approval, denied 3 never touched, **and a retry re-sends nothing** (K replay, consume stays exactly-once) | *"the parent executes exactly the 7 approved — order, args, K, once"* |

No live web, no model calls: the send is a **mock creation-shaped sensitive tool** (`create_task` standing in) whose effect only records the send — per ADR §8, a future real external send tool passes `K` to its provider as the idempotency key.

---

## 3. The preserved guarantees — and their proofs

| Guarantee | Proof (a passing test) |
|---|---|
| **Children never park; zero child approval rows** | `proposals.test.ts` — *"proposes the sensitive call, never parks, and opens no approval row"* (every `ApprovalGateStore` method throws), *"the deny branch opens no approval row and writes no awaiting_approval (step 7)"*, *"a delegated child always runs in deny"* |
| **The gate is never bypassed** | `batch-execution.test.ts` — *"the gate checks the ceiling before any approval logic"*, *"refuses a call outside the lead's ceiling before the approval logic"*, *"refuses a tool this run may never call"*; `lib/__tests__/approval-gate.test.ts` — *"never authorizes a different call with the same tool"*; `lib/policy/__tests__/ceiling.test.ts` — *"never offers a tool outside the ceiling"* |
| **One decision authorizes one execution; consume after the effect** | `lib/__tests__/approval-exec.test.ts` — *"runs the effect once and consumes the approval exactly once"*, *"does not run the effect twice after a crash before the consume write"*, *"allows a retry after a failed execution, with the same key"*; `approval-gate.test.ts` — *"authorizes one execution; a later identical call needs a new approval"* |
| **The pause/cancel cascade still works** | `run-task-wiring.test.ts` — *"cancelling a run cancels the task of the run and of its children"*, *"cancelling a run expires its pending batch approvals"*, *"a failing approval expiry never breaks the cancellation"*; `delegation-runtime.test.ts` — *"pauses the lead when a child parks"* |
| **Idempotent child reuse / fan-out** | `delegation-runtime.test.ts` — *"resumes a parked child instead of starting a new one"*, *"never runs a child twice when its run already finished"* |
| **Only the supervisor graph delegates** | `delegation-engine.test.ts` — *"the agent graph never creates a child task or a child run"*, *"the group graph never creates a work task"*, *"the supervisor graph is the one that delegates"* |
| **Cross-provider verify** | `supervisor.test.ts` — *"never picks a worker's provider"*, *"stays within the remaining keyed providers"* |
| **Answer then transcript** | `run-persistence.test.ts` — *"persists a root ordinary run result"*, *"skips group, child, Supervisor-child, and routine runs"* |
| **The ordinary chat approval path is untouched** | `approval-batch.test.ts` — *"still decides an ordinary (non-batch) approval"*, *"an approval raised outside a batch keeps batch_id NULL"*, *"blocks a batch item with no write"* (the batch path cannot leak into the single-item endpoint) |
| **Never `invoke(null)` onto an undecided approval** | `approval-park.test.ts` — *"restores awaiting_approval while a batch item is still pending"*, *"lets the run resume when every item is decided"*, *"lets the run resume when a pending item is past its 24h TTL"*, *"lets the run resume when the tree has no pending approval"* |
| **The completion card appears once** | `task-complete.test.ts` — *"writes the same row twice — the card appears once"* |
| **The E2E round is deterministic** | `batch-e2e.test.ts` — the three tests in §2.6 (10 mock sends, no live web, no model calls) |

---

## 4. The suite, before and after

| Checkpoint | Tests | Green | Commit |
|---|---|---|---|
| **Phase 3A (the base)** | **524** | **524** | `9498e49` |
| Preconditions (ADR §7 / spec docs) | 524 | 524 | `f85d879` |
| Step 1 — proposals | 546 | 546 | `245a595` |
| Step 2 — `batch_id` migration + batch creation + GET exact args | 552 | 552 | `eb88b91` |
| Step 3 — `approve_actions` node (one row per proposal, one park) | 565 | 565 | `816cc92` |
| Step 4 — the batch decision endpoint, card view and push | 588 | 588 | `65aab16` |
| Step 5 — parent executes approved through the shared tool round | 606 | 606 | `577e14e` |
| Step 6 — verify sees and flags proposals; merge reports decisions | 616 | 616 | `011f0d1` |
| Step 7 — a child's deny round: never parks, zero approval rows | 618 | 618 | `328b25d` |
| Step 8 — the deterministic end-to-end round | **621** | **621** | `2920b62` |

- Every step was committed with the **whole** API suite green (the phase rule: stop if red). **524 → 621 (+97 tests), 0 failures.**
- `npm run typecheck` (`next typegen && tsc`): **clean** after every step. `npx eslint` on every touched file: **clean**.
- Commands: `cd apps/api && npm test` (`node --import tsx --test 'lib/**/__tests__/*.test.ts'`).

---

## 5. Not implemented (deliberately out of Phase 3B)

| Item | Where it lands |
|---|---|
| **Unattended `deny`/`queue` runs never park and record `not_executed`** — **not built.** `runApproveActions` parks unconditionally (no mode check), so today an unattended supervisor run whose children proposed sensitive actions **parks on the batch** like a user-initiated one, until a decision or the 24 h TTL. The child half *is* built and tested (a child never parks, zero child approval rows — §2.1); the unattended half (`not_executed` does not exist anywhere in the code) is **Q3**, out of scope for 3B | Q3 |
| **No mobile UI.** The batch is API + push only: `GET/POST /api/approvals/batch/:batchId` and one Expo push (`type: "approval-batch"`). No screen renders the card yet — the inbox/card is Phase 6 | Phase 6 |
| **No real send tool.** The E2E uses a mock creation-shaped sensitive stand-in; the rule for future external send/pay tools ("pass `K` as the provider idempotency key") is documented in ADR §8 but no such tool exists to test it against | later phases |
| **The MCP late-round policy (Q7, 3.15)** | later phases |
| The automatic chat router (Q20, 3.8), the roster UI, the workspace, routine → task per fire | Phase 4–6 |
| The lead's explicit "request a revision" API (3.6) | open |

---

## 6. The new risks

1. **Prompt injection through proposal args (the headline risk).** A proposal's `args` are **model output** — potentially shaped by untrusted content a child read (a fetched page, a note, an MCP result). An injected instruction could try to turn a child into a pawn: e.g. `write_note(path=…, content=…)` carrying attacker text, or (once real send tools exist) a send with an attacker-chosen recipient. The mitigations this phase adds are real but **not a guarantee**: (a) the card shows the **exact stored args**, so the human approves what will actually run, not a paraphrase; (b) `verify` sees every proposal and can `FLAG` suspicious digests — flagged items are **shown but never decidable and never executed**; (c) the **digest binding** means an approval for these args authorizes only these args; (d) the ceiling + forbidden-tools check still runs at execution. The residual exposure: **the verifier is itself a model** — a sufficiently well-camouflaged injection may pass unflagged and land in the decidable list, where the human (who may approve `all` without reading every item) is the last line of defense. **The approval card is now the security boundary for injected content, not just a courtesy.**
2. **`approve all` amplifies #1.** One tap approves every decidable item (flagged excluded). With up to 25 proposals on a card, careful per-item reading is unlikely. Consider (Phase 6 UI) defaulting `all` to require a confirmation, or grouping by tool. **→ Follow-up:** `all: "approve"` now **requires** a server-checked `confirm { count, distinctTargets }` (what approve-all will approve), and the minimal mobile card shows that count and the recipients before anything is sent. Grouping by tool is still Phase 6.
3. **Unattended runs park (Q3 disclosure).** A routine/`deny` supervisor run with proposals parks awaiting a human who may never come (no sweep resumes an expired batch by itself — the TTL only takes effect when something touches the batch). Before Q3, unattended delegated work can sit in `awaiting_approval` for 24 h+ and then close as expired/skipped — the merge report will say *skipped (expired)* rather than *not executed by policy*. **→ Follow-up:** an unattended run now **never parks** — it records its proposals as `not_executed` on the run result and finishes; one `approval-sweep` cron (`*/5 * * * *`) resumes a batch whose rows are all decided or expired. **Executing an unattended round's proposals later is still Q3 — not built.**
4. **A flagged item is silently dropped from execution.** By design the lead never executes a flagged item, whatever the batch decides — a false-positive flag therefore blocks a legitimate action with no override path except re-running the goal. The merge report counts it (`flagged`), so the gap is visible, but there is no "flagged anyway" escape hatch (deliberate: it would defeat the flag). **→ Follow-up:** the **verifier's** verdict still has no escape hatch, but a **deterministic** flag (a target absent from the recorded research, a duplicate target) is now overridable **item by item** — the user's explicit approval of that one item runs that one item and nothing else.
5. **`proposal_store_failed` is best-effort.** If storing a child's proposals fails, the run still succeeds and the event records it — but the lead's batch then misses those actions, and the round's answer may reference work that was never proposed. The failure is visible in `run_events`, not in the answer.
6. **Batch rows accumulate until TTL.** A batch is per-run; rows live 24 h. Long-lived parked runs hold rows longer. Nothing purges `approvals` history (audit trail), but the partial unique index only covers `pending`, so growth is bounded by real usage.
7. **The push leaks counts, not content.** The notification says "N actions need your approval" (+ flagged count) — no tool names or args leave the server through push. Keep it that way if the payload grows (Phase 6).

---

## 7. The commits

```
f85d879 docs: ratify the phase 3b preconditions — adr §7 always-deny, spec verify-step wording
245a595 feat: a delegated child's sensitive calls become proposals (phase 3b step 1)
eb88b91 feat: approval batches carry a shared batch id (phase 3b step 2)
816cc92 phase 3b step 3: the parent raises one batch approval and parks once
65aab16 phase 3b step 4: the batch decision endpoint, card view and push
577e14e phase 3b step 5: parent executes approved batch items through the shared tool round
011f0d1 phase 3b step 6: verify sees the proposals and flags them, merge reports the round's decisions
328b25d phase 3b step 7: a child's deny round never parks and opens zero approval rows (unattended not_executed is Q3)
2920b62 phase 3b step 8: deterministic end-to-end round — 10 mock sends, one card, approve 7 deny 3, parent executes 7
```

**Spec/code deltas for your sign-off:** none — the preconditions (ADR §7 "children always `deny`"; BOT_MASTER_SPEC §12 verify-step wording) were corrected in `f85d879` *before* the code, per the phase plan. The one checklist item still open is **3.11's unattended half** (`not_executed`), recorded as Q3 above.
