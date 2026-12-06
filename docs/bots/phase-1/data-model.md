# Phase 1 — Data model

New/changed objects only. Existing tables (`agents`, `threads`, `messages`, `agent_runs`, `run_events`, `approvals`, `memories`, `skills`, `agent_skills`, `routines`, `agent_groups`, `group_members`, `tasks`, MCP tables) are listed only where columns are added.

## 1. ER diagram

```mermaid
erDiagram
    agents ||--o{ work_tasks : "assignee (agent_id)"
    users  ||--o{ work_tasks : "owner (user_id)"
    work_tasks ||--o{ work_tasks : "parent_task_id"
    threads ||--o{ work_tasks : "conversation_id"
    routines ||--o{ work_tasks : "routine_id"
    work_tasks ||--o{ agent_runs : "work_task_id"
    agents ||--o{ agent_runs : "agent_id"
    threads ||--o{ agent_runs : "thread_id"
    agent_runs ||--o{ run_events : "run_id"
    agent_runs ||--o{ approvals : "run_id"
    work_tasks ||--o{ workspace_files : "work_task_id"
    agents ||--o{ workspace_files : "created_by_agent"
    agents ||--o{ memories : "bot scope (agent_id)"
    work_tasks ||--o{ memories : "task scope (work_task_id)"
    threads ||--o{ messages : "thread_id"
    messages ||--o{ messages : "task-complete part refs work_task_id"

    work_tasks {
        uuid id PK
        uuid user_id FK
        uuid agent_id FK
        uuid root_task_id FK
        uuid parent_task_id FK
        smallint stage
        uuid_array depends_on
        text idempotency_key
        uuid conversation_id FK
        uuid routine_id FK
        text objective
        jsonb brief
        jsonb plan
        text status
        jsonb result
        jsonb completion_criteria
        int revision_count
        timestamptz started_at
        timestamptz finished_at
        timestamptz created_at
        timestamptz updated_at
    }

    workspace_files {
        uuid id PK
        uuid user_id FK
        text path UK
        uuid created_by_agent FK
        uuid work_task_id FK
        uuid group_run_id FK
        uuid run_id FK
        text mime
        bigint size
        text content_hash
        text status
        text description
        boolean private
        boolean deliverable
        timestamptz expires_at
        timestamptz created_at
        timestamptz updated_at
    }

    memories {
        uuid id PK
        uuid user_id FK
        text scope
        uuid agent_id FK
        uuid work_task_id FK
        text kind
        text content
    }

    approvals {
        uuid id PK
        uuid run_id FK
        uuid user_id FK
        text tool_name
        jsonb args
        text args_digest
        timestamptz consumed_at
        text status
    }

    agent_runs {
        uuid id PK
        uuid work_task_id FK
        uuid parent_run_id FK
        text status
        jsonb result
    }

    agent_roster {
        uuid id PK
        uuid user_id FK
        uuid owner_agent_id FK
        uuid agent_id FK
    }
```

`users` above = `auth.users` (single-account instance, but every row keeps `user_id` and per-user RLS — see §5).

`agent_roster` (ADR §5) is the lead → specialist access relation: `id`, `user_id`, `owner_agent_id` → `agents`, `agent_id` → `agents`, `created_at`; unique `(owner_agent_id, agent_id)`. Unlike `work_tasks`/`workspace_files` it is **user-editable configuration**, so it gets own-row client policies; the *effect* of a roster is enforced server-side at delegation time. Full detail: `migration-plan.md` Step 5.

## 2. New table: `work_tasks`

