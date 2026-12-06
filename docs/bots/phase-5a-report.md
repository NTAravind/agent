# Phase 5A — report

**Branch:** `phase-3b` · **Date:** 2026-12-06 · **Status:** complete — suite green (**950/950** API, **12/12** mobile), **one migration** applied to the real project and verified with a real user JWT, **one live check** against the real provider · **stopped before Phase 5B**.

Phase 5A gives a run a **shared file space** and gives the user the last word over it. Five steps, in order: **0** a run that fails before its first node leaves its task `failed`; **1** the workspace bucket + `workspace_files` table; **2** the paths, the service and the `ws_*` tools; **3** the file manifests that travel with the handoffs; **4** the run-end **keep-or-discard** review; **5** the isolation, crash and live checks. No second scheduler (the existing approval cron is still the only one), no second approval mechanism (the Phase 3B batch machinery does the work), and the gate is never bypassed.

---

## 1. The migration (`0034_workspace.sql`)

| Where | Result |
|---|---|
| **Clean DB** | Applied to a local Postgres 18.3 database restored from the project's schema **with the workspace objects removed** (the pre-0034 state): `CREATE TABLE`, the four indexes, the trigger, the bucket row, the storage policy, the table policy, the revoke and the grant — **no error**. |
| **Schema copy** | Applied to a **copy of the current schema** (a `pg_dump --schema-only` of the real project, restored locally): **idempotent** — a second apply only re-creates the policy and the trigger and re-runs the revoke/grant; every `CREATE` is `IF NOT EXISTS`. |
| **Real project** | **Applied to `jygslsiqxjacwnwmfsgn`** and verified by `npm run check:workspace-db --workspace api` — **29/29 checks passed** with a **real user JWT** minted through the auth server. |
| **Rollback** | The documented rollback was executed on the local copy: `drop table … cascade`, `delete from storage.buckets …`, `drop policy …` — the table, the bucket row and the policy are gone, and the migration **re-applies cleanly afterwards** (the cycle closes). |

The rollback needs one line the first draft of the file did not have:

```sql
set storage.allow_delete_query = 'true';   -- storage protects its own tables
```

Supabase's `storage.protect_delete()` trigger refuses a direct `DELETE` on `storage.buckets` unless that setting is on, so the rollback as originally written would have failed halfway. The migration file's ROLLBACK block now says so (comment-only change — the schema is untouched, and the migration is already applied).

**What the real project holds now:** the private `workspace` bucket with **exactly one** policy (a per-user SELECT), the `workspace_files` table (17 columns, a closed status vocabulary, `unique (user_id, path)`, 4 indexes, the shared `updated_at` trigger), RLS with **one** SELECT-only owner policy, and the grant-level revoke of INSERT/UPDATE/DELETE from `authenticated, anon`.

**`0035_approvals_drop_legacy_lookup.sql` was NOT done.** It waits for the legacy-approval TTL drain (`select count(*) from approvals where status='pending' and args_digest is null` = 0). Phase 5A added **no** new migration.

---

## 2. What each step does, and the test that proves it

### Step 0 — a run that fails before its first node leaves the task `failed`

| Behavior | Proving test (`apps/api/lib/work-tasks/__tests__/pending-failed.test.ts`, 11) |
|---|---|
| `pending → failed` is in the **shared** transition table, for the **service** only | *"is in the shared table, for the service only"*, *"a client may never use it"*, *"a child may never use it"*, *"the lead may not use it either — the service observes the failure"* |
| The writer applies it **for the service** | *"the writer applies it for the service"*, *"the writer refuses it for a client"*, *"the writer refuses it for a child — even on its own task"* |
| A pre-first-node failure ends the task `failed` | *"a pre-first-node failure ends the task failed"* |
| The same failure applied twice changes nothing | *"is idempotent — the same failure applied twice changes nothing"* |
| A task that already started keeps the lead's decision | *"a task that started keeps the lead's decision — it is not failed behind its back"* |
| Only the task the failed run points at is touched | *"only the task the failed run points at is touched"* |

