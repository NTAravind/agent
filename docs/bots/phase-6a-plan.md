# Phase 6A — the plan

**Branch:** `phase-6a` · **Date:** 2026-12-06 · **Status:** Step 0 — the plan (Phase 6A steps 1–7 follow).

Phase 6A turns the Bot-centric screens into **real reads**: no placeholder rows, no mocked fixtures in shipped code, and every number on a screen traceable to one API response. The phase adds **read routes** (plus one write — the workspace delete, because deleting a file is how the user frees quota), and it adds **five screens** that use them. It does **not** add orchestration, a send tool, Realtime, a memory browser or a second approval mechanism.

---

## 1. The routes

Every route below: `requireUser(request)` first, an explicit `.eq("user_id", user.id)` on every read and write, a shared zod schema for the query/body, `Response.json(...)` for success and `toErrorResponse(error)` for failure. The client never writes `work_tasks`, `workspace_files` or `approvals` directly.

| Route | Method | Reads | Notes |
|---|---|---|---|
| `/api/work-tasks` | GET | `work_tasks` (+ `agent_runs` for the run counts) | Filters: `agent_id`, `status`, `root_only`, `limit`, `offset`. Own rows only. |
| `/api/work-tasks/:id` | GET | the task, its children, its runs, its approvals summary, its result | `result` carries `not_executed` and the `workspace_manifest`; the stage info (`stage`, `depends_on`) travels with each child. |
| `/api/agents/:id/overview` | GET | live task + status, active child runs (with the Bot names), bounded recent activity, pending approvals count, recent completed tasks, kept / pending-review file counts, routines count | **One** bounded round trip — the overview screen must not fan out into six requests. |
| `/api/approvals/inbox` | GET | the user's pending approvals across every run, grouped into batches | Reuses the existing pending/batch logic (`listApprovals`, `buildBatchView`); it adds **no** decision logic of its own. Each entry carries the Bot, the task, the age and the TTL. |
| `/api/workspace/files` | GET | the user's own `workspace_files` rows | `status` filter, paginated. **Only** when `WORKSPACE_BACKEND=supabase`; otherwise a clear `disabled` response. |
| `/api/workspace/files/:id/content` | GET | the object of one file | Text-like only, size-bounded, ownership + the `private` rule enforced by the service, the content returned as **untrusted text**. |
| `/api/workspace/files/:id` | DELETE | the object + the row | Owner only. Deletes the object, then marks the row `discarded`. Idempotent. **No approval** — this is how the user frees quota. |

The routes that already exist are **reused, not rebuilt**: `GET /api/runs` (+`?task_id=`), `GET /api/runs/:id`, `GET /api/approvals`, `GET /api/approvals/batch/:batchId`, `POST /api/approvals/:id`, `POST /api/approvals/batch/:batchId`, `GET /api/routines`, `GET /api/agents`.

## 2. What each screen reads

| Screen | Route (Expo Router) | Reads | Polling |
|---|---|---|---|
| **Bot overview** (extends the existing screen) | `apps/mobile/src/app/agents/[id].tsx` | `GET /api/agents/:id/overview` for the live block; the existing agent fetch for the hero, instructions and skills; `GET /api/routines` for the routines (already there). | Focused poll, 10 s, backoff to 30 s on error, stopped on blur. |
| **Task list (per Bot)** | `apps/mobile/src/app/agents/[id]/tasks.tsx` → `/agents/<id>/tasks` | `GET /api/work-tasks?agent_id=<id>` | Focused poll while a task is live. |
| **Task detail** | `apps/mobile/src/app/work-tasks/[id].tsx` → `/work-tasks/<id>` | `GET /api/work-tasks/:id` for the tree, the statuses, the result, the `not_executed` list and the files produced; the **existing run timeline** (`/run?id=<runId>`) for the attempt timeline. | Focused poll while the task is live. |
| **Approvals inbox** | `apps/mobile/src/app/approvals.tsx` → `/approvals` | `GET /api/approvals/inbox` for the grouped list; the **existing** batch card for a batch and the **existing** single-approval card for a lone approval; decisions leave through the **existing** routes only. | Focused poll, 10 s. |
| **Files** | `apps/mobile/src/app/workspace/files.tsx` → `/workspace/files` | `GET /api/workspace/files` for the pending-review and kept lists, `GET /api/workspace/files/:id/content` for the text, `DELETE /api/workspace/files/:id` for the delete. | No polling (the user changes the list). |
| **Chat card** (in the existing chat) | `apps/mobile/src/app/(tabs)/chat.tsx` | The `task-complete` part of the stored message — with `message.run_id` mapped through (the D7 drift). | The chat's existing poll. |

