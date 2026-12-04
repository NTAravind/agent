# Phase 3B follow-up — report

**Branch:** `phase-3b` · **Date:** 2026-12-04 · **Status:** complete — suite green (**672/672** API, **8/8** mobile), **one live check** run against a real provider · **stopped before Phase 3C**.

Five steps, in order: an unattended run never parks on a batch (1), one expiry sweep (2), deterministic safeguards before the card (3), the minimal mobile card (4), docs housekeeping (5). Nothing else was touched: no Phase 3C, no routine changes beyond step 1, no workspace, no real send tool.

---

## 1. Per step: the behavior and the test that proves it

### Step 1 — an unattended (routine-fired) run never parks on a batch

| Behavior | Proving test (`apps/api/…`) |
|---|---|
| A routine-fired run with proposals **never parks and opens zero approval rows** | `lib/agent/__tests__/unattended-batch.test.ts` — *"a routine (scheduled / run now) run with proposals never parks and opens zero approval rows"* |
| An **interactive** run still parks on its batch | same file — *"an interactive run still parks on its batch"* |
| The proposals are recorded as **`not_executed`** on the run result | same file — *"the run result lists the proposals as not_executed"* |
| Merge reports them as **"not executed, needs approval"** | same file — *'merge reports them as "not executed, needs approval"'* |
| A round that proposed nothing finishes with no event and no state | same file — *"finishes a round that proposed nothing with no event and no state"* |
| A batch raised **before** the run was unattended still follows the decided/park rules | same file — *"still honours a batch that was already raised before the run was unattended"* |
| The run row's `routine_id` is what makes a run unattended (scheduled *and* "Run now") | same file — *"wires the run row's routine_id through to the approve-actions step"*, *"the routine's next occurrence is not skipped as live once the run finished"* |

Where the user finds the proposals: on the **run screen** — the run's result line says the round was *not executed, needs approval*, and the proposal list is in the run result (`result.not_executed`). There is **no card** for an unattended round (no row was raised), and no inbox entry — executing those proposals later is Q3, not built (§4).

### Step 2 — one expiry sweep (never one per item)

| Behavior | Proving test (`apps/api/…`) |
|---|---|
| The parent of a fully expired batch resumes **exactly once** through the existing `approval/decided` path | `lib/agent/__tests__/batch-sweep.test.ts` — *"resumes the parent of an expired batch exactly once"*, *"recovers a batch that was decided but whose resume never fired"* |
| A second tick is a no-op (the run was already claimed) | same file — *"a second tick is a no-op — the run was already claimed"* |
| It refuses to resume a run something else already resumed | same file — *"refuses to resume a run anything else already resumed"* |
| It **never touches** a batch with a pending, unexpired item | same file — *"leaves a partially decided, unexpired batch alone"* |
| A parked run with no batch is skipped | same file — *"skips a parked run that has no batch"* |
| The resumed round executes only approved items — none, when all expired | same file — *"the resumed round executes only approved items — none if all expired"* |
| It is **one** cron, not one per item: `approval-sweep`, `*/5 * * * *`, concurrency 1 | `lib/agent/batch-sweep.ts` (the sweep scans the runs, it never iterates items) + the cron registration in `lib/inngest/functions.ts` |