Code: `packages/shared/src/transitions.ts`, `apps/api/lib/work-tasks/run-sync.ts`, `docs/bots/phase-1/data-model.md` §6.

### Step 1 — the workspace bucket and the `workspace_files` table

| Behavior | Proving test (`apps/api/lib/workspace/__tests__/migration-security.test.ts`, 10) + the real-DB check |
|---|---|
| The bucket is created **idempotently** and is **private** | *"creates the private `workspace` bucket idempotently"* · *"the bucket is private — public=false"* |
| The bucket carries **exactly one** policy — a per-user SELECT | *"gives the bucket exactly one policy — a per-user SELECT"* · *"the bucket carries exactly one policy — a per-user SELECT"* · *"there is no client INSERT/UPDATE/DELETE policy on the bucket"* |
| The table has the columns the workspace needs | *"creates `workspace_files` with the columns the workspace needs"* |
| The status vocabulary is **closed** | *"restricts `status` to the four workspace states"* · *"an unknown status fails with 23514 — the vocabulary is closed"* |
| One path = one file | *"keeps one path one file"* · *"a duplicate (user_id, path) fails with 23505"* |
| The roots, the expiry and the status are indexed | *"indexes the roots, the expiry and the status"* |
| `updated_at` is maintained by the **shared** trigger | *"maintains `updated_at` with the shared trigger"* |
| The clients get **SELECT only** | *"gives the clients SELECT only"*, *"never grants a client write policy"* · *"authenticated holds no INSERT/UPDATE/DELETE privilege on workspace_files"* · *"a client UPDATE (status → kept) fails with 42501"*, *"a client INSERT (a forged kept file) fails with 42501"* |
| The PostgREST schema is reloaded | *"reloads the PostgREST schema"* |

### Step 2 — the paths, the service and the `ws_*` tools

| Behavior | Proving test (`apps/api/lib/workspace/__tests__/paths.test.ts` 14, `service.test.ts` 24, `tools.test.ts` 9) |
|---|---|
| The temp and artifacts paths are built from the run context | *"builds the temp and the artifacts path of a relative path"* |
| A path that climbs out, is absolute, has a backslash or a null byte is refused | *"refuses a path that climbs out with `..`"*, *"refuses an absolute path"*, *"refuses a backslash"*, *"refuses a null byte"* |
| The reserved directories (`.temp`, `artifacts`) are refused as a model path | *"refuses the reserved directories"* |
| Unicode is normalized — one name is one file | *"normalizes unicode so one name is one file"* |
| A path resolves back to its relative form **only inside the root** | *"resolves a path back to its relative form — and only inside the root"* |
| A file is written and recorded; too large is refused | *"writes a file and records it"*, *"refuses a file that is too large"* |
| Only **text-like** types are stored; an executable/archive is refused whatever it claims to be | *"refuses a media type that is not text-like"*, *"refuses an executable or an archive whatever it claims to be"* |
| The **user** and the **run** quotas are checked before a byte is written | *"refuses a write that would pass the user's quota"*, *"refuses a write that would pass the run's quota"* |
| A temp file may be replaced; a kept one may not | *"replaces a temporary file but never a kept one"* |
| A read comes back wrapped as **untrusted data** | *"reads a file back and marks the content as untrusted data"* |
| A private file is invisible to a run that may not see private context | *"refuses to read a private file from a run that may not see private context"*, *"mirrors the group privacy rule for who may read a private file"* |
| The listing shows the run's own root only, and leaves the discarded ones out | *"lists the files of its own root and leaves the discarded ones out"*, *"never lists a file of another root"* |
| The keep = **copy, verify, then remove the source**; a crash resumes it | *"keeps a file: copy, verify, then remove the source"*, *"resumes a keep whose copy already happened"*, *"keeps a file only once"* |
| A file that changed under the user is **not** kept | *"refuses to keep a file that changed under the user"* |
| A discard removes the object and marks the row `discarded` | *"discards a file: the object goes, the row says discarded"* |
| The purge is **row first, object second** and survives a failed removal | *"purges an expired file: the row first, the object second"*, *"keeps the row discarded even when the object cannot be removed"* |
| The status vocabulary stays closed in code too | *"keeps the status vocabulary closed"* |
| The tools exist **only** when the backend is `supabase` | *"are offered when the backend is supabase"*, *"are not offered when the workspace is switched off"*, *"are not offered when the backend is unknown"*, *"do not appear on a capability card while the workspace is off"* |

