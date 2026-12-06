# Phase 1 — Migration plan

Documentation only — **no SQL files are created in this phase.** Ordered steps for Phases 2–5. Conventions from the repo: migrations live in `db/migrations/`, applied via `supabase db push` or the SQL editor (`0005:3`, `db/apply.sql:2`); every migration is written idempotently (`if not exists`, `drop policy if exists`); new public tables end with `notify pgrst, 'reload schema'` (pattern in `0008:306`, `0015:70`, `0016:231`, `0017:107`, `0018:470`) or the Data API will not expose them.

Numbering continues from `0022_run_thread_context.sql`; timestamped files (`2026…`) are also accepted in this repo.

| # | File | Phase | What |
|---|---|---|---|
| 1 | `0023_work_tasks.sql` | 2 | `work_tasks` table, indexes, **select-only RLS** |
| 2 | `0024_agent_runs_work_task_id.sql` | 2 | link runs → tasks |
| 3 | `0025_memories_scope.sql` | 2 | memory scope columns + scope-aware retrieval paths |
| 4 | `0026_approvals_args_digest.sql` | 2 | approval argument binding + consume marker (D-A) |
| 5 | `0027_agent_roster.sql` | 3 | delegation roster (ADR §5) |
| 6 | `0028_approval_batches.sql` | 3B | batch approvals: `approvals.batch_id` + index (**applied**) |
| 7 | `0029_approval_flags.sql` | 3B | batch item flags: `approvals.flagged` (**applied**) |
| 8 | `0030_approval_flags_typed.sql` | 3C | batch item flags: `approvals.flags` jsonb (**applied**) |
| 9 | `0031_mcp_read_only_trust.sql` | 3C | `mcp_tools.annotations` + `agent_mcp_tool_permissions.approval_override` (**applied**) |
| 10 | `0032_routines_work_task.sql` | 4 | routine → task → run (**applied**) |
| 11 | `0033_skills_metadata.sql` | 4 | skill frontmatter columns (**applied**) |
| 12 | `0034_workspace.sql` | 5 | workspace bucket + `workspace_files` (**select-only RLS**) — **applied** |
| 13 | `0035_approvals_drop_legacy_lookup.sql` | 5 | remove the legacy `(run, tool)` fallback — **not applied** (waits for the TTL drain) |
| 14 | — | 6/7 | no migration expected (only if Q15 needs a marker → `0036_*`) |

> **Phase 2 moves (decided after this plan was written):** step 4 (`0026`, the approval argument binding) is built in **Phase 2**, not Phase 3 (D-A). Step 6 stays Phase 4 but **without** `routines.group_id` — a routine targets a Bot and Phase 4 creates one `work_task` per fire (D-C).

> **Phase 3B moves (decided 2026-12-02):** the batch-approval migrations take `0028` (`approval_batches`) and `0029` (`approval_flags`) — both already applied to the real project, so they cannot be renumbered without a data migration. The Phase 4/5 steps therefore move to `0030`+ (`routines_work_task`, `workspace`, `approvals_drop_legacy_lookup`), and a possible Phase 6/7 marker moves to `0033_*`. **Only the numbering changed** — no step's content, order or risk changed.

> **Phase 3C moves (decided 2026-12-05):** Phase 3C adds two migrations, so the Phase 4/5 steps move once more: `0030` = `approval_flags_typed`, `0031` = `mcp_read_only_trust` (both applied to the real project), `0032` = `routines_work_task`, `0033` = `workspace`, `0034` = `approvals_drop_legacy_lookup`, and a possible Phase 6/7 marker moves to `0035_*`. **Only the numbering changed** — no step's content, order or risk changed.

> **Phase 4 moves (decided 2026-12-06):** Phase 4 adds a second migration — the skill frontmatter columns — so the Phase 5 steps move once more: `0032` = `routines_work_task`, `0033` = `skills_metadata` (both applied to the real project), `0034` = `workspace`, `0035` = `approvals_drop_legacy_lookup`, and a possible Phase 6/7 marker moves to `0036_*`. **Only the numbering changed** — no step's content, order or risk changed.

---

## Step 1 — `0023_work_tasks.sql` (Phase 2)