An expired row counts as **denied** (Phase 2's rule, unchanged): the sweep only resumes a batch whose rows are all decided or expired.

### Step 3 — deterministic safeguards, in code, before the card

| Behavior | Proving test (`apps/api/…`) |
|---|---|
| **Schema** check (the tool's own catalog schema) + **per-field 16 KiB** and **64 KiB total** size caps; an MCP tool (no server schema) is size-checked only | `lib/agent/__tests__/batch-safeguards.test.ts` — *"accepts args that fit and match the tool's schema"*, *"drops a proposal whose args fail the tool's schema"*, *"drops a field over the 16 KiB cap"*, *"drops args over the 64 KiB total cap"*, *"size-checks only when the catalog has no schema (MCP tools)"* |
| **Batch cap 25**, in proposal order | same file — *"caps the batch at 25 items, in proposal order"* |
| **Per-tool target extractors**: `send_email` → to/cc/bcc, `fetch_page` → url, plus a generic target-key fallback; normalized, deduped per proposal, never comma-split | same file — *"extracts to/cc/bcc from the mock send tool, normalized and deduped"*, *"reads the url for fetch_page and nothing else"*, *"falls back to the generic target keys for an unregistered tool"*, *"never splits a comma-joined string into addresses"*, *"extracts nothing for a tool with no outbound target"* |
| **`target_not_in_research`** when the target is absent from the round's recorded research (children's answers + the verifier's notes) | same file — *"flags a target that appears nowhere in the research"*, *"keeps a proposal whose target appears in the recorded research"* |
| An **empty corpus is not a pass** — omitting the evidence is what the check exists to catch | same file — *"flags against an empty corpus too — omitting evidence is not a pass"* |
| **`duplicate_target`** — a target shared by two proposals flags every proposal that carries it | same file — *"flags every proposal that shares a target"*, *"reports research absence before duplication"* |
| A dropped proposal is reported (one run event), never silently lost | `lib/agent/__tests__/approval-park.test.ts` — *"drops a schema-invalid proposal with one run event, not a row"*; `batch-safeguards.test.ts` — *"drops schema-invalid proposals and reports why"*, *"reports dropped proposals and raises nothing when all are dropped"*, *"raises the survivors when only some proposals are dropped"* |
| The flag reason rides in the row's `reason` as a trailing `[flag:…]` marker; **verify's verdict dominates** (no marker) | `batch-safeguards.test.ts` — *"round-trips a marker through the row's reason"*, *"lets verify's verdict dominate — no marker on a verify-flagged digest"*, *"writes the provenance flag into the row, marker and all"*, *"raises a verify-flagged row flagged with NO marker"* |
| **GET** returns the extracted targets and the flag reason | `lib/__tests__/approval-batch.test.ts` — *"shows a provenance flag on its item with the reason and targets (step 3)"* |
| **Approve-all requires `confirm: { count, distinctTargets }`**, checked server-side against the stored rows; a mismatch is rejected (`400`) | same file — *"approve-all requires a confirm that matches the batch (step 3)"*, *"counts distinct targets — not rows — in the confirm"*, *"counts only what approve-all will approve (decided rows are out)"*; endpoint source — *"approve-all carries the server-checked confirm through (step 3)"* |
| Approve-all **skips** a flagged row; a **provenance** flag can still be approved item by item (the user's override) and then **executes — that item only** | same file — *"approve-all skips a provenance flag and closes it as expired"*, *"lets a provenance-flagged item be approved item by item (override)"* (asserts *"the override executes only that item"* through `approvedCallsOf`) |
| The merge report counts an override-approved flag as **executed**, not flagged | `lib/__tests__/approval-batch.test.ts` — *"reports an override-approved provenance flag as executed, not flagged"* |

### Step 4 — the minimal mobile card

| Behavior | Proving test (`apps/mobile/…`) |
|---|---|
| The card shows every item with its **exact stored recipient** and its flag reason; the server's raw marker is never shown | `src/components/__tests__/approval-batch-card.test.tsx` — *"shows every item with its recipient, and the flag reason"* |
| Per-item **approve** → exactly one request | same file — *"approves one item with one request"* |
| Per-item **deny** → exactly one request | same file — *"denies one item with one request"* |
| A provenance-flagged item can be overridden item by item | same file — *"lets the user override a provenance flag item by item"* |
| **Approve all** opens a confirmation first — nothing is sent before it | same file — *"asks what approve-all means before it sends anything"* |
| The confirmation names the actions and the recipients (*"Approve 2 actions to 2 recipients?"*) and the request carries `confirm { count, distinctTargets }` | same file — *"sends one approve-all request with the count and the recipients"* |
| A load failure says what failed and offers a **retry** | same file — *"shows the failure instead of the batch, and offers a retry"* |
| A batch with nothing left to decide says so (no pretend-waiting) | same file — *"says so when nothing is left to decide"* |
| The card is reached from the run screen: the run's pending approvals that share a `batch_id` become **one card per batch**; approvals outside a batch keep the old inline card | `src/app/run.tsx` (`BatchApprovalSection`) |
| After every decision the card refetches the batch **and** the run | same file (`decide` → `load()` + `onChanged()`) |
| The batch push carries the run's `url`, so the app's existing notification handler opens the run screen | `apps/api/lib/agent/notifications.ts` |

The mobile app has **no test runner**. The test runs on node's own runner with `tsx` (already in the workspace) and a test-only tsconfig (`apps/mobile/tsconfig.test.json`) that aliases `react-native`, `lucide-react-native` and `expo-symbols` to stubs — React Native's sources are Flow and cannot be imported in node. **No dependency was added.** Run it with `npm test --workspace mobile`.

### Step 5 — docs housekeeping

| Change | Where |
|---|---|
| `0028`/`0029` are the Phase 3B migrations (both applied — they cannot be renumbered without a data migration); Phase 4/5 move to `0030`+, a possible Phase 6/7 marker to `0033_*` — **only the numbering changed** | `docs/bots/phase-1/migration-plan.md` (+ `phase-checklist.md`, `assessment.md` references) |
| Q5 marked **DECIDED**, with the decisions recorded | `docs/bots/phase-1/open-questions.md` |
| The behavior that now exists — the safeguards and their marker, the approve-all confirm, the unattended `not_executed` path, the one sweep, the minimal card | `docs/AGENT_HARNESS.md` §7.4 / §7.5, the file map and the invariants (16–19) |
| The 3B report's open numbering conflict marked resolved | `docs/bots/phase-3b-report.md` |

---

## 2. The suites, before and after

| Point | API (`npm test`) | Mobile (`npm test`) |
|---|---|---|
| Phase 3B baseline (before this follow-up) | **621/621** | — (no runner existed) |
| after step 1 | 630/630 | — |
| after step 2 | 637/637 | — |
| after step 3 | 671/671 | — |
| after step 4 (the server confirm refinement + the card) | **672/672** | **8/8** |
| now (2026-12-04) | **672/672** | **8/8** |

Static checks, now: `apps/api` `npm run typecheck` **clean**; `apps/mobile` `npx tsc --noEmit` **clean**; `npx expo lint` **0 errors** (37 warnings, all pre-existing and none in the new files); `apps/api` eslint on the new live-check script **clean**.

---

## 3. The live check

`npm run check:batch --workspace api` → `node --env-file=.env.local --import tsx scripts/check-batch-live.ts` (`apps/api/scripts/check-batch-live.ts`). Run **2026-12-04**; **9/9 checks passed**.

**What actually ran**

| | |
|---|---|
| Providers with a key | google, groq, openrouter |
| Model | `google:gemini-3.6-flash` (the registry default) — **both** calls |
| Research step (real model, no tools) | answered with exactly `ada@example.com` and `grace@example.com` — this answer is the round's corpus |
| Outreach step (real model, mock `send_email` tool with **no executor**) | **3 tool calls**: `ada@example.com`, `grace@example.com`, `stranger@example.com` |
| Proposal builder (the real one) | 3 proposals, 0 rejected |
| Batch raise (the real one, in-memory store) | **3 rows, 0 dropped** by the safeguards |
| Card view (the real one) | 3 decidable items, 0 verify-flagged, 3 pending; the third carries `flagReason: target_not_in_research` |
| Approve-all scope (the client's rule) | **2 items, 2 distinct targets** — the flagged one is out |
| A deliberately wrong confirm (`count + 1`) | **rejected, 400** |
| The correct confirm | accepted; the plan writes 3 rows (2 approved + the flagged one closed as expired) |
| The real tool round (`tool_gate → tool_exec`) | **2 mock sends** (`ada@`, `grace@`), **2 approvals consumed, once each**, **no local effect key** |

**Differences from the mock (deterministic) results — and what they mean**

1. **The live model chose the recipients; the mock never did.** The suite's proposals are fixtures; here the model decided to send to the third address too — precisely the case the provenance flag exists for, and the flag fired on it.
2. **The mock e2e test expects 0 flags because its corpus is empty.** An empty corpus is *not* a pass in the live run: the research answer was a real corpus, so the unresearched address was caught and the two researched ones passed.
3. **The mock send tool is a different shape.** The suite's mock is `create_task` (creation-shaped, so the round derives the execution key `K` and the ledger records an effect); the live mock is an **external** `send_email`, and ADR §8 says only creation-shaped tools get a local key — a real external send passes `K` to its provider instead. So the live run shows **2 sends, 2 consumed approvals, 0 ledger entries**. The approval consume still happened exactly once per executed call.
4. **The live run uses the real provider path** (model id, fallback chain, usage recording); the suite fakes the model entirely. The safeguards, the batch, the card, the planner and the tool round are the **same code** in both.

**What the live check did *not* do**: it wrote **no database row** and sent **no** email — the stores are in-memory fakes. The batch path has still never met a real `approvals` row in production.

---

## 4. What is still not built

- **Q3 — executing an unattended round's proposals later.** The proposals are recorded as `not_executed` on the run result; there is no "approve these later" flow, no card, no inbox entry for them. The round is finished and the proposals are readable, not runnable.
- **A real send tool.** No external send tool exists — `send_email` is a mock that only records. A real one must be registered as sensitive and pass `K` to its provider (ADR §8).
- **The Phase 6 UI.** The **global approvals inbox** (every batch, history, filters, bulk actions) is not built. The card exists only on the **run screen**; there is no approvals tab, no batch history, no "undo", and no approve/deny from the notification itself.
- **A device run of the card.** The component test renders through `react-dom/server` with stubs; the real press handling, the pull-to-refresh and the notification-tap → run-screen path are unverified on a device.
- **Phase 3C and everything after it** — untouched, as agreed.

---

## 5. New risks

1. **The provenance check is a substring match against the corpus.** An address the model paraphrases (`ada at example dot com`) is flagged even though it is the researched one; an address that merely appears somewhere in the corpus (quoted in an unrelated note) passes. The live run echoed the addresses exactly, so no false positive appeared — that is luck, not a guarantee. **Mitigation**: the flag is an override (the user can approve the item), not a hard block.
2. **The batch path has never met a real database row.** The live check used in-memory stores; the production `approvals` rows, the park/resume and the sweep are exercised only by fakes. The first real batch is still the first contact with the real table.
3. **A stale approve-all confirm fails loudly.** If the sweep expires an item between the card's render and the tap, the server recomputes the scope and rejects the request with `400` — safe, but the user sees an error instead of a refreshed card.
4. **The flag reason is a convention in free text** (`reason` ends with `[flag:…]`, parsed by an anchored regex). The rationale is server-written, so the risk is low — but it is a convention, not a schema.
5. **The unattended branch keys off `routine_id`.** A routine-fired round now finishes without a card, so the user sees a finished run and no approval anywhere — the merge line (*"not executed, needs approval"*) and the run result are the only traces until Q3 exists.
6. **The sweep can wake a run the user never touched** (every 5 minutes, a batch that fully expired resumes its parent, which then merges). The cost is one model call per expired batch.
7. **The mobile card's request shape is coupled to the server's scope rule** (client and server both count the unflagged pending rows). The two implementations agree today and the server re-checks the numbers, so a drift shows up as a `400`, not as a wrong approval.

---

## 6. The commits

| Commit | Step |
|---|---|
| `55feced` | step 1 — an unattended run records `not_executed` instead of parking |
| `e5f25b4` | step 2 — one `approval-sweep` cron |
| `e8ea690` | step 3 — the deterministic batch safeguards |
| `1aa30fc` | step 4 (server) — the approve-all confirm counts what it will approve |
| `358cb14` | step 4 — the minimal mobile batch card |
| `9a95bce` | step 5 — docs housekeeping |
| `4e06e12` | the live check (a real model, a mock send tool) |

**Stopped here, as agreed — waiting for approval before Phase 3C.**