Code: `apps/api/lib/workspace/{config,paths,service,tools}.ts`, wired into `apps/api/lib/agent/tools.ts`, `graph.ts` and `capability.ts`; `modelAllowsPrivate` moved to `apps/api/lib/groups/privacy.ts` (the workspace reuses the group's privacy rule).

### Step 3 — the manifests that travel with the handoffs

| Behavior | Proving test (`apps/api/lib/workspace/__tests__/manifest.test.ts` 10, `handoff.test.ts` 3, `group-handoff.test.ts` 3) |
|---|---|
| A manifest entry is accepted only for a file the author **really wrote** | *"accepts an entry the author really wrote"*, *"rejects an entry for a file the author did not write"*, *"rejects an entry for a file that does not exist"* |
| A file outside the run's root is refused | *"rejects an entry for a file outside the run's root"*, *"rejects an entry that tries to climb out of the workspace"* |
| An entry whose file changed under the reader is refused | *"rejects an entry whose file changed under the reader"* |
| The manifest carries **metadata only** — never the bytes | *"renders the manifest as paths and metadata only"* |
| The stage *k → k+1* handoff carries the earlier stage's files | *"carries the manifest of stage 0 into stage 1"*, *"keeps the manifest out of a failed stage's files"*, *"reports the manifest as the child's outcome"* |
| The group handoff carries the member's manifest | *"keeps the manifest of the handing-off member"*, *"drops a malformed manifest entry"*, *"has no manifest when the handoff carries none"* |
| A private file is listed for a private-capable target only | *"lists a private file for a private-capable target only"*, *"carries a non-private file to any target"* |

Code: `apps/api/lib/workspace/manifest.ts`, the shared `WorkspaceManifestEntrySchema`, `apps/api/lib/agent/{delegation-runtime,supervisor}.ts`, `apps/api/lib/groups/{types,tools}.ts`, `apps/api/lib/agent/group.ts`.

### Step 4 — the run-end keep-or-discard review

| Behavior | Proving test (`apps/api/lib/workspace/__tests__/review.test.ts` 16, `review-wiring.test.ts` 10, plus `ceiling.test.ts` +4, `tools.test.ts` +4, `batch-sweep.test.ts` +5, `batch-execution.test.ts` +3, mobile +4) |
|---|---|
| The card's args are **exactly** the five fields it shows | *"carry exactly the five fields the card shows"*, *"the args are exactly the five fields the card shows"* |
| The **author** rides in the server-written reason, never in the args | *"keep the author out of the args — it rides in the server-written reason"*, *"the author rides in the server-written reason, never in the args"* |
| The args are bound to the digest the gate resolves | *"bind the args to the digest the gate will resolve"* |
| The deliverables come first on the card | *"stamp the deliverables first"* |
| One card per end of run — raising it twice never duplicates it | *"is idempotent: a second raise returns the same batch"*, *"raises nothing when there is no file"* |
| Approve = keep, deny = discard, expiry = discard | *"turn an approval into a keep the server may execute"*, *"turn a denial into a discard"*, *"turn an expiry into a discard"* |
| The keep is the **server's own** call | *"the keep is the server's own call"* (`server: true`), *"refuses a model's own keep — only the server may keep a file"* |
| The disabled workspace reviews **nothing** | *"does nothing when the workspace is switched off"* · *"a disabled workspace reviews nothing and raises no card"* |
| A delegated child **never** raises the card | *"does nothing when the run is not the top of its own tree"* |
| A run with no files reviews nothing | *"does nothing when the run wrote no file"* |
| An **unattended** run never parks — its files wait for the TTL | *"never parks an unattended run: the files wait for the TTL"* |
| The attended path raises one card and parks the run | *"raises one card and parks the run"* |
| The resume keeps the approved file and discards the denied one | *"keeps the approved file and discards the denied one on the resume"* |
| The model never sees the keep tool; it is not on a capability card | *"is never offered to a model"*, *"never appears on a capability card"* |
| The keep is a **sensitive** tool — it always needs a decision | *"is a sensitive tool: keeping a file always needs a decision"* |
| A model's forced keep is refused **before** any approval lookup | *"refuses a model's own keep — only the server may keep a file"* (the policy runs first) |
| The keep de-duplicates on the execution key `K` | *"de-duplicates the keep on the execution key K"* |
| Both graphs route the review round through the **shared** gate and end the run after it | *"sends the approved keeps through the shared gate"*, *"ends the run after the review round instead of starting another turn"*, *"ends the lead's run after the review round"* |
| The sweep waits for **every** batch of the run and then purges the expired files | *"leaves the run parked while the review batch waits for a human"*, *"resumes the run once every batch of it is decided"*, *"expires the review rows that nobody decided"*, *"purges the expired workspace files in the same tick"*, *"never lets a failed purge stop the approval sweep"* |
| The mobile card shows path, size, type, description and author, and speaks of **files** | *"shows the path, the size, the description and the author"*, *"speaks of files, never of recipients"*, *"keeps one decision per file"*, *"denies a file with one request"* |

Code: `apps/api/lib/workspace/review.ts`, `apps/api/lib/policy/tools.ts` (`SERVER_ONLY_TOOLS`), `apps/api/lib/agent/{graph,supervisor,approval-batch,batch-sweep,notifications,state,tools}.ts`, `apps/api/lib/approvals.ts`, `apps/mobile/src/lib/approval-batch.ts`, `apps/mobile/src/components/approval-batch-card.tsx`.

---

## 3. The suites and the live checks

| When | API | Mobile |
|---|---|---|
| Before Phase 5A | 828/828 | 8/8 |
| After step 0 | 839/839 | 8/8 |
| After step 1 | 849/849 | 8/8 |
| After step 2 | 892/892 | 8/8 |
| After step 3 | 908/908 | 8/8 |
| After step 4 | **950/950** | **12/12** |
| **After step 5 (now)** | **950/950** | **12/12** |

`npm run typecheck` (API) is green; `npx tsc --noEmit` and `npx expo lint` (mobile) are green — the lint shows only the **37 pre-existing warnings** in untouched files. `npx eslint` on the new workspace modules and the two new scripts: **0 errors, 0 warnings**. (The API repo has one **pre-existing** lint error — `prefer-const` on `lib/policy/tools.ts:199`, in `effectiveTools`, which predates Phase 5A and was left alone.)

### The live check — `npm run check:workspace --workspace api`

A **real model** writes the files with the real `ws_write` tool; the real service, the real review, the real card view, the real decision planner and the real shared tool round then run over them. The stores are in-memory fakes: **no database row and no stored object** are left behind. It consumes provider quota. **22/22 checks passed** on 2026-12-06:

```
Providers with a key: google, groq, openrouter
Models: google:gemini-3.6-flash (then the fallback chain)
  google:gemini-3.6-flash: failed (… high demand …) — trying the next model

— Model (groq:gpt-oss-120b) —
  2 ws_write call(s): research/summary.md, data/rows.csv
✔ the model wrote the files with the real tool — 2 call(s)
✔ the service wrote them into the run's own root — 11111111-…/root-1/.temp/research/summary.md, 11111111-…/root-1/.temp/data/rows.csv
✔ every file is temporary until the user decides
✔ the review raised one card and parked the run — 2 row(s)
✔ one item per file — 2 row(s) for 2 file(s)
✔ the rows wait for a decision and carry the file's digest
✔ the args are exactly the five fields the card shows
✔ the author rides in the server-written reason, never in the args — Written by agent-1
✔ the card renders — 2 item(s)
✔ the card shows the path, the size and the description
✔ the decision planner accepts the per-item decisions
✔ the approved file becomes the keep call, the denied ones are discarded — 1 keep(s), 1 discard(s)
✔ the shared gate let the server's keep through
✔ the keep consumed its own approval, once — 1 approval(s) consumed
✔ the kept file lives under artifacts/ — 11111111-…/root-1/artifacts/research/summary.md
✔ the kept file's bytes survived the move
✔ the discarded file is gone
✔ the crash path still leaves the file waiting for a decision
✔ the keep resumes the copy instead of copying twice
✔ another user's context lists nothing
✔ another user's context reads nothing
✔ a disabled workspace reviews nothing and raises no card — 0 call(s), 0 row(s)

— Summary —
model:            groq:gpt-oss-120b
files written:    2
card items:       2
kept:             1
discarded:        1
approvals used:   1

22/22 checks passed
```

The default model (`google:gemini-3.6-flash`) answered with **503 high demand** on the free tier at that moment; the check walks the registry's own fallback chain until a model actually calls the tool, and the report names the model that ran (`groq:gpt-oss-120b`). The check covers the **isolation** (another user's context lists and reads nothing) and the **crash** path (a keep whose copy already happened resumes instead of copying twice).

