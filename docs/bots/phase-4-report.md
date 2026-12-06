# Phase 4 — report

**Branch:** `phase-3b` · **Date:** 2026-12-06 · **Status:** complete — suite green (**828/828** API, **8/8** mobile), **one live check** against the real provider and the real database · **stopped before Phase 5**.

Phase 4 gives a routine a **durable shape**: an occurrence is a work task, a run, a delegation and an outcome the user can read. Six steps, in order: **1** an unattended run never parks (Q3); **2** the occurrence creates a task first, then the run; **3** six starter skills + an extended skill frontmatter; **4** capability cards for the lead; **5** the routine history chain and a once-only push; **6** a deterministic end-to-end run. No second scheduler (the Inngest `routine/tick` cron is still the only one), no real send tool, no chat routing.

---

## 1. What each step does, and the test that proves it

### Step 1 — an unattended routine run never parks (Q3, decided)

| Behavior | Proving test (`apps/api/lib/agent/__tests__/unattended-queue.test.ts`, 13) |
|---|---|
| A sensitive call in `queue` mode is **skipped**: no approval row, no park | *"skips a sensitive call, opens no approval row and never parks"* |
| The skipped call is recorded with the **tool, the exact args, the digest and the reason** | *"records the skipped call as not_executed — tool, exact args, digest, reason"* |
| The **model is told** it was recorded and did not run | *"tells the model the call was recorded and not executed"* |
| The skip is on the run's timeline | *"records the skipped call in the run timeline"* |
| The run result carries the skipped calls | *"carries the skipped calls as not_executed"*, *"has no not_executed key when nothing was skipped"* |
| `deny` keeps today's behavior (a **proposal**, not `not_executed`) | *"deny still records the call as a proposal, not as not_executed"* |
| An **interactive** run still parks | *"an interactive run still parks on the approval"* |
| A delegated child still runs in `deny`, whatever the caller asked | *"a delegated child still runs in deny, whatever the caller asked for"* |
| The routine's mode is mapped **once** (`deny → deny`, everything else → `queue`) | *"maps the routine's approval_mode to the run's mode"*, *"the fire path and the resume path use the same mapping"* |
| A finished unattended run does not block the next occurrence | *"is not skipped as live once the unattended run finished"* |

