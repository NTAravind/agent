# Phase 6A — the report

**Branch:** `phase-6a` · **Date:** 2026-12-06 · **Status:** Phase 6A complete (steps 0–7 + the report). **Phase 6B and Phase 7 are not started.**

Phase 6A turned the Bot-centric screens into **real reads**: no placeholder rows, no mocked fixtures in the shipped code, and every number on a screen traceable to one API response. It added seven read routes (plus one write — the workspace delete), five screens, the `task-complete` card, and the honest degradation. It added **no** orchestration, **no** second approval mechanism, **no** Realtime, **no** memory browser and **no** send tool.

---

## 1. What each step does, and what proves it

| Step | Behaviour | Test |
|---|---|---|
| **0 — the plan** | The contract for steps 1–7: the routes, the reads per screen, the reused components, the polling interval, the navigation conflicts and their resolution. | `docs/bots/phase-6a-plan.md` (commit `6f1f942`) |
| **1 — the read routes** | `GET /api/work-tasks`, `GET /api/work-tasks/:id`, `GET /api/agents/:id/overview`, `GET /api/approvals/inbox`, and — only when the workspace is on — `GET /api/workspace/files`, `GET /api/workspace/files/:id/content`, `DELETE /api/workspace/files/:id`. Every route: `requireUser` first, an explicit `.eq("user_id", user.id)` on every read, a shared zod query schema, a foreign row is **404**. | API `1020/1020` (was 950 at the Phase 5A tip; **+70**): `apps/api/lib/bot-views/__tests__/{work-tasks,overview,inbox,schemas,routes}.test.ts` + `workspace/__tests__/user-files.test.ts` — including a cross-user rejection per route and the idempotent delete |
| **2 — the chat mapper + the card** | The stored message keeps `run_id` (the D7 drift is gone); the stale TODO is gone. The `task-complete` part renders "*\<Bot\> completed your task*" with the **honest** status (completed / failed / awaiting review / awaiting approval), **View task** and **Open chat** — **once per task**, even when the history is refetched (the latest attempt wins; the earlier card and its message disappear). | `src/lib/__tests__/chat-mapper.test.ts` (the mapper, the dedupe), `src/components/__tests__/task-complete-card.test.tsx` (per status, the two buttons, the no-duplicate rule) |
| **3 — the Bot overview** | `agents/[id].tsx` grows a live block from **one** read (`GET /api/agents/:id/overview`): the current task + status, the progress (stage + child counts), the active specialists, the recent activity, the pending approvals (→ the inbox, filtered by the Bot), the recent completed tasks (→ the task history) and the file counts (→ the files). The existing hero, Character, Instructions, Skills and Routines stay. **No memory section** — there is no Bot-scoped memory read path, so nothing is shown rather than a fake list. Polls **10 s** while focused, backs off to **30 s** after a failed read, stops on blur. | `src/components/__tests__/bot-overview.test.tsx` — the live, the idle and the failed fixtures; a section with nothing in it is hidden; the idle Bot says "Nothing running — this Bot is idle"; a failure is shown as a failure |
| **4 — the task history + the detail** | `/agents/<id>/tasks` (the Bot's history) and `/work-tasks/<id>` (the detail) are **separate routes** from the Bot's chat. The detail shows the plan (the stages with the steps under them), every step with its own status, the result summary, the calls that were **recorded but not run** with their **exact** arguments, the files the task wrote, and the attempts — a revision is another **attempt** of the same task, and every attempt opens the **existing** run timeline (`/run?id=`). | `src/components/__tests__/task-detail.test.tsx` (the nested tree, the `not_executed` list with its args, the attempts), `src/components/__tests__/task-list.test.tsx`, `src/app/__tests__/task-screens.test.ts` (the routes are separate; neither screen touches the chat state; the productivity list is untouched) |
| **5 — the global approvals inbox** | `/approvals`, reachable from the **More** hub with a **badge count**. A batch is **one** entry (the existing `ApprovalBatchCard`, adapted — never forked); a lone approval opens the existing single-approval card (extracted from the run screen so there is one card, not two). Every entry shows the Bot, the task, the age and the TTL countdown; the entries are sorted by **urgency** (the soonest expiry first). The decisions leave through the **existing** routes only, and the list is read again after every decision. A stale approval (expired between the render and the tap) says "That approval had expired — nothing was sent." | `src/lib/__tests__/approvals-inbox.test.ts` (the order, the words, the adapter), `src/components/__tests__/approvals-inbox-list.test.tsx` (one entry per batch, the expired case, the decision payload), `src/components/__tests__/approvals-badge-view.test.tsx` (the badge count), `src/app/__tests__/approvals-inbox-screen.test.ts` (the existing routes, the existing cards, no endpoint of its own) |
| **6 — the workspace files** | `/workspace/files` — visible **only when the workspace is on**: the More hub hides the entry and the screen says "The workspace is switched off" (never an empty list). The pending-review and kept files each show the name, the size, the author Bot, the age, the expiry and the description; the quota is shown. Tapping a file shows its **text as plain text** (never HTML, never executed) with the untrusted notice; a file whose media type is not text-like is shown as **metadata only**. The delete asks first and frees the quota. The pending files link to the Review Files batch in the inbox. | `src/components/__tests__/workspace-files-list.test.tsx` (the rows, the metadata-only rule, the delete confirmation, the quota, the inbox link), `src/components/__tests__/workspace-file-content.test.tsx` (the content is text — markup is escaped, never rendered), `src/lib/__tests__/workspace-files.test.ts`, `src/app/__tests__/workspace-files-screen.test.ts` (the entry is hidden when the workspace is off) |
| **7 — the honest degradation** | The workspace-off state (above); `not_executed` labelled "**Recorded, not run**" with "These calls were recorded but never executed — nothing was sent."; a task that has not started says "**Not started**", a queued run says "**Queued**" — never "Running". | `src/lib/__tests__/task-status.test.ts` (the vocabulary), the strengthened `not_executed` assertions in `task-detail.test.tsx`, the queued/pending cases in `bot-overview.test.tsx` |

---

## 2. The routes that were added

| Route | Method | Reads | Returns |
|---|---|---|---|
| `/api/work-tasks` | GET | `work_tasks` (+ the run counts) | one page of the caller's tasks (`agent_id`, `status`, `root_only`, `limit`, `offset`) |
| `/api/work-tasks/:id` | GET | the task, its tree, its runs, its approvals summary, the run results | the task, the tree, the attempts, the result (`answer`, `not_executed`, `workspace_files`) and the stages of the plan |
| `/api/agents/:id/overview` | GET | the live task, the tree, the runs, the events, the approvals, the files, the routines | **one** payload for the whole Bot screen |
| `/api/approvals/inbox` | GET | the caller's pending approvals, grouped | one entry per batch, one per lone approval — with the Bot, the task, the age and the TTL; urgency order |
| `/api/workspace/files` | GET | the caller's `workspace_files` rows | the files, the used bytes and the quota — and `enabled: false` when the workspace is off |
| `/api/workspace/files/:id/content` | GET | the object of one file | the file's **text** + the untrusted notice; a non-text media type and an oversized file are refused |
| `/api/workspace/files/:id` | DELETE | the object + the row | `{ deleted, alreadyDeleted }` — object first, then the row says `discarded` |

**Reused, not rebuilt:** `GET /api/runs` (+`?task_id=`), `GET /api/runs/:id`, `GET /api/approvals`, `GET /api/approvals/batch/:batchId`, `POST /api/approvals/:id`, `POST /api/approvals/batch/:batchId`, `GET /api/routines`, `GET /api/agents`, `GET /api/skills`.

**The one write** is the workspace delete: owner-only, idempotent, **no approval** (it frees the caller's own quota), the object goes first and the row says `discarded` second.

## 3. The components that were reused

| Component | Where it is used now |
|---|---|
| `ApprovalBatchCard` | the run screen **and** the approvals inbox (the inbox hands it the server's own `BatchView` through the adapter in `apps/mobile/src/lib/approvals-inbox.ts`) |
| `ApprovalCard` (extracted from the run screen) | the run screen **and** the inbox — one card, not two |
| `useFocusedPoll` | the Bot overview, the task list, the task detail, the inbox, the files screen, the badge, the workspace flag |
| `authedFetch` | every new call (`apps/mobile/src/lib/bot-views.ts`) |
| `formatFileSize`, `AppHeader`, `GroupedCard`, `GroupedRow`, `SectionLabel`, `PillButton`, `RoundButton`, `TextAction`, `InlineError`, `HairlineDivider`, `TagPill` | the new views — the design system only, **no new UI library** |
| the run timeline (`/run?id=`) | the task detail's attempts (reused, not rebuilt) |
| `formatDateTime` / `formatRelativeAge` | every "when" on the new screens |

## 4. The gates — before and after

| Gate | Before (Phase 5A tip) | After (Phase 6A) |
|---|---|---|
| API suite | 950 / 950 | **1020 / 1020** (+70) |
| Mobile suite | 12 / 12 | **119 / 119** (+107) |
| `tsc --noEmit` (API) | clean | clean |
| `tsc --noEmit` (mobile) | clean | clean |
| `npx expo lint` | 0 errors, 37 warnings | **0 errors, 37 warnings** (the baseline — unchanged) |

The gate ran **before and after every step**; a red run stopped the phase.

## 5. The manual device checklist (not run — no device claim)

Nothing here was executed on a device; this is the list a human has to walk through.

1. **Bot screen** — open a Bot with a live task: the "Now" card shows the task, its status and the progress; the specialists appear while they work; the activity lines appear; the pending-approvals row opens the inbox filtered by that Bot; "See all tasks" opens the task history; the file counts open the files.
2. **Idle Bot** — the "Now" card says "Nothing running — this Bot is idle." and the empty sections are **gone** (not empty cards).
3. **Task history → detail** — the history lists the Bot's tasks with their real status; a task opens the plan, the statuses, the result, the "Recorded, not run" list and the attempts; an attempt opens the existing run timeline; going back to the chat shows the **same** conversation state.
4. **Approvals inbox** — the More hub shows the badge count; the inbox lists the batches and the lone approvals, soonest expiry first; **Approve** on one item and **Approve all** on a batch both reach the run (the run resumes); the list is read again afterwards; a batch whose items are expired says so.
5. **Workspace files** (with `WORKSPACE_BACKEND=supabase`) — the More hub shows the **Files** entry; the screen lists the pending and the kept files with their details and the quota; a text file opens as **plain text**; a delete asks first and the file disappears; the workspace entry is **gone** when the backend is unset, and the route answers "the workspace is switched off".
6. **Chat** — a finished task posts one card in the conversation; **View task** opens the task, **Open chat** returns to the conversation; a refetch does not duplicate the card.
7. **Focus** — leave a screen and come back: the polling stops while the screen is covered and resumes when it returns; the badge count follows.

## 6. What is **not** built — and where the UI could still mislead

| Not built | What the UI does instead |
|---|---|
| **The memory section of the Bot overview** (6.1 lists memory) | There is no Bot-scoped memory read path, so the section is **absent** — never a fake list. A user may read the absence as "this Bot has no memory"; it may also have memories the app cannot show yet. |
| **The browser / shell / computer-use surfaces** (Phase 6B) | Nothing claims them. A tool call the run only **recorded** is labelled "Recorded, not run" — but the app has no surface that says "web browsing is not configured", because there is no browser UI at all. |
| **Executing a queued action later** (Q3) | A `not_executed` proposal stays a proposal. The task detail shows it; nothing offers to run it afterwards. A user may read "Recorded, not run" as "it will run later". It will not. |
| **A real send tool / outbound email** | The only send-like thing in the app is an approval for an MCP tool the user already connected. The inbox shows the exact args; the app never sends anything itself. |
| **Realtime** (Q17 option c) | Polling only. A status can be up to **10 s** stale while a screen is open, and a screen that is covered does not update at all. The badge on the More hub can lag by up to 60 s (it re-reads once a minute). |
| **The workspace delete's approval** | The delete needs none — it frees the caller's own quota. It is immediate and **cannot be undone**; the confirmation is the only guard. |
| **The files screen's paging** | The screen reads 50 files; beyond that it says "More files are waiting — open the workspace again to see them" — it does not page. |
| **The pending-review files' batch id** | `workspace_files` carries no batch id, so the pending section links to the **inbox** (where the Review Files batch is an entry) and not to that one batch. |
| **A device run** | Nothing in this report claims that the app was exercised on a phone. The manual checklist above is unverified. |

## 7. The new risks

1. **The read layer is a second view of the same tables.** `apps/api/lib/bot-views/` reads `work_tasks`, `agent_runs`, `approvals` and `workspace_files` with its own queries. A change to a table's shape can silently change a screen — the shared zod schema catches a *field* drift, not a *semantic* one. The store interface (`types.ts`) is the seam to update.
2. **`work_tasks.result` is never written.** The task detail derives the answer, the `not_executed` list and the file manifest from the **run results** of the tree. When a run's result shape changes, the detail's "The result" section can go empty — and an empty section looks like "nothing happened".
3. **The inbox re-sorts on the client.** The server already sorts by urgency; the app sorts again (`sortInboxEntries`) so the order is stable and testable. The two rules must stay the same — a change in one and not the other would show a different order in the badge than in the list.
4. **The extracted `ApprovalCard`.** The single-approval card was inline in the run screen; it is now a component both screens use. The run screen's error handling still goes through the error dialog while the inbox shows the failure inline — the same failure, two presentations. That is deliberate, but it is a second thing to keep in step.
5. **The workspace flag is a separate read.** The More hub asks the server whether the workspace is on (once a minute) and hides the entry until it answers. On a slow connection the entry appears late; a failed read hides it (the entry is absent rather than wrong).
6. **The delete is immediate and final.** No trash, no undo. A mis-tap that slips past the confirmation loses the file — and with it the evidence of what the Bot had produced.
7. **The polling cost.** Six screens poll while focused (10 s each). The screens are never focused at the same time, but a user who leaves the app open on a screen keeps a request every 10 s. The API route that is hit hardest is the inbox (it groups every pending approval).
8. **The card's "latest attempt wins" rule.** A task with several attempts shows only the newest card; the earlier attempt's card disappears from the chat. A user scrolling back sees fewer cards than there were attempts — the task detail keeps the full history.

---

## 8. The commits

| Commit | Step |
|---|---|
| `6f1f942` | 0 — the plan (`docs/bots/phase-6a-plan.md`) |
| `d78da6d` | 1 — the read routes + their tests |
| `b68ee0d` | 2 — the chat mapper + the `task-complete` card |
| `d919a64` | 3 — the Bot overview |
| `4709d0b` | 4 — the task history + the task detail |
| `4c55740` | 5 — the global approvals inbox |
| `1636ae3` | 6 — the workspace files |
| `4e1059d` | 7 — the honest degradation |

**Docs updated:** `docs/AGENT_HARNESS.md` (§12.1's card, §14's file map, the new §17 — the Bot-centric read layer, invariants 28–30) and the Phase 6 rows of `docs/bots/phase-1/phase-checklist.md` (6.1–6.9).

**Stop.** Phase 6B and Phase 7 are not started — this is the point to approve Phase 6A (or to send it back).