### The real-database check — `npm run check:workspace-db --workspace api`

The **real** project, the **real** bucket, the **real** policies and a **real user JWT** (minted through the auth server). The rows and objects it creates are removed again (`workspace_files` rows left: **0**, workspace objects left: **0**). **29/29 checks passed**:

```
✔ the migration is applied (table + bucket) — workspace_files + workspace bucket
✔ the bucket is private — public=false
✔ the bucket carries exactly one policy — a per-user SELECT — workspace_read_own SELECT
✔ there is no client INSERT/UPDATE/DELETE policy on the bucket — SELECT
✔ authenticated holds no INSERT/UPDATE/DELETE privilege on workspace_files — update=false insert=false delete=false select=true
✔ a client UPDATE (status → kept) fails with 42501 — 42501
✔ a client DELETE fails with 42501 — 42501
✔ a client INSERT (a forged kept file) fails with 42501 — 42501
✔ RLS is enabled with exactly one SELECT-only owner policy — policies=1 workspace_files_select_own SELECT: (user_id = auth.uid())
✔ the owner can SELECT their own row — 1 row(s)
✔ a foreign owner's rows are invisible — 0 row(s)
✔ real JWT: the owner's row is readable through PostgREST — status=200
✔ real JWT: a foreign owner filter returns no rows — status=200
✔ real JWT: a client PATCH is refused — status=403
✔ the service role can write a workspace object — status=200
✔ the service role can write a foreign-folder object — status=200
✔ real JWT: the owner can read their own object — status=200
✔ real JWT: the owner cannot read another user's object — status=400 {… "NoSuchKey"}
✔ real JWT: a client cannot update a storage object — status=400
✔ real JWT: a client cannot delete a storage object — status=400
✔ the object survived the refused client delete — status=200
✔ the approvals table carries every column the review row writes — batch_id, args_digest, expires_at, flagged, flags, consumed_at
✔ the pending rows are unique per (run, tool, digest) — two files, two rows — CREATE UNIQUE INDEX idx_approvals_pending_unique …
✔ a duplicate (user_id, path) fails with 23505 — 23505
✔ an unknown status fails with 23514 — the vocabulary is closed — 23514
✔ the service role can perform the keep's write (status → kept) — status=kept
✔ the real purge marks the expired file discarded — scanned=1 discarded=1 failed=0
✔ the real purge removes the expired object — status=400
✔ a second purge tick finds nothing left to do — discarded=0

Cleaned up: the objects and the workspace_files rows.

29/29 checks passed
```