### Columns

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | `gen_random_uuid()` |
| `user_id` | uuid NOT NULL → `auth.users` | owner; every query filters it |
| `agent_id` | uuid NULL → `agents` **`ON DELETE SET NULL`** | assignee Bot; NULL = unassigned (created by chat, awaiting routing). **Deleting a Bot must not erase work history**: `SET NULL` keeps every task row (same choice as `chat_approval_grants.agent_id`, `0020:14`, and `agent_groups.lead_agent_id`, `0018:28`), and the product-level "delete Bot" should be an **archive** (soft delete) so attribution survives in the normal flow — hard delete then drops the pointer, while `agent_runs.agent_id` (no FK, `0005:7`) keeps the raw uuid as before |
| `root_task_id` | uuid NULL → `work_tasks` `ON DELETE SET NULL` | denormalized tree root for workspace paths and history queries; **NULL = this row is a root**. Children always store the root uuid at creation (no self-referential insert problem). Index below. Deletion of roots is not a product flow; the FK is defensive only — `workspace_files.path` stores the path string, so object addressing never depends on this row |
| `parent_task_id` | uuid NULL → `work_tasks` `ON DELETE SET NULL` | delegation tree; self-referential (children survive as orphans with history intact — deleting a parent must not erase child runs) |
| `stage` | smallint NOT NULL default 0 | stage index within the parent's plan; drives stage-by-stage fan-out (ADR §2). Stage k+1 children launch only when all stage ≤ k children are terminal |
| `depends_on` | uuid[] NOT NULL default `'{}'` | rare **cross-task** dependencies (child needs one specific earlier child's artifact); checked by the lead before launch — *not* a DB-side scheduler (ADR §2) |
| `idempotency_key` | text NULL | server-derived for task creation: `sha256(user_id \| agent_id \| thread_id \| client_request_id)`, unique per user (index below) so a retried creation returns the existing task instead of a duplicate. `client_request_id` is **caller-supplied** (a fresh uuid when the caller sends none) and is **never** derived from the goal text (decision D-E) |
| `conversation_id` | uuid NULL → `threads` | where the task was raised / completion card posts |
| `routine_id` | uuid NULL → `routines` `ON DELETE SET NULL` | routine-created tasks keep history after routine deletion |
| `started_at` | timestamptz NULL | set on `pending → running`; NULL until a run starts |
| `finished_at` | timestamptz NULL | set on transition into `completed \| failed \| cancelled`; NULL while live |
| `objective` | text NOT NULL | human-readable goal (distinct from `agent_runs.goal`, which is the per-attempt prompt) |
| `brief` | jsonb NOT NULL default `'{}'` | structured brief: `{ expected_output_schema, context[], memory_refs[], skills[], allowed_tools[], completion_criteria, workspace_manifest[] }` |
| `plan` | jsonb NOT NULL default `'[]'` | steps/status the lead maintains; size-capped server-side (open question Q13) |
| `status` | text NOT NULL | `pending \| running \| awaiting_approval \| awaiting_review \| completed \| failed \| cancelled \| skipped` (spec §3 + decision D-F) |
| `result` | jsonb NULL | structured result, written once at completion; `{ summary, artifacts[], child_task_ids[], verification }` |
| `completion_criteria` | jsonb NOT NULL default `'{}'` | what "done" means; checked by the lead/verification step |
| `revision_count` | int NOT NULL default 0 | revisions consumed; compared against `max_revisions_per_task` |
| `created_at` / `updated_at` | timestamptz | `updated_at` maintained by the existing `update_updated_at_column()` trigger (`0018:14-20`) |

Status transitions are enforced in the service layer (zod in `packages/shared`), not as a DB constraint, so the API and mobile share one state machine.

### Indexes

```sql
idx_work_tasks_user_status_updated  (user_id, status, updated_at DESC)   -- inbox / Bot overview
idx_work_tasks_agent_live           (agent_id, status) WHERE agent_id IS NOT NULL AND status IN ('pending','running','awaiting_approval','awaiting_review')
idx_work_tasks_parent               (parent_task_id) WHERE parent_task_id IS NOT NULL
idx_work_tasks_root                 (root_task_id) WHERE root_task_id IS NOT NULL
idx_work_tasks_stage                (parent_task_id, stage) WHERE parent_task_id IS NOT NULL
idx_work_tasks_depends_on           GIN (depends_on)
idx_work_tasks_conversation         (conversation_id) WHERE conversation_id IS NOT NULL
idx_work_tasks_routine              (routine_id)      WHERE routine_id IS NOT NULL
idx_work_tasks_idempotency          UNIQUE (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL
```

### RLS — authenticated clients get **SELECT only**

```sql
alter table work_tasks enable row level security;

drop policy if exists work_tasks_select_own on work_tasks;
create policy work_tasks_select_own on work_tasks
  for select using (user_id = auth.uid());

revoke insert, update, delete on table work_tasks from authenticated, anon;
```

**No insert/update/delete policies exist for clients.** Every write goes through the API using the service role (the repo convention — all API code uses `supabaseAdmin()`, `0018:5-7`), which bypasses RLS.

Why this differs from `agents` (`0008:36-44`, four own-row policies): `agents` is user-editable **configuration**; `work_tasks` rows are **execution state**. A client-side write could set `status = 'completed'` or `result` without the approval gate, delete work history, or rewrite `brief.allowed_tools` — i.e. forge the delegation ceiling and the audit trail. The revoke is at grant level, so a PostgREST write fails with `42501 permission denied` even before policy evaluation.

The API must still filter `user_id` explicitly on service-role reads (comment convention `0018:5-7`) — service role bypasses RLS, so the filter is the only protection there.

### Ownership & permission rules

- The row is owned by the **user**; `agent_id` is the assignee, never an owner. A Bot can only read/write tasks where `agent_id = its own id` **and** `user_id` matches — enforced server-side in the tool layer (RLS alone can't express "this Bot"). Per Q18: a **child sees only its own task and brief**; a **lead may read descendant task rows** (traversal via `parent_task_id`).
- Children inherit the parent's ceiling at creation (server computes `effective(child)` once and stores it in `brief.allowed_tools`).
- Only the **lead** (or the user) flips `status`; a child marks only its own task.
- **Clients cannot write at all** — status transitions, result writes and history edits are server-side only (see the state machine below).

## 3. New table: `workspace_files`

> **Shipped (Phase 5A, step 1 — `db/migrations/0034_workspace.sql`, applied to the real project).** The columns, the indexes, the status vocabulary and the RLS below are what the migration actually created; the verified state is in `docs/bots/phase-5a-report.md`.

### Columns

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | `gen_random_uuid()` |
| `user_id` | uuid NOT NULL → `auth.users` `ON DELETE CASCADE` | owner |
| `path` | text NOT NULL | full object path `{user_id}/{root_id}/…`; unique per user (`workspace_files_path_unique`) |
| `created_by_agent` | uuid NULL → `agents` `ON DELETE SET NULL` | which Bot wrote it |
| `work_task_id` | uuid NULL → `work_tasks` `ON DELETE SET NULL` | root task; NULL for group-run roots |
| `group_run_id` | uuid NULL → `agent_runs` `ON DELETE SET NULL` | the top-level run of the workspace (the group run, or the root run of a task) |
| `run_id` | uuid NULL → `agent_runs` `ON DELETE SET NULL` | the run that wrote the file |
| `mime` | text NOT NULL default `'text/plain'` | one of the closed allow-list types (text-like only) |
| `size` | bigint NOT NULL default 0 | `CHECK (size >= 0)`; checked against the per-user and per-run quotas before the write |
| `content_hash` | text NOT NULL default `''` | sha256 of the bytes; the review card shows it and the keep action is bound to it |
| `status` | text NOT NULL default `'temp'` | `temp \| pending_review \| kept \| discarded` (CHECK) |
| `description` | text | model-written, shown in review |
| `private` | boolean NOT NULL default true | inherited from the writer's privacy context |
| `deliverable` | boolean NOT NULL default false | shown first on the review card |
| `expires_at` | timestamptz NULL | set on `temp` and on `pending_review`, cleared on `kept` |
| `created_at` / `updated_at` | timestamptz NOT NULL default now() | `updated_at` by the shared `update_updated_at_column()` trigger (`0018:14-20`, reused — never redefined) |

### Indexes

```sql
idx_workspace_files_root     (user_id, group_run_id, work_task_id)
idx_workspace_files_run      (run_id) WHERE run_id IS NOT NULL
idx_workspace_files_expiry   (expires_at) WHERE status IN ('temp','pending_review') AND expires_at IS NOT NULL
idx_workspace_files_status   (user_id, status)
-- plus the unique constraint workspace_files_path_unique (user_id, path)
```

### RLS — authenticated clients get **SELECT only**

```sql
alter table workspace_files enable row level security;

drop policy if exists workspace_files_select_own on workspace_files;
create policy workspace_files_select_own on workspace_files
  for select using (user_id = auth.uid());

revoke insert, update, delete on table workspace_files from authenticated, anon;
grant select on table workspace_files to authenticated, anon;
```

**No client write policies.** Writes go through the service role only. Rationale: `status` is approval-controlled — `kept` means the file survived the run-end Review Files approval (a gated sensitive action, proposed architecture §7a). A client-side `UPDATE ... SET status = 'kept'` would bypass that gate entirely; a client-side delete would erase the review trail. Same grant-level revoke as `work_tasks` (`42501` on any client write).

Ownership rules are unchanged otherwise: the row is owned by the user; `private` is inherited from the writer's privacy context; the storage bucket keeps its own per-user policy (`foldername[1] = auth.uid()`).

Storage policies mirror `attachments` (`0002:81-89`): `auth.uid()::text = (storage.foldername(name))[1]`, so object paths are user-prefixed and enforce isolation even if a row were miswritten. **The bucket carries exactly one policy — a per-user SELECT** (`workspace_read_own`): there is deliberately no client INSERT/UPDATE/DELETE policy, so a client can neither forge a workspace object nor destroy one. Cross-member visibility of a **non-private** file is decided by the **service** from the row's `private` flag (Q9 option A) and served through a signed read path — the bucket RLS is never loosened.

### Ownership & permission rules

- Objects are written only by `tool_exec` with a server-derived prefix; `ws_write` cannot address another user's path (path built from run context, spec §2).
- `status` moves: `temp → pending_review → kept | discarded`. `kept` moves the object to the artifacts prefix — a gated sensitive action (approval, §6 of proposed architecture).
- Purge: `expires_at < now()` and `status in ('temp','pending_review')` → the **row is marked `discarded` first, the object is removed second** (row first, object second), so a crash between the two never leaves a visible row pointing at a missing object. The sweep is the **existing** approval cron (`lib/agent/batch-sweep.ts`) — no second scheduler.

## 4. Changed tables

### 4.1 `agent_runs` — add `work_task_id`

```sql
alter table agent_runs add column if not exists work_task_id uuid
  references work_tasks(id) on delete set null;
create index if not exists idx_agent_runs_work_task
  on agent_runs (work_task_id, created_at) where work_task_id is not null;
```

Nullable: existing runs have no task; group-member child runs may keep only `parent_run_id`. **No backfill** (open question Q10 decides whether `tasks.source_run_id`-style heuristic linking is wanted — default: no).

RLS unchanged (owner policies, `0005:37-44`).

### 4.2 `approvals` — add `args_digest`

```sql
alter table approvals add column if not exists args_digest text;
create index if not exists idx_approvals_run_tool_digest
  on approvals (run_id, tool_name, args_digest);
```

- `args_digest` = the same canonical SHA-256 used by `approvalInputDigest` (`approval-grant.ts:73-81`), computed server-side when the row is created.
- **Backfill:** existing *pending* rows keep `NULL`; the lookup falls back to legacy `(run_id, tool_name)` while `NULL` (see proposed architecture §6). No rewrite of decided rows (they are the audit trail — same principle as `0021:14-15`).
- RLS unchanged (`0006:19-26`).

### 4.3 `memories` — add scope

```sql
alter table memories add column if not exists scope text
  not null default 'user' check (scope in ('user','bot','task'));
alter table memories add column if not exists agent_id uuid
  references agents(id) on delete cascade;
alter table memories add column if not exists work_task_id uuid
  references work_tasks(id) on delete set null;
create index if not exists idx_memories_bot_scope
  on memories (agent_id, created_at desc) where scope = 'bot';
create index if not exists idx_memories_task_scope
  on memories (work_task_id, created_at desc) where scope = 'task';
```

- **Backfill:** implicit — every existing row becomes `scope='user'`; retrieval behavior for current callers is unchanged until the scope predicate ships.
- Search RPCs (`search_memories` / `search_notes`, `0003:105,176`) gain scope parameters with a backward-compatible default (`p_scope = 'user'`), so existing callers keep working; new Bot/task callers pass scope explicitly.
- **The RPCs are not the only access paths.** Every direct `.from("memories")` statement — list, delete, upsert-dedupe, insertion, extraction — needs the same scope predicate, otherwise bot/task rows leak into user-level lists and search. The complete enumeration of every path and its predicate is in `migration-plan.md` Step 3; the isolation tests for them are checklist 2.3 and 2.8.
- RLS unchanged (`0003:95-101`); scope filtering happens in the service layer *in addition to* RLS, because RLS is per-user and Bot privacy is per-Bot.

### 4.4 `routines` — no schema change in Phase 2–3

Phase 4 changes *behavior*: `fireRoutine` creates a `work_task` first, then the run links to it (`agent_runs.work_task_id`). Group-targeting routines (D6) would need a `group_id` column — deferred pending Q12.

### 4.5 `messages` — no schema change

Completion card is a new `parts` jsonb entry: `{ type: "task-complete", work_task_id, run_id, agent_id, conversation_id }`. The mobile mapper already passes `parts` through (`chat.tsx:332`).

## 5. Cross-cutting ownership rules

1. **User owns everything.** Every new row carries `user_id`; RLS is per-user even though the instance is single-account (`20261122132549_single_account_auth.sql`) — multi-user safety is a property of the schema, not of the current signup policy.
2. **Service role never skips the filter.** All admin queries add `.eq("user_id", …)` (convention: `0018:5-7`).
3. **Bot identity is derived, never accepted.** `agent_id` on any row is validated against the run's server context before write.
4. **Ceiling is computed once, stored in the brief, re-checked in the gate.** `brief.allowed_tools` is written by the server at delegation; the model cannot widen it.
5. **Cross-scope reads go through retrieval functions, not raw selects.** Memory scope and workspace privacy are enforced in `search_*` / `ws_read` with explicit predicates + tests, because RLS alone only sees `user_id`.

---

## 6. `work_tasks` status state machine

Status is **not** free text and **not** client-writable. It is written by exactly one server-side writer and only through the transitions below.

### 6.1 Transitions

| From \ To | `pending` | `running` | `awaiting_approval` | `awaiting_review` | `completed` | `failed` | `cancelled` | `skipped` |
|---|---|---|---|---|---|---|---|---|
| `pending` | — | ✅ service (first run starts) | — | — | — | ✅ service (the run failed **before its first node**) | ✅ user | ✅ lead (the task is unnecessary) |
| `running` | — | — (idempotent no-op) | ✅ service (a run parked on an approval) | ✅ lead (criteria met, review pending) | ✅ lead (criteria met, verification passed) | ✅ lead (revisions exhausted) / child (its own leaf task) | ✅ user | — |
| `awaiting_approval` | — | ✅ service (decision made — approve **or** deny; the run continues either way) | — | — | ✅ lead (run reached success after the decision) | ✅ lead | ✅ user | — |
| `awaiting_review` | — | ✅ lead (revision requested → new run on the same task) | — | — | ✅ lead/user (accepted) | ✅ lead (rejected and no revisions left) | ✅ user | — |
| `failed` | — | ✅ lead (revision: `revision_count + 1`, capped by `max_revisions_per_task`) | — | — | — | — (idempotent no-op) | ✅ user | — |
| `completed` | — | — | — | — | — (idempotent no-op) | — | — | — |
| `cancelled` | — | — | — | — | — | — | — | — |
| `skipped` | — | — | — | — | — | — | — | — |

Rules encoded above:
- **`awaiting_approval → running` on *denial* too** — a denied sensitive call does not fail the task; the run logs "DENIED — do not retry" and re-plans (`graph.ts:551-558`).
- **`pending → failed` is a service observation** (Phase 5A, step 0). A run that failed **before its first node** (a routine occurrence or a delegated child that never got going) leaves the task `pending`, and there is nothing to revise: the service records the failure. It is written **only** when the derived status is really `failed` — with revisions left the lead still decides (§6.2), and the transition is legal for the **service only**: a client (RLS grants SELECT only) and a child (it may only finish its own task) can never use it.
- **Revisions reuse the task**: `failed → running` and `awaiting_review → running` always pair with a **new run** (`agent_runs.work_task_id` = same task), never with a status-only edit.
- **`completed`, `cancelled` and `skipped` are terminal** (D-F). Only the user can cancel a live task; the user cannot force-complete a task.
- `awaiting_review` exists for tasks whose brief requires review (`brief.completion_criteria.review_required`) or that produced deliverables awaiting the Review Files decision (Phase 5).
- The table is **data**, not code: `packages/shared/src/transitions.ts` holds `WORK_TASK_TRANSITIONS`, and the API writer and the mobile read model both read it.

### 6.2 `agent_runs.status` → task status

`agent_runs` statuses (`0014:12`): `queued, running, awaiting_approval, succeeded, failed, cancelled, paused`.

| Run status | Task contribution | Note |
|---|---|---|
| `queued` | `pending` | task created with the run |
| `running` | `running` | |
| `awaiting_approval` | `awaiting_approval` | any run of the task in this state lifts the whole task |
| `paused` | `awaiting_approval` if that run has pending approvals, else `running` | `paused` covers both the approval park and the sleep tool (`0014_pause_sleep.sql`) |
| `succeeded` | `completed` (criteria met + verification passed) · `awaiting_review` (review or deliverables pending) · `running` (lead queued a revision) | decided by the lead/reconciler, not by a raw 1:1 map |
| `failed` | `running` if `revision_count < max_revisions_per_task`, else `failed` | the lead decides whether to retry |
| `cancelled` | `cancelled` only when **no** other run of the task is live | one cancelled child does not cancel the task |

**Aggregate rule for multi-run tasks** (revisions, stage children): any live run ⇒ the task is live (`awaiting_approval` wins over `running`); all runs terminal ⇒ the lead decides `completed` vs `failed`; `cancelled` requires an explicit user action.

### 6.3 The single writer, and how it stays idempotent

One function, `transitionWorkTask(input: { taskId, to, expectedFrom: WorkTaskStatus[], actor, runId? })`, lives in `apps/api/lib/work-tasks/status.ts` (Phase 2 service). No other code writes `work_tasks.status` (nor `started_at`, `finished_at` or `revision_count`).

- **Conditional update:** `UPDATE work_tasks SET status = $to, updated_at = now()[, started_at/finished_at] WHERE id = $id AND status = ANY($expectedFrom)` returning the row.
  - 1 row → transition applied.
  - 0 rows **and** current status already equals `to` → **idempotent success** (an Inngest retry re-applies the same transition; nothing changes).
  - 0 rows **and** current status is something else → *conflict*: the reconciler logs it as a `run_events` entry and stops; direct API calls return `409`.
- **Derived reconciler:** `reconcileWorkTask(taskId)` derives the target status from durable state (`agent_runs` of the task + pending approvals + `revision_count`) and then calls the writer with `expectedFrom = all live statuses`. Because the target is **derived, not counted in memory**, a retry or crash-recovery recompute converges to the same value — no "off by one" transitions. The reconciler never revives a failed task: that is the lead's decision (§6.2).
- **Creation idempotency:** the server derives `idempotency_key = sha256(user_id | agent_id | thread_id | client_request_id)` from the caller's request id (D-E — never from the goal text); a retry hits the partial unique index `(user_id, idempotency_key)` and **returns the existing task** instead of inserting a second one (same pattern as `0021_run_idempotency_key.sql`).
- **Crash recovery:** every run transition (start, park, resume, finish, fail) calls the reconciler; the resume path (`execute.ts:75-132`) reconciles on entry, so a run killed mid-flight leaves the task consistent with its runs.
- **Timestamps:** `started_at` set on the first `→ running`; `finished_at` set on the first transition into a terminal status. Both are written by the same conditional update, so a retry cannot move them.

### 6.4 Who may transition

| Actor | Allowed transitions | Enforced where |
|---|---|---|
| **User** | cancel any live task | API route (service-role write) validates the actor from the session, not from the body |
| **Lead run** | `running → completed / awaiting_review / failed`, `awaiting_review → running`, `failed → running` (revision), `pending → skipped` | the lead's service call; the run must own the task or have delegated it (`agent_runs.work_task_id` + the parent chain) |
| **Child run** | `running → completed / failed` for **its own** task only | the child run's service call; a child may not touch the parent or sibling tasks |
| **Service (automatic)** | `pending → running`, `pending → failed` (a run that failed before its first node), `running → awaiting_approval`, `awaiting_approval → running` | written by the approval/gate path and the reconciler — these are *observations* of run state, not decisions |
| **Reconciler (automatic)** | the observation transitions plus the derived outcomes (`running → completed / awaiting_review / failed`, `awaiting_approval → completed / failed`, `awaiting_review → completed`) | `reconcileWorkTask` — it derives the target from durable state, so it never revives a failed task (the lead decides that) |
| **Client (authenticated)** | **none** | RLS grants SELECT only (§2) — any client write fails with `42501` |

The shared zod state machine in `packages/shared` (checklist 2.4) is the single source of the transition table; the API writer and the mobile read model both import it, so the transition table cannot drift between them.