- Create `work_tasks` per `data-model.md` §2 — columns `id, user_id, agent_id, root_task_id, parent_task_id, stage, depends_on, idempotency_key, conversation_id, routine_id, objective, brief, plan, status, result, completion_criteria, revision_count, started_at, finished_at, created_at, updated_at` — plus the indexes from §2 (including GIN on `depends_on` and the partial unique `(user_id, idempotency_key)`).
- **RLS: authenticated clients get SELECT only.** Enable RLS, create only `work_tasks_select_own` (`for select using (user_id = auth.uid())`), and `revoke insert, update, delete on table work_tasks from authenticated, anon`. No insert/update/delete policies exist. All writes go through the service role (`supabaseAdmin()`), which bypasses RLS.
- `update_updated_at_column()` trigger (already defined in `0018:14-20` — do not redefine).
- `notify pgrst, 'reload schema'`.
- **Reversible:** `drop table work_tasks` (nothing references it yet).
- **Backfill:** none.
- **Production risk:** low for the table itself. **The security-critical part is the grant revoke**: Supabase grants DML on public tables to `authenticated` by default, so a table without an explicit revoke is writable by any user-JWT client *even with RLS enabled* — and `status`/`result`/`brief.allowed_tools` must never be client-writable (they encode the approval gate and the delegation ceiling). Symptom of a missing revoke: a client `update` succeeds instead of failing with `42501`.
- **Mandatory test:** a user-JWT client must fail on `update` and `delete` (expect `42501 permission denied`); `select` of own rows succeeds; `select` of another user's rows returns nothing. Assert the policy list contains only the select policy **and** that `has_table_privilege('authenticated', 'work_tasks', 'UPDATE')` is false.

## Step 2 — `0024_agent_runs_work_task_id.sql` (Phase 2)

- `alter table agent_runs add column work_task_id … on delete set null` + partial index.
- **Reversible:** `drop column work_task_id` (drops its index too).
- **Backfill:** none — **confirmed (Q10)**: existing runs are history; linking them to invented tasks would fabricate data.
- **Production risk:** `agent_runs` is the hot table. `add column` with no default is a catalog-only change in Postgres (fast, no rewrite). **Never** add it `NOT NULL` or with a volatile default. Test: start a Task Mode run before/after; verify `createRun` still inserts (`runs.ts:59-86`).

## Step 3 — `0025_memories_scope.sql` (Phase 2)

- Add `scope` (default `'user'` + CHECK), `agent_id`, `work_task_id`, the two partial indexes and the GIN-free scope lookups from `data-model.md` §4.3.
- Update the `search_memories` / `search_notes` RPCs with a **backward-compatible** scope parameter (default `'user'`) in the same migration, so old callers behave identically.
- **Reversible:** drop columns; restore prior RPC bodies (keep the old definitions in a comment block at the top of the migration).
- **Backfill:** implicit via default (`scope='user'`).
- **Production risk — highest of Steps 1–3.** An RPC signature change can break callers mid-deploy: the API process may hold the old definition while PostgREST serves the new one. Mitigations: (a) additive parameter with default, never a changed return shape; (b) apply while no runs are in flight, or accept one retry cycle; (c) test `recall_memory` / `list_memories` / `search_notes` immediately after apply. Also: the CHECK on `scope` means a future fourth scope needs a constraint swap (same pattern as `0014:10-12`).

### 3a. Every access path on `memories` and the predicate it needs

The RPCs are **not** the whole surface. Verified today: exactly three direct `.from("memories")` statements exist (`search.ts:197`, `search.ts:212`, `search.ts:248`); every other path funnels through the helpers below. Each one must carry a scope predicate, or bot/task rows leak into user-level lists and search.