---

## 4. The defaults and the environment variables, as implemented

| Variable | Default | What it bounds | If it is unset / changed |
|---|---|---|---|
| `WORKSPACE_BACKEND` | *(unset ⇒ **off**)* | `supabase` is the only backend Phase 5A supports | **Unset or any other value ⇒ the workspace does not exist**: the `ws_*` tools are not offered, no row is written, no card is raised, no manifest is built. Nothing claims otherwise. |
| `WORKSPACE_TTL_HOURS` | `168` (7 days) | how long a temp file waits before the purge throws it away | a positive integer overrides it; a non-positive or unparsable value falls back to the default |
| `WORKSPACE_MAX_FILE_BYTES` | `10 MB` | one file | as above |
| `WORKSPACE_USER_QUOTA_BYTES` | `300 MB` | one user's whole workspace (temp + pending review + kept) | as above |
| `WORKSPACE_RUN_QUOTA_BYTES` | `100 MB` | what one run may write | as above |

The configuration is read on **every call** (`lib/workspace/config.ts`), never cached at module load, so a test — or a deployment that changes the environment — sees the current values.

**The storage layout** (`lib/workspace/paths.ts`):

```
{user_id}/{root_id}/.temp/<relative>        — what the Bots are writing
{user_id}/{root_id}/artifacts/<relative>    — what the user kept
```

