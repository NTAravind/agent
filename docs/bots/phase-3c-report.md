# Phase 3C — report

**Branch:** `phase-3b` · **Date:** 2026-12-05 · **Status:** complete — suite green (**742/742** API, **8/8** mobile), **one live check** against a real provider and **one real-database check** against the real Supabase project · **stopped before Phase 4**.

Three parts, in order: **Part A** — the batch hardening (A1 the provenance corpus, A2 the typed flags, A3 the real-database check); **Part B** — the MCP tools stay available in the late rounds (Q7, decided); **Part C** — the MCP read-tool approval defaults for unattended runs. Nothing else was touched: no second orchestrator, no new scheduler, no Phase 4 work, no real send tool.

---

## 1. Part A — the batch hardening

### A1 — the provenance corpus comes from the raw tool output

The corpus is the **candidate targets extracted at execution time from the raw output of the tools that fetched external data** (`fetch_page`, `web_search`, and read-only MCP tools). It is never a child's summary, a rationale, or any model text. Only the extracted candidates are stored (on the child's `work_task.result.observed_targets`, capped) — never a page body. The comparison is **exact after normalization**, never a substring match.

| Behavior | Proving test (`apps/api/lib/agent/__tests__/provenance.test.ts`) |
|---|---|
| An address that is in the **raw fetched page** passes | *"passes a target that is in the raw fetched page"* |
| An address that is **only in the model's summary** is flagged | *"flags a target that is only in the model's summary"* |
| A **paraphrased** address is flagged — exact equality, not a substring | *"flags a paraphrased address — exact equality, not a substring"* |
| A **partial** address (a prefix of the observed one) is flagged | *"flags a partial address — a prefix of the observed one is not it"* |
| `Ada@Example.com` and `ada@example.com` **match** | *"lowercases an address, so Ada@Example.com is ada@example.com"*, *"matches the same address written differently"* |
| `mailto:` + trailing punctuation **normalizes** to the same target | *"strips mailto: and the punctuation around an address"*, *"matches a mailto: link with trailing punctuation"* |
| The address a **hostile page** talked the model into adding (in the model's text only) is flagged | *"flags the address a hostile page talked the model into adding"* |
| An **empty corpus is not a pass** — everything is flagged | *"flags everything when the corpus is empty — no evidence is not a pass"* |
| Only a tool that **fetched external data** is evidence; a mutating tool's output is not | *"only a tool that fetched external data is evidence"* |
| The **scan and the candidates of one result** are capped | *"caps the scan and the candidates of one result"* |
| What one attempt stores, and what one scope's corpus holds, is capped | *"caps what one attempt stores"*, *"caps what one scope's corpus holds"* |
| The normalization rules themselves (URL host casing, phone formats) | *"lowercases a URL's host but keeps its path"*, *"normalizes phone formats to their digits"* |
| Only the candidates are kept — never the page body | *"keeps only the candidates — never the page body"* |

Where the code lives: `apps/api/lib/agent/provenance.ts` (the extractor + the corpus), `apps/api/lib/agent/targets.ts` (the normalization), `apps/api/lib/agent/proposals.ts` (the storage on the work-task result), `apps/api/lib/agent/approval-batch.ts` (the corpus is read back for the root scope).

### A2 — the flag is typed, not free text

The row carries `approvals.flags` — a jsonb array of `{code, detail?}` with a **closed** code set owned by the shared schema: `target_not_in_research`, `duplicate_target` (the user's per-item override), `verifier_flagged` (never decidable). `flagged` stays as the boolean "this row is held back". The old `[flag:…]` marker in `reason` is read as a **fallback only** — it is no longer written.

| Behavior | Proving test |
|---|---|
| The provenance flag is written as a **typed** flag | `lib/agent/__tests__/batch-safeguards.test.ts` — *"writes the provenance flag into the row as a typed flag"* |
| Verify's verdict dominates, as the typed code `verifier_flagged` | same file — *"lets verify's verdict dominate — the typed flag is verifier_flagged"* |
| Every existing flag behavior against the typed field (kept / not-in-research / empty corpus / no target / duplicates / order) | same file — *"keeps a proposal whose target the round observed"*, *"flags a target the round never observed"*, *"flags against an empty corpus too — omitting evidence is not a pass"*, *"never flags a proposal with no outbound target"*, *"flags every proposal that shares a target"*, *"reports research absence before duplication"* |
| A verify-flagged row is raised with the verifier's typed flag and is **never decidable** | same file — *"raises a verify-flagged row with the verifier's typed flag"*; `lib/__tests__/approval-batch.test.ts` — *"refuses a verify-flagged item, and 'all' skips it"* |
| A deterministically flagged row is **individually decidable** (the override) and is **out of approve-all** | `lib/__tests__/approval-batch.test.ts` — *"lets a provenance-flagged item be approved item by item (override)"*, *"approve-all skips a provenance flag and closes it as expired"* |
| An override-approved flag counts as **executed**, not flagged | same file — *"reports an override-approved provenance flag as executed, not flagged"* |
| The GET returns the typed flags | same file — *"shows a provenance flag on its item with the reason and targets (step 3)"* |
| **An old row that carries only the legacy text still renders a flag** | same file — *"renders the flag of an old row that only carries the legacy text (A2)"* |
| The card renders the flag as a **reason** and never shows the raw marker | `apps/mobile/src/components/__tests__/approval-batch-card.test.tsx` — *"shows every item with its recipient, and the flag reason"* (asserts `doesNotMatch(/\[flag:/)`) |
| The user can still override a flagged item on the phone | same file — *"lets the user override a deterministically flagged item item by item"* |

Migration `0030_approval_flags_typed.sql`: additive, idempotent (`ADD COLUMN IF NOT EXISTS … DEFAULT '[]'`), with a rollback (`drop column if exists flags`) and a backfill (the legacy marker rows get their code; a `flagged` row without a marker becomes `verifier_flagged`). **Applied to the real project** — see §1.3.

### A3 — the real database, the real route, a real JWT

Migrations applied to the **real** Supabase project (`jygslsiqxjacwnwmfsgn.supabase.co`):

| Migration | Output |
|---|---|
| `0030_approval_flags_typed.sql` | `ALTER TABLE` · `UPDATE 0` (no row carried the legacy marker) · `UPDATE 0` · `UPDATE 0` · `NOTIFY` |
| `0031_mcp_read_only_trust.sql` | `ALTER TABLE` · `COMMENT` · `ALTER TABLE` · `COMMENT` · `UPDATE 0` (the `approval_override` backfill: no permission row's approval differed from the tool's then-current catalog default, so no user decision was inferred) · `UPDATE 20` (the catalog-default reset: 20 rows had a name-derived default of `false` and are now `true`) · `NOTIFY` |

After the apply: `approvals.flags` exists (`jsonb`, default `[]`); `mcp_tools.annotations` exists; `agent_mcp_tool_permissions.approval_override` exists; **99 of 99** `mcp_tools` rows now have `approval_required_default = true` (the reset — names and descriptions are not a signal); 24 permission rows, **0** with an override (the backfill found no user decision to preserve — every seeded row mirrored its tool's default).

The check script — `npm run check:batch-db --workspace api` (`apps/api/scripts/check-batch-db.ts`) — runs the whole batch decision against the real project and prints exactly what ran. **19/19 checks passed** (2026-12-05):

```
Inngest receiver: http://127.0.0.1:54078
Project: jygslsiqxjacwnwmfsgn.supabase.co
✔ the Phase 3C columns are in the database — approvals.flags
✔ a real user JWT is minted and verified by the auth server — ntaravindnarayanan7@gmail.com → 6f21cb57-fe9c-41fc-a06a-6ca59a6ed9d3
✔ the provenance corpus comes from the raw tool output — ada@example.com, grace@example.com
✔ the real batch is raised in the database — batch b2612c8f-… — 3 row(s), 0 dropped
  · row 81bde25b — send_email → ada@example.com — pending — flags []
  · row 6180682c — send_email → grace@example.com — pending — flags []
  · row d76a514d — send_email → stranger@example.com — pending — flags [{"code":"target_not_in_research"}]
✔ the unresearched recipient is flagged in the real row — the typed flag is on the row
✔ the real route serves the card to the JWT's user — HTTP 200
  · card: 3 decidable, 0 flagged
✔ an unknown batch is a 404 — HTTP 404
✔ a wrong approve-all confirm is rejected and writes nothing — HTTP 400
✔ the rejected request left every row pending — pending, pending, pending
✔ the real route records the decision — HTTP 200 — wrote 3
  · row 81bde25b — approved — decided 2026-12-05T08:48:18.978+00:00
  · row 6180682c — denied  — decided 2026-12-05T08:48:18.978+00:00
  · row d76a514d — approved — decided 2026-12-05T08:48:18.978+00:00
✔ the database holds the decision — approved, denied, approved
✔ the route asked for the resume — approval/decided
✔ a replayed decision writes nothing and does not resume again — HTTP 200 — wrote 0
✔ only the approved items become calls — ada@example.com, stranger@example.com
✔ the gate passes the approved items with their approval — 2 call(s)
✔ the approved items executed exactly once — 2 mock send(s): ada@example.com, stranger@example.com
✔ the denied item never ran — denied grace@example.com — sent: ada@example.com, stranger@example.com
✔ each executed approval was consumed exactly once — 2 consumed
✔ a consumed approval never authorizes a second execution — the gate found no authorization
```

**What was real, and what was not.** Real: the Supabase project, the `approvals` rows, the work tasks and the runs, the **user JWT** (minted by the auth server through a magic link, exchanged for a session, verified by the route's own `requireUser`), the **route** (`GET`/`POST /api/approvals/batch/:batchId` — the real handler, the real owner scoping, the real confirm recomputation), the **resume** (the real `tool_gate` re-reading the decided rows and the real `tool_exec` consuming each approval exactly once), and the `approval/decided` event the route sends (caught by a local receiver standing in for the Inngest cloud). **Not** real: the send itself — the mock `send_email` tool records the call and sends nothing.

The script removes what it created (the rows, the two runs, the two tasks) unless `KEEP_ROWS=1`.

### A4 — the device checklist (**not** verified — no device run was possible)

**No device run was performed.** The card is exercised by a component test through `react-dom/server` with stubs; the real press handling, the pull-to-refresh and the notification-tap → run-screen path are unverified on a device. The manual steps a device run must cover:

1. **Notification tap → run screen** — fire a delegated round that raises a batch; tap the push notification; the app opens the run screen and shows **one** card for the batch (not one card per item).
2. **Per-item decision** — approve one item (one request, one row decided), deny another (one request); the card refetches the batch *and* the run and the counts change.
3. **Approve-all confirm** — tap "Approve all": the confirmation names the actions and the recipients *before* anything is sent; approve it; only the unflagged pending items are approved; a flagged item stays out.
4. **Stale confirm after expiry** — render the card, let the 24 h TTL expire the items (or wait for the sweep), then tap "Approve all" with the old confirm: the server recomputes the scope and rejects it (`400`) rather than approving an expired item; the card reloads and says there is nothing left to decide.

---

## 2. Part B — the MCP tools stay available in the late rounds (Q7, decided)

**The policy.** From round 2 on, a late-round MCP tool is offered only when **all** of these hold:

1. **named** — in the task brief's `allowed_tools` (a delegated child) or in the agent's own enabled MCP set (not delegated);
2. **in the ceiling** — the delegation ceiling still applies, exactly as in the early rounds;
3. **enabled** — the runtime only carries the tools the agent has enabled and no permission has blocked;
4. **under the cap** — at most **8** by default (`MCP_LATE_ROUND_CAP`), hard maximum **12**.

The final round of a step still offers **no** tools. Group tools remain always-on. A skill may only **narrow** the late-round set. The late-round tools go through the **same** `tool_gate` / `tool_exec` as any other call — being offered is not being trusted.

**The cap's ordering rule.** The truncation is deterministic: the **MCP runtime's own order** first (`loadAgentMcpTools` sorts the no-approval tools first, then by `serverSlug:name`), then the brief's order. The same agent, the same brief and the same cap always yield the same late-round tool set.

**`max_tool_rounds` is now enforced end-to-end.** It was in the brief but the graph always used the constant `MAX_TOOL_ROUNDS_PER_STEP = 4` — the brief could not shorten a step's rounds. It is now plumbed through `runPolicy` into the graph.

| Behavior | Proving test (`apps/api/lib/agent/__tests__/late-tools.test.ts`) |
|---|---|
| The cap **defaults to 8** | *"defaults to 8"* |
| `MCP_LATE_ROUND_CAP` is read and **clamped to the hard max 12** | *"reads MCP_LATE_ROUND_CAP and clamps it to the hard max"* |
| The named + enabled + in-ceiling tools are kept **up to the cap** | *"keeps the named, enabled, in-ceiling tools up to the cap"* |
| An **unnamed** tool is left out | *"leaves an unnamed tool out"* |
| A tool **outside the ceiling** is left out (and a forced call is refused) | *"leaves a tool outside the ceiling out"*, *"never offers a late MCP tool outside the ceiling"* |
| The cap **truncates in the runtime's order** — the first ones stay | *"truncates in the runtime's order — the first ones stay"* |
| The same inputs always give the same list | *"is deterministic: the same inputs always give the same list"* |
| The late MCP tools are **offered** in a late round | *"offers the late MCP tools in a late round"* |
| The **final round offers nothing** | *"offers nothing in the final round"* |
| The rounds **end at the brief's own limit** | *"ends the rounds at the brief's own limit (Phase 3C)"* |
| **No named MCP tool → today's behavior is unchanged** | *"keeps today's behavior when no MCP tool is named"* |
| A skill **narrows** the late MCP tools away | *"lets a skill narrow the late MCP tools away"* |
| A skill **cannot add** a late MCP tool the server did not offer | *"does not let a skill add a late MCP tool the server did not offer"* |
| A **multi-round fixture with a mock MCP read tool in round 3 succeeds** — the call is read through the MCP tool and executed through the gate | *"reads through the MCP tool in round 3 and executes it through the gate"* |
| The MCP tools stay **out of the built-in set** and **in the runtime's order** | *"keeps the MCP tools out of the built-in set and in the runtime's order"* |

---

## 3. Part C — the MCP read-tool approval defaults

**The exact accepted signals.** An MCP tool may run without a decision in exactly two cases:

1. **the user's own setting** — the per-agent permission row carries an **explicit** `approval_override` (`TRUE` = approval required, `FALSE` = no approval, `NULL` = no choice); or
2. **the verified read-only signal** — the server is on the **verified catalog** (`mcp_servers.is_verified`), the tool carries the server's own **`readOnlyHint` annotation**, **and** the existing risk classifier's own verdict is **low risk**.

The precedence (`apps/api/lib/mcp/approval-default.ts`): **high risk → the user's setting → the verified read-only signal → the catalog default**. A user's setting always wins, in both directions.

**What is never auto-trusted:**

- a tool's **name** or **description** (a remote server writes its own prose — a tool called `read_messages` may be anything);
- an **unverified** server's `readOnlyHint`;
- a **mutating** tool whose classifier disagrees with the annotation;
- a tool the classifier does not call **low risk** — medium and high both keep the approval (high risk always needs a human, whatever it carries);
- a **seeded** permission row — attaching an integration writes one per tool with the catalog default, and that is *not* a user choice (it lives in `approval_override = NULL`, so it never freezes the server's judgement);
- any **unknown annotation key** (only the known boolean hints and a short title survive `parseToolAnnotations`).

**The audit trail.** The server's annotations are cached at discovery (`mcp_tools.annotations`) so a later run can re-derive the classifier's verdict without asking the server again; the annotations are **claims**, never decisions. A tool that ran without a decision records an **`approval_waived`** run event (`{tool, server, basis, reason}`), and the mobile run screen renders it.

**The API.** `GET /api/mcp/agents/[agentId]/tools` and `GET /api/mcp/agents/[agentId]/servers` return the effective `approvalRequired` plus `approvalBasis` / `approvalReason`. `PUT /api/mcp/agents/[agentId]/tools` takes an **optional** `approvalRequired`: **present** = an explicit decision (written to `approval_override`), **absent** = keep what the user chose — an enabled-only toggle must never freeze the server's judgement. The attach route (`POST …/servers`) seeds the permission rows with `approval_override: null` and preserves an existing user's override. High risk forces approval `true`.

**Where the user sees it.** The MCP screen (`apps/mobile/src/app/mcp/[id].tsx`) sends `approvalRequired` **only** when the approval switch itself changes — the enabled toggle (`agent-tools-sheet.tsx`) sends nothing, so switching a tool on or off never overwrites a decision. The run screen renders the `approval_waived` event.

| Behavior | Proving test (`apps/api/lib/mcp/__tests__/approval-default.test.ts`) |
|---|---|
| A verified server + `readOnlyHint` + low risk runs **without** approval | *"runs without approval: a verified server, its read-only hint, low risk"* |
| An **unverified** server's read-only hint is not trusted | *"keeps the approval when the server is not on the verified catalog"*, *"never trusts a read-only hint without a verified server"* |
| A tool that only **looks** like a read (name/description) still needs approval | *"keeps the approval when a tool only LOOKS like a read"*, *"keeps the approval for a tool that only looks like a read"* |
| **No annotation at all** → the catalog default | *"keeps the approval when there is no annotation at all"* |
| A **mutating** tool that claims to be read-only is not trusted when the classifier disagrees | *"does not trust a mutating tool that claims to be read-only"* (destructive verb → high), *"does not trust a write tool that claims to be read-only"* (write verb → medium), *"never trusts a read-only hint the classifier disagrees with"* |
| **High risk** always needs a human, whatever it carries | *"keeps the approval for a high-risk tool, whatever it carries"*, *"loses to high risk — a high-risk tool always needs a human"* |
| The user's **"no approval"** wins | *"wins in the 'no approval' direction"* |
| The user's **"approval required"** wins | *"wins in the 'approval required' direction"* |
| A **seeded** permission row is not a decision | *"is not a decision when the row was merely seeded from the catalog"*, *"does not let a seeded permission row freeze the server's judgement"* |
| The catalog default is approval-required | *"defaults to approval-required"* |
| Every basis carries a **reason** | *"says why — every basis carries a reason"* |
| The annotations read back are **sanitized**: only the known hints, booleans only, a capped title | *"keeps only the known hints"*, *"drops a hint that is not a boolean"*, *"is null for anything that is not an object"*, *"caps a hostile title"* |

| Behavior | Proving test (`apps/api/lib/mcp/__tests__/tools-loader-approval.test.ts`) |
|---|---|
| The loader's effective decision for a verified read-only tool | *"runs a verified read-only tool without approval"* |
| A read-looking tool, an unverified server's read, a high-risk tool | *"keeps the approval for a tool that only looks like a read"*, *"keeps the approval for an unverified server's read-only tool"*, *"keeps the approval for a high-risk tool"* |
| The user's setting wins in both directions | *"lets the user's 'approval required' win over the trusted signal"*, *"lets the user's 'no approval' win over the catalog default"* |
| A seeded row does not freeze the server's judgement | *"does not let a seeded permission row freeze the server's judgement"* |
| The runtime's order puts the no-approval tools first | *"orders the tools with the no-approval ones first (the cap keeps them)"* |

| Behavior | Proving test (`apps/api/lib/agent/__tests__/mcp-read-approval.test.ts`) |
|---|---|
| A trusted read runs **without a decision in the routine's `deny` mode** (unattended, auto-deny) | *"runs without a decision in the routine's deny mode"* |
| A trusted read runs **without a decision in the routine's `queue` mode** (and in the interactive mode) | *"runs without a decision in the routine's queue mode"* |
| The read passes the gate, is **not** recorded as a proposal, and opens **no** approval row | same test (assertions on the gate's result) |
| A tool that still needs approval is **proposed** in `deny` mode | *"still asks about a tool that needs approval"* |
| The timeline records the waiver **with its basis** | *"records the read that ran without approval — and why"* (asserts `basis: "verified-read-only"`, the server and a non-empty reason) |
| Nothing is recorded for a call that was never approved | *"records nothing for a tool that was not approved"* |

---

## 4. The suites, before and after

| Point | API (`npm test`) | Mobile (`npm test`) |
|---|---|---|
| Phase 3C baseline (`8e82e84`, before this phase) | **672/672** | **8/8** |
| after A1 (the provenance corpus) | 692/692 | 8/8 |
| after A2 (the typed flags) | 692/692 | 8/8 |
| after Part B (the late-round MCP policy) | 710/710 | 8/8 |
| after Part C (the MCP approval defaults) | **742/742** | **8/8** |
| now (2026-12-05) | **742/742** | **8/8** |

Each row was measured at that commit (a throwaway worktree for the earlier ones). A2 added no net new test: it moved the existing flag tests onto the typed field and added one — the legacy row that must still render a flag.

Static checks, now: `apps/api` `npm run typecheck` **clean**; `apps/mobile` `npx tsc --noEmit` **clean**; `npx expo lint` **0 errors** (37 warnings, all pre-existing and none in the new files).

---

## 5. The live checks

### The real-provider check

`npm run check:batch --workspace api` (`apps/api/scripts/check-batch-live.ts`) — **11/11 checks passed** (2026-12-05, `google:gemini-3.6-flash` for both calls).

| | |
|---|---|
| Research step (a **real model**) | the model fetched the mock page through the `fetch_page` tool; the corpus was built from **that tool's raw output** — `ada@example.com`, `grace@example.com` |
| Outreach step (a real model, the mock `send_email` tool with **no executor**) | **3 tool calls**: `ada@`, `grace@`, `stranger@` |
| Proposal builder / batch raise | 3 proposals, 0 rejected; **3 rows**, 0 dropped |
| The safeguards | the unresearched recipient was flagged (`target_not_in_research`) — the flag fired on the real model's third choice |
| The card / the approve-all scope | 3 decidable, 0 verify-flagged; approve-all covers **2** items and **2** distinct targets — the flagged one stays out |
| A deliberately wrong confirm | rejected, `400` |
| The real tool round | **2 mock sends** (`ada@`, `grace@`), **2 approvals consumed, once each**, no local effect key (an external send has no local `K`) |

This check writes **no database row** and sends **no** email — its stores are in-memory fakes.

### The real-database check

`npm run check:batch-db --workspace api` — **19/19 checks passed** — §1.3 above. The rows it created were removed.

---

## 6. What is still not built

- **A device run of the card** — §1.4. The card is proven by a component test and by the real-database check; the touch path is not proven.
- **The Phase 6 UI** — the global approvals inbox (every batch, history, filters, bulk actions), the batch history and "undo". The card exists only on the **run screen**.
- **Q3 — executing an unattended round's proposals later** — unchanged from the 3B follow-up: the proposals are recorded as `not_executed` on the run result; there is no "approve these later" flow. (Part C narrows what a routine may do *without* asking; it does not add a way to ask later.)
- **A real send tool** — `send_email` is a mock that only records. A real one must be registered as sensitive and pass `K` to its provider (ADR §8).
- **The server-side effect of the trusted read** — a read-only MCP call has no local idempotency key (only creation-shaped tools get one), so a retry after a crash re-reads. That is acceptable for a read, and nothing was changed to make it otherwise.
- **Phase 4 and everything after it** — untouched, as agreed.

---

## 7. New risks

1. **The verb scan is the only cross-check on a verified server's `readOnlyHint`.** A server on the verified catalog that annotates a **mutating** tool `readOnlyHint: true` is caught only when its name or description contains a destructive/write verb (`delete`, `send`, `update`, …). A server that deliberately avoids those words in both the name and the description would pass the classifier as low risk and the tool would run unattended. The trust in `is_verified` is the real mitigation — a verified server is a server *we* chose — but the classifier is a heuristic, not a proof. **Mitigation**: the user can override any tool in either direction (`approval_override`), and every waiver is on the timeline as an `approval_waived` event.
2. **The catalog default moved — in the safe direction, but visibly.** The old default was derived from the tool's name and description, so tools named `read_*` used to be approval-free. `0031` reset every catalog row without a read-only annotation to approval-required: **99 of 99** tools now require approval until the next discovery stores a real annotation. A user who attached an integration before this change will find its reads asking for approval again until the server is re-discovered.
3. **A hand-edited permission row is not a decision.** The `approval_override` backfill runs **before** the catalog defaults are reset, so a row that genuinely differed from the default became an explicit override and a seeded row did not. A row seeded *after* the migration carries `NULL` and behaves correctly. If someone hand-writes `approval_required` without touching `approval_override`, the server's judgement wins — the safe direction, but it can surprise an operator who expected the column to be authoritative.
4. **The provenance corpus is only as good as the tools that fetched the data.** A round that decides an address from **model knowledge** (no fetch) is flagged as not-in-research — correct, but noisy. The flag is an override (the user can approve the item), not a hard block, so a legitimate address from memory costs a tap.
5. **A hostile page that literally carries an address vouches for it.** The corpus says "the page carried this target", not "the page endorsed it". A page that lists `victim@example.com` as a contact makes that address pass the provenance check. The check is about *where the address came from*, not about whether sending to it is wise.
6. **The late-round cap is a count, not a cost.** Eight late-round MCP tools can each be an expensive remote call. The cap bounds the *number* of offered tools; it does not bound what they cost.
7. **A stale approve-all confirm still fails loudly.** If an item expires between the card's render and the tap, the server recomputes the scope and rejects the request with `400` — safe, but the user sees an error instead of a refreshed card.
8. **`MCP_LATE_ROUND_CAP` is read from the environment at call time** — a misconfigured value falls back to 8, and anything above 12 is clamped. There is no UI for it; it is an operator knob.

---

## 8. The commits

| Commit | Part |
|---|---|
| `1e6bf16` | A1 — the provenance corpus comes from the raw tool output |
| `179c6aa` | A2 — typed flags instead of a marker in the rationale |
| `ab03b66` | Part B — the MCP tools stay available in the late rounds |
| `87a1a24` | Part C — a trusted MCP read needs no approval |
| `7dd6974` | A3 — the real-database check for the batch flow |
| `ef69f46` | the docs — the harness, the migration plan, Q7 |
| `725a4b3` | this report |

The Phase 4/5 migrations move to `0032`+ and a possible Phase 6/7 marker to `0035_*` (`docs/bots/phase-1/migration-plan.md`); only the numbering changed.

**Stopped here, before Phase 4, as agreed.**