| # | Path | Where | Statement today | Predicate to add |
|---|---|---|---|---|
| 1 | Semantic search (RPC) | `lib/knowledge/search.ts:95` → RPC `search_memories` (`0003:105`) | `rpc(p_user_id, query_embedding, k)` | new `p_scope` param, default `'user'`; callers pass explicitly |
| 2 | Near-duplicate check inside `upsertMemories` | `search.ts:236` → RPC `search_memories` | `rpc(...)` | pass the **same scope** — dedupe *within* scope, never across scopes (a bot-scope fact must not be suppressed by a user-scope twin) |
| 3 | `listMemories` (direct select) | `search.ts:195-201` | `select … eq("user_id", userId)` | add `eq("scope", scope ?? "user")` |
| 4 | `deleteMemory` (direct delete) | `search.ts:212` → `DELETE /api/memories/:id` (`app/api/memories/[id]/route.ts:10`) | `delete … eq("id").eq("user_id")` | add `eq("scope", "user")` — the user-level "forget" path must not silently delete bot/task rows (those have their own flows) |
| 5 | `upsertMemories` insert | `search.ts:248` | `insert({ user_id, kind, content, … })` | write `scope` explicitly (`'user'` today; `bot`/`task` when Q6 lands) |
| 6 | Conversation extraction | `lib/memory/extract.ts:109` (→ `upsertMemories`) | writes via the helper | `scope='user'` for chat + routine extraction; `bot`/`task` scope when durable-run extraction lands (Q6) |
| 7 | `recall_memory` tool (agent) | `lib/agent/tools.ts:338` → `searchMemories` | helper | `scope='user'` today; Phase 2/3 adds an explicit scope argument for Bot/task callers |
| 8 | `recall_memory` / `save_memory` tools (chat) | `lib/tools/knowledge.ts:73,92` | helpers | `scope='user'` |
| 9 | `list_memories` tool | `lib/agent/tools.ts:346`, `lib/tools/knowledge.ts:105` → `listMemories` | helper | `scope='user'` |
| 10 | Memories UI list | `app/api/memories/route.ts:8` → `listMemories` | helper | `scope='user'` — bot/task memories get their own Bot-scoped view, not this list |
| 11 | Chat system prompt | `lib/chat/system-prompt.ts:49` (search), `:61` (list) | helpers | **always** `scope='user'` — ordinary chat must never see Bot/task-scoped memory ambiently |
| 12 | Canvas refresh | `lib/canvases.ts:154` → `searchMemories` | helper | `scope='user'` (its source was a user-level recall) |
| 13 | Group privacy filter | `lib/groups/privacy.ts:15-16` | strips `recall_memory`/`list_memories` for private models | orthogonal — unchanged; scope predicates still apply underneath |
| 14 | Vault sync | `lib/vault/github.ts` | touches `notes`/`note_chunks` only | no `memories` access (verified) |

**Rule:** a scope argument that defaults to `'user'` everywhere it is not explicitly set. No caller can accidentally widen by forgetting it; only an explicit scope can.

## Step 4 — `0026_approvals_args_digest.sql` (Phase 2 — moved by D-A)

- Add nullable `args_digest` + index `(run_id, tool_name, args_digest)`, and **`consumed_at timestamptz`** (the post-execution consume marker, ADR §8).
- `args_digest` = the same canonical SHA-256 used by `approvalInputDigest` (`approval-grant.ts:73-81`), computed server-side when the row is created.
- The execution idempotency key `K = sha256(run_id | tool_name | args_digest)` is **derived at runtime, not stored** — it is reproducible from the row.
- **Reversible:** drop columns/index.
- **Backfill:** none. New rows get the digest; pending legacy rows (`NULL`) use the fallback lookup until the 24 h TTL drains them (`approvals.ts:74`). Fallback removal is a **later, separate** migration (Step 10) — never in the same deploy as the code that reads it.
- **Production risk:** low; index build on a small table. Risk is *code* ordering: deploy readers-tolerant-of-NULL first, then writers-that-set-digest, then the cleanup migration.

## Step 5 — `0027_agent_roster.sql` (Phase 3) — from ADR §5