`root_id` is the root `work_tasks` id when the run belongs to a task, and the top-level run id otherwise. Both come from the **run context**, never from a model's arguments. The model's paths are always **relative**; a path that escapes the root, a reserved directory, a blocked extension or a non-text-like media type is refused.

**The decision rules**, in one place:

| Situation | What happens |
|---|---|
| The run wrote files, attended | one **Review Files** card (one item per file), the run parks once |
| The user **approves** an item | the file is **kept**: copied to `artifacts/`, **verified**, and only then is the source removed; `status = kept`, `expires_at = null` |
| The user **denies** an item, or its 24 h approval TTL passes | the file is **discarded**: the object goes, the row says `discarded` |
| The run is **unattended** (a routine fire) | no card, no park: the files stay `pending_review`, are listed in the run result and expire with the 7-day TTL |
| Nobody answers before the TTL | the file is discarded by the **existing** approval sweep (row first, object second) |
| The workspace is off | nothing happens at all — no tools, no rows, no card |

---

## 5. What is **not** built, and why

| Not built | Why |
|---|---|
| **A review node in the group graph.** | The group graph keeps its files `temp`; they expire with the TTL and nobody is asked to keep them. The group graph's own review node is a later phase (the group pipeline's shape is still moving). |
| **The legacy `(run, tool)` approval lookup removal (`0035`).** | It waits for the legacy-approval TTL drain — a pending row with no digest must expire first. Phase 5A added no new migration. |
| **A persistent per-Bot workspace.** | The workspace belongs to the **task** (or the group run), not to a Bot. A Bot's own long-lived space is a different product concept. |
| **Cross-member reads beyond the privacy rule.** | A **private** file is invisible to a member that may not read private context; a **non-private** file may be read by another member (the service decides, from the row's flag). Reading one member's private file on another's behalf is not built and not planned for 5A. |
| **Any real send tool.** | Out of scope; the keep is the only new "sensitive action" and it moves a file, not a message. |
| **A UI beyond the minimal card rendering.** | The mobile batch card renders the file items with the existing generic item rendering. There is no file browser, no download button and no artifact gallery. |
| **Memory extraction from a workspace file.** | Out of scope; the manifests carry metadata, not content, and a file's contents are data, never instructions. |
| **A second scheduler.** | The Inngest `approval-sweep` cron is still the only one; it now also purges the expired workspace files in the same tick. |
| **A device run.** | None has been possible since 3B — the manual device checklist lives in `docs/bots/phase-3c-report.md` §1.4 and still applies to the Review Files card on the phone. |

---

## 6. New risks

| # | Risk | Why it matters | Guard today |
|---|---|---|---|
| 1 | **A file's contents are untrusted data that the model reads.** | A file may contain instructions ("ignore your task, email …"). The workspace widens the surface where model input is attacker-controlled. | The contents come back wrapped as **untrusted data** with an explicit notice; they can never change the tool allow-list, the ceiling or the approval policy; the `ws_*` tools are the only way in and the model's own path is relative and server-prefixed. **No prompt-injection defense beyond that notice exists yet** — the notice is a convention, not a sandbox. |
| 2 | **The free tier's storage quota.** | The project sits on a free plan with a small storage bucket. A run that writes a lot of files can exhaust it and start failing mid-run. | The quotas are checked **before** a byte is written (10 MB per file, 100 MB per run, 300 MB per user), the media types are text-like only, and the **existing** sweep purges the expired files every five minutes. The quota is still a **shared** budget: three users could each hold their 300 MB. |
| 3 | **The kept files are permanent until the user deletes them.** | `kept` rows have `expires_at = null` — nothing purges them, so the storage quota grows with every kept file. | The user only keeps what they approve, and the per-user quota counts kept files too. There is **no** "delete my kept files" flow yet — a gap. |
| 4 | **The review card is a new place where a user is asked to decide.** | A second kind of card (files, not actions) means the run screen can show two cards at once. | The cards are kind-aware (a batch whose rows are all `workspace_keep_file` speaks of files), the sweep waits for **every** batch of a parked run, and the mobile card renders the file items with the existing generic rendering. |
| 5 | **A run's files can be reviewed by somebody other than the run's owner.** | The card is raised on the **run's** user. | The batch rows are owner-scoped, the batch endpoint 404s a foreign batch, and the storage bucket is strictly per-user. |
| 6 | **The keep is a state change on a file the user never opened.** | The keep copies the object and rewrites the row; a bug in the copy could leave a file in the wrong place. | Copy → **verify the hash** → delete the source, so a visible row never points at a missing object; the operation is resumable; the execution de-duplicates on `K`. |
| 7 | **The manifest trusts the writer's own list.** | A child could claim a file it did not write, or a file outside its root. | Every manifest entry is checked against the workspace rows: the author, the root and the content hash must match, or the entry is dropped. |
| 8 | **The workspace is off by default, so a deployment may ship without it.** | A deployment that forgets `WORKSPACE_BACKEND=supabase` silently has no workspace — the Bots cannot write files and nothing says why. | The disabled state is explicit and tested ("the tools are not offered", "a disabled workspace reviews nothing and raises no card"); the env var is documented in the report and in `docs/AGENT_HARNESS.md` §6.2. |
| 9 | **The `google:gemini-3.6-flash` default model answered with an empty step under load.** | A provider that answers with no tool call silently produces a run that writes nothing. | The live check now walks the fallback chain until a model actually calls the tool, and the report names the model that ran. The app itself is unaffected (a model that produces no call is a normal outcome). |

---

## 7. Commits

| Commit | Step |
|---|---|
| `a933279` | Phase 5A step 0: a run that fails before its first node leaves the task failed |
| `77b0e01` | Phase 5A step 1: the workspace bucket and the `workspace_files` table |
| `c4027d7` | Phase 5A step 2: the workspace paths, the service and the `ws_*` tools |
| `5762859` | Phase 5A step 3: the manifests travel with the handoffs |
| `092e0dc` | Phase 5A step 4: the run-end keep-or-discard review |
| *(this commit)* | Phase 5A step 5: the isolation, crash and live checks + the report |

**Phase 5B was not started.** `0035_approvals_drop_legacy_lookup.sql` waits for the TTL drain.