## 3. The components that are reused

- **The design system** — `AppHeader`/`useHeaderInset`, `GroupedCard`, `GroupedRow`, `SectionLabel`, `PillButton`, `RoundButton`, `TextAction`, `InlineError`, `HairlineDivider`, `TagPill`, and the `colors` / `space` / `radius` / `shadow` / `typography` tokens. **No new UI library.**
- **`ApprovalBatchCard`** — adapted, **not forked**: the inbox passes the server's `BatchView` to the same component the run screen uses.
- **`approveAllScope`** (`apps/mobile/src/lib/approval-batch.ts`) — the only scope helper; the inbox uses it to compute the confirm numbers the batch route expects.
- **The run timeline** (`/run`) — the task detail links into it; it is not rebuilt.
- **`useFocusedPoll`** — the focus-aware poll loop (never overlapping, torn down on blur).
- **`authedFetch`** — the session-attached API client (refresh + one retry on 401).
- **`formatFileSize`** — the file size format the batch card already uses.

## 4. The assumptions

- **The workspace is off by default** (`WORKSPACE_BACKEND` unset ⇒ off). The files route answers `disabled` and the files tab entry is **hidden**; the screen itself states that the workspace is off. Nothing claims a file exists that does not.
- **Polling, not Realtime** (Q17 option c): push already arrives on transitions, and the screens poll **only while focused** — 10 s, 30 s after an error, stopped on blur. The stale-status window is therefore ≤ 10 s while a screen is open.
- **`not_executed` means "recorded, not run"** — the UI says exactly that. An unattended (routine) run records the proposals it did not execute; nothing claims they ran.
- **No memory section** on the Bot overview — Bot-scoped memory read paths do not exist, so nothing is shown rather than a fake list.
- **The `task-complete` card appears once per task**, even when the history is refetched: the client keys it by `work_task_id`.
- **A stale approval** (expired between the render and the tap) is a clear message, not a silent failure.
- **The workspace delete needs no approval** — it frees the user's own quota; it is owner-only and idempotent.

## 5. The navigation conflicts (and how they are resolved)

| Conflict | Resolution |
|---|---|
| `apps/mobile/src/app/tasks.tsx` already exists — it is the **productivity** task list (todos), not the Bot's work tasks. | The Bot's task history lives at `/agents/<id>/tasks` and the task detail at `/work-tasks/<id>`. The productivity screen is untouched. |
| `agents/[id].tsx` is a **file** and `agents/[id]/edit.tsx` a **directory** — the same pattern already exists in the repo. | `agents/[id]/tasks.tsx` is a new sibling of `edit.tsx`. Expo Router accepts both; no `_layout` is needed. |
| The approvals inbox must live somewhere reachable **and** show a badge count on the More hub. | The inbox is a root route `/approvals`; the entry (and its badge) sits in the **More** hub, which is already the place for global lists. The tab dock is untouched. |
| The files screen must not exist when the workspace is off. | The route exists but answers "the workspace is off"; the **More hub entry is hidden** and the screen shows the disabled state. |
| The task detail must not disturb the Bot's chat. | The task screens are separate routes. Navigating to them never mutates the chat state, and the chat's `View task` now deep-links to the run that the message actually carries (`run_id`). |
| The notifications already deep-link to `/run?id=<runId>`. | Unchanged — the inbox is reachable from More; the deep link keeps working. |

---

## 6. The steps

0. This plan. 1. The API routes + their tests. 2. The chat mapper (`run_id`) + the `task-complete` card. 3. The Bot overview. 4. The task list + the task detail. 5. The approvals inbox. 6. The files screen. 7. The honest degradation. Then the report — and a stop.

**Gate:** the API suite (950/950), the mobile suite (12/12), `tsc --noEmit` and `expo lint` run **before and after every step**; a red run stops the phase.