Code: `apps/api/lib/agent/graph.ts` (the `queue` branch of the gate), `apps/api/lib/agent/dispatch.ts` (`routineApprovalMode`), `apps/api/lib/agent/execute.ts` (the resume path re-reads the routine's mode), `apps/api/lib/routines/scheduler.ts` (the fire path), `apps/api/lib/inngest/events.ts` (the widened payload).

### Step 2 — the occurrence creates a work task, then the run

| Behavior | Proving test (`apps/api/lib/routines/__tests__/routine-task.test.ts`, 14) |
|---|---|
| The identity of an occurrence is the **occurrence**, not the goal | *"is the occurrence, not the goal"*, *"gives two occurrences of the same routine two identities"*, *"derives a stable idempotency key from it"* |
| The task is created **first**; the run points at it | *"is created before the run, and the run points at it"* |
| The task carries the routine's own context (routine, thread, Bot, prompt) — never the model's | *"carries the routine's own context, never the model's"* |
| An occurrence is **one attempt** (`max_revisions: 0`) | *"is one attempt: the revision budget is zero"* |
| A retried fire **reuses** the task | *"reuses the same task when the same occurrence fires twice"* |
| The unique `(routine_id, scheduled_for)` still rejects the duplicate run | *"is still rejected by the unique (routine_id, scheduled_for) index"* |
| The task follows the run's outcome (`completed` / `failed`) | *"syncs the task of the occurrence with the run's outcome"*, *"syncs a successful occurrence as a success"* |
| The task's completion card is posted into the routine thread **once** | *"posts the task's completion card into the routine thread, once"* |
| Three consecutive failures auto-pause the routine | *"counts the failure and pauses the routine after three in a row"*, *"does not pause the routine before the third failure"* |
| The outcome is posted into the routine thread | *"posts the outcome into the routine thread"* |

Code: `apps/api/lib/routines/scheduler.ts` (`createRoutineTask`, `routineTaskRequestId`, `syncRoutineTask`), `apps/api/lib/agent/supervisor.ts` (`rootCriteriaFor` — the supervisor's own root task uses the task's criteria), migration `0032_routines_work_task.sql` (behavior-only; it adds `idx_work_tasks_routine_created`). **Applied to the real project.**

### Step 3 — six starter skills and an extended skill frontmatter

| Behavior | Proving test (`apps/api/lib/skills/__tests__/starter-skills.test.ts`, 19) |
|---|---|
| An old skill file parses **exactly as before** | *"keeps parsing an old skill file exactly as before"* |
| The four new frontmatter fields are read and round-trip | *"reads the four new fields"*, *"round-trips the four fields through compose → parse"* |
| A descriptive field can never **widen** the tool set | *"never lets optional_tools widen the tool set"* |
| The bundles are exactly the six the spec names | *"are exactly the six the spec names"*, *"each parse as a skill with a name and a description"* |
| Only **real** tool names are named | *"only name tools the server actually has"* |
| A skill whose backend is missing **states the degradation** (no invented mobile/visual findings) | *"the UX audit states the degradation instead of inventing findings"*, *"the code review states that it cannot run the tests"*, *"the outreach skill never claims it sent anything"* |
| The seed is **explicit and opt-in**; it never overwrites a skill the user has | *"seeds a skill that the user does not have yet"*, *"never overwrites a skill the user already has"*, *"never overwrites a file that is in the vault but not in the index"* |
| The seed is **safe to run twice** | *"is safe to run twice — the second run changes nothing"* |
| An invalid bundle is refused, not skipped silently; only a 404 counts as missing | *"refuses an invalid bundle instead of skipping it silently"*, *"treats only a 404 as a missing file"* |
| The assignment to Bots is additive and idempotent | *"attaches the skills additively"*, *"attaches each skill once"*, *"does nothing when no skill is named"* |

The six bundles live in `skills/<slug>/SKILL.md`: `ecommerce-prospect-research`, `website-ux-audit`, `seo-analysis`, `personalized-outreach`, `competitor-research`, `code-review`. The frontmatter gained `version`, `optional_tools`, `input_schema`, `output_format` — **descriptive only**; only `tools` narrows. Migration `0033_skills_metadata.sql` (the four `skills` columns). **Applied to the real project.**

**Live:** the seed was run against the real vault (`Aravind4670/vault`) and the real index — all six committed and indexed; a second `--confirm` run changed nothing (`already-indexed`, no overwrite). The six were attached to the two specialist Bots (`Emilan`, `Giti`) with `--assign-to`.

### Step 4 — capability cards for the lead

| Behavior | Proving test (`apps/api/lib/agent/__tests__/capability.test.ts`, 18) |
|---|---|
| A card carries the name, the role, the skills and a **short tool summary** | *"carries the name, the role, the skills and a short tool summary"*, *"summarizes a tool list without repeating it"* |
| A card never offers a tool a child may not call | *"never offers a tool a child may not call"*, *"keeps the core tools on every card"* |
| The prompt shows **one card per Bot of the pool** — and never a Bot outside it | *"shows a capability card per Bot of the pool"*, *"never names a Bot outside the pool"* |
| A card carries **no system prompt and no memory** | *"carries no system prompt and no memory"* |
| The lead is told a brief may not ask for what a Bot lacks | *"tells the lead that a brief may not ask for what a Bot lacks"* |
| A brief the Bot can do is accepted | *"accepts a brief the Bot can do"*, *"a brief the Bot can do is not refused"* |
| A brief that needs a missing **skill** or **tool** is refused | *"refuses a brief that needs a skill the Bot does not have"*, *"refuses a brief that needs a tool the Bot does not have"*, *"refuses a brief that names a tool no child may call"* |
| The **access** refusal (outside the roster) and the **capability** refusal are distinct | *"an access refusal is a Bot outside the roster"*, *"a capability refusal is a Bot that lacks the brief's skill"*, *"a capability refusal is a Bot that lacks the brief's tool"* |
| A Bot whose capability could not be read keeps its card (a transient failure must not refuse) | *"keeps a Bot whose capability could not be read"*, *"builds one card per specialist of the pool"* |

Code: `apps/api/lib/agent/capability.ts` (the cards, the prompt section, the check), `apps/api/lib/agent/supervisor.ts` (`buildDelegatePrompt`, `skills` in the delegate schema and in `toProposals`), `apps/api/lib/agent/delegation.ts` (the refusal), `refusalKind: "access" | "capability" | "proposal"` on the refusal run event.

**Live:** against the real database the cards show the name, the role, the skills (after the assignment) and the tool summary including the MCP tools; a Bot with no skills correctly reads `Skills: none`.

### Step 5 — the routine history chain and a once-only outcome push

| Behavior | Proving test (`apps/api/lib/routines/__tests__/routine-history.test.ts`, 12) |
|---|---|
| The history reads the **routine → task → run → children** chain | *"shows the routine → task → run → children chain"* |
| A failed occurrence shows its task as `failed` | *"shows a failed occurrence's task as failed"* |
| A routine that never fired has an empty history | *"is empty for a routine that never fired"* |
| The `not_executed` items and the summary line are read back | *"reads the items that were not executed"*, *"reads the summary line of a result"* |
| The push body carries the summary **and** the count | *"builds the push body from the summary and the count"*, *"carries the run's summary line and the count of the items not executed"* |
| One tap opens the run | *"opens the run with one tap"* |
| The push is **not** sent twice when the bookkeeping is retried | *"is not sent twice when the bookkeeping is retried"*, *"is taken by the first booking"*, *"is refused once the outcome is booked"* |

Code: `apps/api/lib/routines/history.ts` (`listRoutineRunHistory`, `notExecutedItems`, `runSummaryLine`, `routinePushBody`, `routineRunUrl`), `apps/api/lib/routines/scheduler.ts` (`claimRoutineOutcome` + the `routine_outcome` marker), `apps/api/app/api/routines/[id]/runs/route.ts`, `apps/mobile/src/components/routine-sheet.tsx` (the "Past runs" rows show the task status, the child count and the `not_executed` count, and open the run). **No new table** — every read is over `routines`, `work_tasks`, `agent_runs` and `run_events`.

### Step 6 — a deterministic end-to-end occurrence

The e2e (`apps/api/lib/routines/__tests__/routine-e2e.test.ts`, 7) runs the **production** code: the scheduler fires the occurrence, the supervisor graph delegates, the specialist children run the single-agent graph, the shared gate decides what may run, the unattended round books the proposals, and the outcome handler posts the summary and pushes it. Only four boundaries are stood in for: the **database** (an in-memory PostgREST-shaped client), the **model** (`MockLanguageModelV4` behind the existing provider hook), the **checkpointer** (`MemorySaver`) and the **tools** (a mock MCP runtime). No live web, no MCP server.

| Behavior | Proving test |
|---|---|
| The occurrence creates the task first, then the run; the run points at the task | *"creates the work task first, then the run"* |
| The Research stage's read runs through the **Phase 3C read rule** — it ran, and the timeline says why it needed no decision | *"runs the Research read through the Phase 3C read rule"* |
| Outreach proposes **two** mock sends and executes **neither** | *"proposes the two Outreach sends and executes neither"* |
| The round finishes **without parking** and the proposals are recorded as `not_executed` | *"finishes the round without parking and records the proposals as not_executed"* |
| The summary is posted into the routine thread and the push is sent **once** (a retry sends none) | *"posts the summary into the routine thread and pushes it once"* |
| The history shows the chain and the `not_executed` items | *"shows the routine → task → run → children chain in the history"* |
| The **next occurrence** fires (a second task, a second run) | *"fires the next occurrence"* |

The three test seams follow the existing `__setModelFactoryForTests` precedent and are additive: `__setSupabaseAdminForTests` (`lib/supabase/server.ts`), `__setAgentMcpLoaderForTests` (`lib/mcp/tools-loader.ts`), `__setCheckpointerForTests` (`lib/agent/checkpointer.ts`).

The e2e was **mutation-checked**: breaking the unattended booking in `supervisor.ts` (`return { notExecuted: accepted }` → `return {}`) fails 3 of the 7 assertions — it has teeth.

---

## 2. The suites and the live check

| When | API | Mobile |
|---|---|---|
| Before Phase 4 | 742/742 | 8/8 |
| After step 1 | 755 | 8/8 |
| After step 2 | 772 | 8/8 |
| After step 3 | 788 | 8/8 |
| After step 4 | 809 | 8/8 |
| After step 5 | 821 | 8/8 |
| **After step 6 (now)** | **828/828** | **8/8** |

`npm run typecheck` (API) is green; `npx tsc --noEmit` and `npx expo lint` (mobile) are green — the lint shows only the pre-existing warnings.

### The live check

`apps/api/scripts/check-phase4-live.ts` — the **real** database and the **real** provider model, with only the tools mocked (one mock read, one mock sensitive send; the mock server records every call and answers from a fixture — no live web, no real send). It ran twice on 2026-12-06; both times **14/14 checks passed**:

```
✔ the routine fired — due=1 fired=1 failed=0
✔ the occurrence created a work task and the run points at it — task=32f64e74-… run.work_task_id=32f64e74-…
✔ the task belongs to the routine and carries its prompt — status=completed
✔ the mock read ran — mcp_gmail_list_messages:{"folder":"inbox"}
✔ the read needed no decision (the Phase 3C read rule) — mcp_gmail_list_messages:verified-read-only
✔ the sensitive send never executed — nothing sent
✔ the unattended run opened no approval row — 0 rows
✔ the run never parked — status=succeeded
✔ the sensitive call is recorded as not_executed (tool + exact args) — {"to":"hr@example.com","body":"Following up on the job mail.","subject":"Follow-up"}
✔ the record carries the args the model asked for — to=hr@example.com digest=8ef09e7b74cd712541cd606d663fa023072b1e1f9ea8b2e78dd4e979ba4a8f8d
✔ the push was booked once — Short answer: — 1 item not executed
✔ the push says what was not executed — Short answer: — 1 item not executed
✔ a retried outcome sends no second push — 1 pushes
✔ the history shows the chain and the not_executed items — runs=1 task=32f64e74-… notExecuted=1
```

The model was the registry's **default chain** (the default id `google:gemini-3.6-flash`, with the fast model for the plan node) and the real provider key from `apps/api/.env.local` — no model was mocked. The check creates its own Bot, thread, routine, task and run, and **cleans up every row it created** (including the LangGraph checkpoints).

**Also live-verified in Phase 4:** the six starter skills committed to the real vault and indexed; a second seed run changed nothing; the six attached to the two specialist Bots; the capability cards read from the real database.

---

## 3. The exact Q3 behavior (two sentences)

In an unattended (routine-started) run, `queue` mode **never parks**: a sensitive call is **skipped** — it is recorded as `not_executed` (the tool, the exact args, the digest and the reason) on the run result and as a `run_events` entry, the model is told it was recorded and did not run, and the run continues. `deny` keeps today's behavior (the call becomes a proposal), neither mode ever creates an approval row or sets `awaiting_approval`, and an interactive run is unchanged.

---

## 4. What is **not** built, and why

| Not built | Why |
|---|---|
| **Executing a queued action later.** The `not_executed` items are a record, not a queue. | The record is what the user reads; "run these later" is a product decision (when, who, with which approval) that has not been made. The e2e and the live check prove the *record*, not an executor. |
| **A group-targeted routine.** A routine targets a Bot (`routines.agent_id`). | Decided (D-C): no `routines.group_id` — one Bot, one task, one run. |
| **Memory extraction for a durable run.** The routine outcome still dispatches the ordinary `chat/completed` extraction for the thread. | Durable-run memory scope (Bot/task scope) is Q6 and belongs to a later phase; extracting from a run's transcript needs its own scope rules. |
| **The workspace.** | Phase 5 (`0034_workspace.sql` → renumbered from `0033`). |
| **The legacy `(run, tool)` approval lookup removal.** | Phase 5, after the 24 h TTL drain. |
| **Any real send tool.** The live check's send is a mock that records the call and answers from a fixture. | A real send is a gated, user-approved action; Phase 4 only proves that the unattended path *does not* send. |
| **Automatic chat routing.** A routine posts into its own thread; it does not steer the chat. | Out of scope for Phase 4; the thread binding already exists. |
| **A second scheduler.** The Inngest `routine/tick` cron is still the only one. | Ground rule: extend, never duplicate. |
| **A device run.** | None has been possible since 3B — the manual device checklist lives in `docs/bots/phase-3c-report.md` §1.4 and still applies to the routine history row on the phone. |

---

## 5. New risks

| # | Risk | Why it matters | Guard today |
|---|---|---|---|
| 1 | **The `not_executed` list is a record, not a queue** — a user may read "1 item not executed" and expect it to run later. | The push says what did not happen; if the product never executes it, the wording must stay honest. | The push body names the count and the run opens the timeline; no text promises a later execution. |
| 2 | **A routine occurrence that fails before its first graph node leaves the task `pending`, not `failed`.** | The shared transition table has no `pending → failed`; the data-model doc lists the reconciler's transitions, so changing it would be a spec change. | The task is reused by the next attempt of the same occurrence (the idempotency key is stable), so it never piles up. **Needs a spec decision before the reconciler changes.** |
| 3 | **The failure window between the task insert and the run insert.** | A crash there leaves an orphan `pending` task and no run. | Closed by **reuse**: the next attempt of the same occurrence reuses the task; the unique `(routine_id, scheduled_for)` still rejects the duplicate run. |
| 4 | **The capability check reads the Bot's skills and tools at delegate time.** A stale or incomplete read could refuse a delegation that was possible. | A false refusal is visible (a run event), but it still costs a round. | The check runs **only when a card exists**; a transient read failure keeps the Bot in the pool with what is known. The refusal kinds (`access` / `capability`) tell the two apart. |
| 5 | **A starter skill is only as good as its tool availability.** The UX-audit bundle has no browser backend. | The skill must not invent mobile/visual findings. | The bundles state the degradation in their own text; the test asserts it. |
| 6 | **The seed writes to the user's real vault.** | A seed that overwrites a user's edited skill would destroy their work. | The seed is explicit, opt-in and user-initiated; it writes only a **missing** skill, never overwrites one, and a second run is a no-op. |
| 7 | **The e2e's mock model is scripted by prompt text.** | If the prompts change, the mock stops matching and the e2e fails loudly (it throws on an unexpected prompt) — but it is not a proof of the real model's behavior. | The **live check** covers the real model: same assertions, real provider, mock tools. |
| 8 | **The capability card shows the tool summary to the lead.** | A Bot's MCP tool names are exposed to the lead's prompt. | The names only (no schemas, no arguments), and only for Bots in the pool. |
| 9 | **The `routine_outcome` marker is a `run_events` row, not a transaction.** | Two concurrent bookings of the same occurrence could both claim it. | The booking is one step of one Inngest run, and Inngest runs the steps of a run in order. A marker write that fails **does not** block the outcome (a second push beats no push). |
| 10 | **The three test hooks swap global singletons.** | A test that leaks a hook would change the app's behavior in that process. | Each hook returns a restore function, and the e2e restores all of them in `after`. The hooks are never called by the app. |

---

## 6. Commits

| Commit | Step |
|---|---|
| `6113cd5` | Phase 4 step 1: an unattended routine run never parks (Q3) |
| `dba1a48` | Phase 4 step 2: a routine occurrence creates a work task, then a run |
| `440ee4a` | Phase 4 step 3: six starter skills and an extended skill frontmatter |
| `3a01193` | Phase 4 step 4: capability cards for the lead, capability and access refusals |
| `d520e38` | Phase 4 step 5: the routine history chain and a once-only outcome push |
| `006a456` | Phase 4 step 6: a deterministic end-to-end routine occurrence |
| `87f47ac` | Phase 4: a live check of the unattended routine run (real model, mock tools) |

**Phase 5 was not started.** The Phase 5 migrations are renumbered (`0033_workspace.sql` → `0034_workspace.sql`, `0034_approvals_drop_legacy_lookup.sql` → `0035_approvals_drop_legacy_lookup.sql`, a possible marker → `0036_*`) — the renumbering is recorded in `docs/bots/phase-1/migration-plan.md`.