- Create `agent_roster (id, user_id, agent_id, owner_agent_id, created_at)` — unique `(owner_agent_id, agent_id)`, index `(agent_id)`, FKs to `agents` (`on delete cascade`, matching `agent_skills`/`group_members` — a deleted Bot's roster rows go with it) and `auth.users` (`on delete cascade`).
- **RLS: this is user-editable *configuration*** (like `agents`), so unlike `work_tasks` it gets own-row insert/update/delete policies — the distinction the addendum draws is config vs. execution state. The *effect* of a roster (which delegation is allowed) is still enforced server-side at delegation time, never by the client.
- **Backfill:** none — a supervisor with **no roster rows keeps the open pool** (today's `loadSpecialists`, `supervisor.ts:498-505`), which is the transitional rule in ADR §5 (final default = **Q19**).
- **Reversible:** `drop table agent_roster`.
- **Production risk:** low for the schema; the *behavioral* risk is a supervisor that accidentally gains roster rows and silently loses access to specialists — delegation then fails with "target not in roster". Test both directions (empty roster = legacy pool; roster = exactly those Bots).

## Step 6 — `0028_approval_batches.sql` (Phase 3B — **applied**)

- Add `approvals.batch_id uuid` (nullable) + index `idx_approvals_batch`. Every approval a delegated round raises carries the same `batch_id`, so the card is one batch and the batch decision endpoint decides its items together. Rows raised outside a batch (ordinary chat, routines) keep `batch_id` NULL and behave exactly as before.
- **Reversible:** `alter table approvals drop column if exists batch_id; drop index if exists idx_approvals_batch;` — the column is nullable and nothing else depends on it, so the rollback is clean.
- **Backfill:** none — existing rows stay outside a batch.
- **Production risk:** low. The column is additive and nullable; the only hazard is code that assumes every row has a batch (`batch_id is not null` filters must never gate the ordinary approval path).

## Step 7 — `0029_approval_flags.sql` (Phase 3B — **applied**)

- Add `approvals.flagged boolean NOT NULL DEFAULT false`. The `verify` node judges the round's proposals before the lead raises the batch; an item it flags is shown in its own list on the card, is never decidable, and the lead never executes it — whatever the batch decides. Rows raised outside a batch keep the default false.
- **Reversible:** `alter table approvals drop column if exists flagged;` — the default false means existing rows read as unflagged.
- **Backfill:** implicit via the default (all existing rows are `false`).
- **Production risk:** low. The deterministic safeguards of the Phase 3B follow-up need **no** migration of their own — a provenance or duplicate flag rides in the row's `reason` as a trailing `[flag:…]` marker, so a flagged row is still one row with one flag column. (Phase 3C moved those flags to a typed column — see Step 8 — and the marker is now only a read-only fallback for rows written by an older server.)

## Step 8 — `0030_approval_flags_typed.sql` (Phase 3C, A2 — **applied**)

- Add `approvals.flags jsonb NOT NULL DEFAULT '[]'::jsonb`. The typed flags become the source of truth for what the card shows and what may be decided; the old `[flag:…]` marker in `reason` is read only as a fallback for a row written by an older server.
- The codes are closed and owned by the shared schema: `target_not_in_research`, `duplicate_target` (the user's per-item override — decidable, never included in "approve all") and `verifier_flagged` (never decidable, never executed).
- **Reversible:** `alter table approvals drop column if exists flags;` — the default `'[]'` means existing rows read as unflagged, and the legacy marker still renders their flag.
- **Backfill:** the rows whose `reason` carries a marker get that code; a `flagged` row without a marker becomes `verifier_flagged` (that is what it meant). Idempotent — a re-run only touches rows with an empty flag list.
- **Production risk:** low. The column is additive with a constant default (no table rewrite on a hot table), and the readers tolerate both shapes. Risk is *code* ordering: deploy the tolerant reader first, then the writer.

## Step 9 — `0031_mcp_read_only_trust.sql` (Phase 3C, Part C — **applied**)

- Add `mcp_tools.annotations jsonb` (the server's MCP tool annotations — `readOnlyHint`, `destructiveHint`, … — cached at discovery) and `agent_mcp_tool_permissions.approval_override boolean` (the user's *explicit* decision: `TRUE` = approval required, `FALSE` = no approval, `NULL` = no choice).
- The annotations are **untrusted claims**: a claim, never a decision. They are stored so the trusted signal can point at something the server actually said, and so a later run can re-derive the classifier's verdict without asking the server again.
- The override column exists because attaching an integration **seeds** a permission row per tool with the catalog default: the mere existence of a row must not be read as "the user chose this", or every server judgement would be frozen at attach time.
- **Reversible:** `alter table mcp_tools drop column if exists annotations; alter table agent_mcp_tool_permissions drop column if exists approval_override;` — the defaults stay as they are; re-discovery restores them.
- **Backfill:** (a) a permission row whose `approval_required` differs from the tool's then-current `approval_required_default` was changed by the user → it becomes an explicit override (this runs *before* the defaults are reset, so it compares against the defaults the rows were seeded with); (b) every catalog row without a read-only annotation goes back to approval-required — a name or a description is not a signal. Idempotent: a re-run never re-arms a trusted row (the annotation check still holds).
- **Production risk:** low for the schema; the *behavioral* risk is the catalog default moving. A tool that used to be approval-free because its name looked like a read is approval-required again until the next discovery stores a real annotation — the safe direction. Mandatory check: `select count(*) from mcp_tools where approval_required_default = false` must be 0 right after the backfill, and every tool whose `annotations ->> 'readOnlyHint' = 'true'` must be re-discovered before it can run without approval.

## Step 10 — `0032_routines_work_task.sql` (Phase 4 — **applied**)

- Behavior-only change in `fireRoutine` (`apps/api/lib/routines/scheduler.ts`): insert `work_task` first, then the run with `work_task_id`. **No `routines.group_id`** (D-C): a routine targets a Bot; Phase 4 creates one `work_task` per fire.
- The occurrence's identity is the **occurrence**: `client_request_id = routine:{routine_id}:{scheduled_for}` — the same occurrence always resolves to the same task.
- The migration itself is **behavior-only** (no column is added): it adds the index `idx_work_tasks_routine_created (routine_id, created_at desc)` that the routine history reads.
- **Reversible:** code revert (the index is dropped with the migration).
- **Backfill:** none — past routine runs stay task-less.
- **Production risk:** the unique `(routine_id, scheduled_for)` idempotency anchor (`agent_runs`) must stay. Creating a task *before* the run opens a failure window (task created, run insert fails) — **the window is closed by reuse, not by a sweep**: the task's idempotency key is stable per occurrence, so the next attempt of the same occurrence **reuses** the `pending` task, and the unique run index still rejects the duplicate run. Test: `check-routines.ts` stays green (it asserts the task before the run, the run's `work_task_id` and the task cleanup).

## Step 11 — `0033_skills_metadata.sql` (Phase 4 — **applied**)

- Add the additive frontmatter columns to `skills`: `version text`, `optional_tools text[]`, `input_schema jsonb`, `output_format text`. The vault bundles (`skills/<slug>/SKILL.md`) may carry them; a skill that does not is exactly as it was.
- **Only `tools` narrows.** `optional_tools`, `input_schema` and `output_format` are **descriptive** — they never widen a ceiling, never add a tool and never remove an approval.
- **Reversible:** `alter table skills drop column if exists version; … drop column if exists output_format;` — the columns are nullable and the parser tolerates their absence.
- **Backfill:** none — the existing skills keep their current shape; the sync writes the new fields only when a bundle carries them.
- **Production risk:** low — additive nullable columns on a small table. The risk is *semantic*: a reader that treats `optional_tools` as an allow-list would widen the gate. It is descriptive only, and the narrowing rule stays `tools`.

## Step 12 — `0034_workspace.sql` (Phase 5A — **applied**)

- Create private bucket `workspace` + bucket policies mirroring `0002:81-89` / `0011:14-22` (foldername[1] = uid), `workspace_files` table with **select-only RLS** (`data-model.md` §3), `notify pgrst`.
- **Revoke DML** on `workspace_files` from `authenticated, anon` — `status='kept'` means the file passed the run-end Review Files approval (a gated sensitive action); a client-side update would bypass that gate, and a client-side delete would erase the review trail.
- Quota/TTL constants live in code (env: `WORKSPACE_TTL_HOURS`, `WORKSPACE_USER_QUOTA_BYTES`, `WORKSPACE_MAX_FILE_BYTES`, `WORKSPACE_RUN_QUOTA_BYTES`), not in the table.
- **Reversible:** drop policies, table, bucket (objects under the bucket go with it — accept that only during review-window cleanup, or `update … set status='discarded'` first).
- **Backfill:** none (no workspace exists).
- **Production risk:** storage RLS mistakes are the classic silent failure — a permissive policy exposes objects cross-user. Mandatory tests: (a) user A cannot `GET` user B's object path (same style as the existing bucket policies); (b) a user-JWT client cannot `update`/`delete` `workspace_files` rows (`42501`); (c) `status` can only become `kept` through the approval path (service role). Second risk: Free-tier 1 GB — the purge job must run before real traffic, else writes start failing mid-run (assessment R-4).
- **As shipped (2026-12-06):** the migration is **applied to the real project** and verified by `npm run check:workspace-db --workspace api` — a real user JWT proves that the bucket is private with **exactly one** policy (a per-user SELECT), that `authenticated` holds no INSERT/UPDATE/DELETE on `workspace_files`, that a client write fails with `42501`, that a foreign owner's rows and objects are invisible, that the path and the status vocabulary are closed (`23505` / `23514`), and that the real TTL purge throws an expired file away (row first, object second) and is idempotent. The shipped table also carries `run_id` and `content_hash` (the digest the Review Files keep is bound to) — see `data-model.md` §3.

## Step 13 — `0035_approvals_drop_legacy_lookup.sql` (Phase 5, **not applied** — waits for the TTL drain)

- Drop the `args_digest is null` fallback path in code; optionally backfill digests for decided rows if audit queries need it (not required).
- **Precondition check:** `select count(*) from approvals where status='pending' and args_digest is null` = 0.
- **Reversible:** code revert only.

## Step 14 — Phase 6/7 (no migrations expected)

Frontend screens and hardening read existing data. Only if Q15 (review inbox for routines) needs a marker column would a `0036_*` appear — decide then.

---

## Summary of what could break production

| Step | Failure mode | Guard |
|---|---|---|
| 1 | **Client can write task rows** (default grants) → forged status/result/ceiling | explicit `revoke insert, update, delete … from authenticated, anon`; privilege assertion + JWT-negative test |
| 1 | Table invisible to Data API | `notify pgrst` + smoke test |
| 1 | Missing `root_task_id`/`stage`/`depends_on` → ADR stage model can't be expressed | columns in the same migration (no later ALTER on a live table) |
| 2 | Slow alter on hot `agent_runs` | nullable/no-default only; never NOT NULL |
| 3 | RPC callers break mid-deploy | additive params; verify `recall_memory`/`search_notes` after |
| 3 | **Bot/task memory leaks into user-level lists** (raw selects skip the predicate) | the 14-row access-path table in Step 3a; checklist 2.3 + 2.8 isolation tests |
| 4/12 | Approval lookup reads wrong row / consume races | NULL-tolerant readers first; cleanup only after TTL drain; consume is a conditional update |
| 5 | Supervisor silently loses its specialist pool | roster-empty = open pool; two-direction test |
| 6/7 | A batch row's `batch_id`/`flagged` misread → the card splits, or a flagged item becomes decidable | nullable `batch_id` (rows outside a batch behave exactly as before); `flagged` NOT NULL DEFAULT false; the flags ride in the row's `reason`, so the safeguards need no migration of their own |
| 8 | A typed flag is misread → a held-back item becomes decidable | closed code set in the shared schema; the reader tolerates the legacy marker; `verifier_flagged` is never decidable |
| 9 | The approval default moves → a mutating tool runs unattended | the default only ever moves to *more* approval; a tool runs without approval only with a verified server's `readOnlyHint` **and** a low-risk classifier verdict **and** no user override; the user's explicit choice always wins |
| 10 | Duplicate routine occurrences | keep unique `(routine_id, scheduled_for)`; keep `check-routines.ts` green; the task's idempotency key is stable per occurrence, so a failed run insert leaves a `pending` task that the **next attempt of the same occurrence reuses** |
| 11 | A descriptive skill field is read as a permission | `optional_tools` / `input_schema` / `output_format` are descriptive only; **only `tools` narrows**, and narrowing is an intersection |
| 12 | Cross-user object exposure; quota exhaustion; client bypassing the keep gate | bucket isolation test; JWT-negative write test; the **existing** approval sweep purges the expired files (no second scheduler) |

Rollback per step is dropping the added column/table/policy — no data is destroyed by any reversal except Step 11's bucket drop (documented above).
