# API Spec

Base URL: `EXPO_PUBLIC_API_BASE_URL`. All routes require `Authorization: Bearer <Supabase JWT>` (except webhooks/OAuth callback/Inngest) and verify the session with Supabase Auth. Supabase database trigger enforces a single app account; routes scope user data by the authenticated `user_id`. Errors: `{ "error": { "code": string, "message": string } }`.

## 1. Chat
| Method | Route | Description |
|---|---|---|
| POST | `/api/chat` | Body `{ threadId?, messages, agentId?, model?, attachments?, tz? }` (`model` = registry id like `groq:...`; falls back to the dashboard default). Streams an AI SDK UI message stream. Agent-scoped chats also expose the agent's enabled MCP tools. |
| GET | `/api/threads` | List threads (cursor paging), including the selected agent's `avatar` object and group summary when set |
| POST | `/api/threads` | Create an empty thread. Body `{ title?, model?, groupId? }`; `groupId` creates a durable group chat and is rejected if the group is not owned by the caller |
| GET | `/api/threads/:id` | Thread + messages; group messages include agent identities, handoff metadata, and run links |
| PATCH/DELETE | `/api/threads/:id` | Rename / delete |
| GET | `/api/models` | Only mobile-enabled catalog models, capabilities, `available` (key configured), today's usage per provider |
| PUT | `/api/settings/models` | `{ defaultModel, fallbackOrder[] }` |
| GET | `/api/admin/models` | Provider catalog, mobile availability, provider key status and recent provider/model usage |
| POST | `/api/admin/models/refresh` | Fetch catalogs from configured providers and persist model metadata |
| PATCH | `/api/admin/models` | `{ models:[{ id, enabled }] }` to control mobile availability |

**Agent-scoped chats:** an existing thread's persisted `agent_id` is authoritative. The request may omit `agentId` or repeat the same id; a different id is rejected with **409** `agent_mismatch`, and an unknown/foreign agent id is rejected with **404** `agent_not_found`. A thread with no agent yet may be bound to the requested owned agent on its first agent-scoped request.

**MCP in ordinary chat:** the server loads only enabled tools from the conversation agent's connected MCP attachments and per-agent permissions. Approval-required MCP tools emit a signed AI SDK `tool-approval-request`; the client returns only the approve/deny decision while preserving the request signature in the complete message history. The server verifies the HMAC before execution, so a modified client cannot approve a different tool call or alter its input. `TOOL_APPROVAL_SECRET` is server-only and required when an approval-gated tool is exposed; without it the route fails closed with **503** `approval_not_configured` (before any thread or message row is written). An approval continuation updates the same UUID-backed assistant message and does not duplicate the preceding user message.

**Ordinary-chat approval grants:** the signature proves *what* was approved, not *where* it may be used, so every issued approval also gets a server-side grant (`chat_approval_grants`, keyed by the signed tool call id). The grant records the user, thread, agent, MCP connection, tool name and a canonical digest of the input, and expires after 24 h. The tool's `execute` callback consumes the grant atomically (`pending → consumed`) before the MCP call runs, so one approval is exactly one execution: it cannot be replayed, moved to another thread/agent, reused after the MCP connection changed, or used after it expired. A denial closes the grant as well (`pending → denied`). The rules live in `apps/api/lib/chat/approval-grant.ts` and are shared by the Supabase store and the test store.

## 2. Files
| POST | `/api/upload` | Returns signed upload URL + `documents` row. |
|---|---|---|
| POST | `/api/documents/:id/process` | Triggers parse/chunk/embed via Inngest. |
| GET | `/api/documents` | List |

## 3. Notes
| Method | Route | Description |
|---|---|---|
| POST | `/api/webhooks/github` | Verified (HMAC) push webhook → `vault/changed` |
| POST | `/api/notes/sync` | Manual full/partial resync |
| GET | `/api/notes` / `/api/notes/:id` | List / read (with backlinks) |
| POST | `/api/notes` | Create/update note (commits to repo) |
| PUT | `/api/notes/:path` | Create/update a note **by vault path** (Phase 9). Body = raw markdown (`Content-Type: text/markdown`); commits via `putVaultFile` and upserts the notes index. User-initiated → **no approval** |
| DELETE | `/api/notes/:path` | Delete a note by vault path (Phase 9): removes the file from the vault and the index row. User-initiated → **no approval** |
| GET | `/api/search?q=&k=` | Hybrid search over notes + memories |

The agent's `write_note` tool keeps its approval requirement — only the HTTP routes above (a human pressing save) skip approval.

## 3b. Skills (Phase 8)
| Method | Route | Description |
|---|---|---|
| GET | `/api/skills` | List the user's skills with `assignedAgentIds` |
| POST | `/api/skills` | Create a skill: composes `skills/<slug>/SKILL.md`, commits to the vault, indexes it. User-initiated → no approval |
| PATCH | `/api/skills/:id` | Update (name/slug/description/tools/body); recomposes + recommits to the vault |
| DELETE | `/api/skills/:id` | Delete the vault file, then the index row |
| PUT | `/api/agents/:id/skills` | `{ skillIds }` — replace the agent's whole assignment set |

## 3c. Productivity (Phase 9)
All routes are `requireUser()`-guarded and Zod-validated. The API speaks **camelCase**; the database is snake_case (`apps/api/lib/productivity.ts` maps them).

| Method | Route | Description |
|---|---|---|
| GET | `/api/task-lists` | List task lists (`{ taskLists }`) |
| POST | `/api/task-lists` | Create a list (`{ name, sort? }`) → `{ taskList }` |
| PATCH/DELETE | `/api/task-lists/:id` | Rename / sort / soft-delete a list |
| GET | `/api/tasks` | List tasks. Filters: `listId`, `status` (`open\|done\|cancelled`), `from`, `to` → `{ tasks }` |
| POST | `/api/tasks` | Create a task (`{ listId, title, notes?, status?, priority?, dueAt?, dueAllDay?, remindAt?, rrule?, parentId?, createdBy? }`) → `{ task }` |
| GET/PATCH/DELETE | `/api/tasks/:id` | Read / patch / **soft**-delete (`deleted_at`) a task |
| GET | `/api/events` | List events. `?from=&to=` returns **expanded occurrences** for recurring items (RRULE is expanded on read; occurrences are never materialised) → `{ events }` |
| POST | `/api/events` | Create an event (`{ title, startsAt, endsAt, allDay?, tz?, location?, rrule?, exdates?, reminders?, createdBy? }`) → `{ event }` |
| GET/PATCH/DELETE | `/api/events/:id` | Read / patch / soft-delete an event |
| POST | `/api/push-tokens` | Register an Expo push token (`{ expoToken, platform }`) — upsert by token |
| DELETE | `/api/push-tokens?expoToken=` | Remove a registered token |

`createdBy` accepts `user` \| `agent` \| `suggested`. Agent tools always set `created_by='agent'` + `source_run_id`; `extractMemories` writes `created_by='suggested'` rows (shown in the app as suggestions to accept or dismiss).

## 3d. Routines (Phase 10)
All routes are `requireUser()`-guarded and Zod-validated. The API speaks **camelCase**; the database is snake_case (`apps/api/lib/routines/store.ts` maps them).

| Method | Route | Description |
|---|---|---|
| GET | `/api/routines` | List the user's routines with a preview (`{ routines }` — each has `scheduleLabel` + the next three `nextRuns`) |
| POST | `/api/routines` | Create a routine (`{ name, prompt, schedule, agentId?, threadId?, tz?, sourceText?, approvalMode? }`) → `{ routine }`. Created as a **draft** — nothing recurring starts until it is activated |
| GET | `/api/routines/:id` | One routine with its preview |
| PATCH | `/api/routines/:id` | Update `name` / `prompt` / `schedule` / `tz` / `approvalMode` / `status`. A changed schedule re-derives the RRULE and the next run |
| DELETE | `/api/routines/:id` | Delete the routine |
| POST | `/api/routines/:id/activate` | **The gate** — confirm the proposal: `status='active'` + `next_run_at` computed server-side → `{ routine }` |
| POST | `/api/routines/:id/run-now` | Run it immediately → **202** `{ runId }`. The routine's own schedule is left untouched |
| GET | `/api/routines/:id/runs` | The runs this routine produced (newest first) → `{ runs }` |

**Schedule shape:** `{ frequency: "once" \| "daily" \| "weekly" \| "monthly", days_of_week?: Weekday[], day_of_month?: 1-28, time: "HH:mm", run_at?: ISO }`. `time` is always the **user's local wall clock**; the server converts it to an RRULE and computes the concrete instants in `tz` (default `Asia/Kolkata`). The client never sends a computed date.

**Chat-first flow:** `POST /api/chat` accepts an optional `tz` (the device timezone). When the model calls `create_routine`, the response stream carries an extra `data-routine-proposal` UI part (`{ routineId, name, prompt, scheduleLabel, nextRuns, tz, status }`) next to the tool part — the app renders it as the confirmation card. The `create_routine` tool saves a draft; the routine only runs after `POST /api/routines/:id/activate`.

**Approval mode:** `approvalMode` is `queue` (default) or `deny`. A routine-fired run inherits it — `queue` parks a sensitive tool call in the normal approval gate (24 h expiry), `deny` auto-denies it (`approvalMode: "deny"`), so a routine can never block on a human decision. The policy survives a resume.

## 3e. Agent groups and handoff (Phase 11)
All routes are `requireUser()`-guarded and use the shared Zod contracts in `packages/shared/src/groups.ts`. The API is camelCase.

| Method | Route | Description |
|---|---|---|
| GET | `/api/groups` | List the caller's groups with members → `{ groups }` |
| POST | `/api/groups` | Create a group: `{ name, description?, leadAgentId, mode?, maxHops?, tokenBudget?, memberIds? }` → **201** `{ group }`. The lead is added exactly once |
| GET | `/api/groups/:id` | One owned group; includes the latest durable group `threadId` and the live `activeParentRunId` / `activeParentRunStatus` (so the app can restore the "running" pill after it was killed) → `{ group }` |
| PATCH | `/api/groups/:id` | Update metadata and optionally lead/membership. Body follows `GroupPatchSchema` → `{ group }` |
| DELETE | `/api/groups/:id` | Delete the group. Existing thread history is preserved with the group link cleared. **409** while the group still has a run in flight |
| PUT | `/api/groups/:id/members` | Replace membership: `{ leadAgentId, memberIds }` → `{ group }`. The lead is always included. The swap runs in one transaction (`replace_group_members`), so a reader never sees a half-replaced group |
| POST | `/api/agents/run` | Start a group run with `{ groupId, goal, threadId?, inline?, tz? }` → **202** `{ runId, status: "queued", groupId }`. A thread already linked to a group routes to that group; an explicit mismatched `groupId` is rejected |

`mode` is `handoff` or `roundtable`; `maxHops` is 1–20 and `tokenBudget` is 1,000–500,000.
A group holds at most **12 members, counting the lead** (`MAX_GROUP_MEMBERS`); the server rejects
a larger set. Unknown or foreign agents are rejected, and service-role queries always scope the
group and membership by the authenticated `userId`.

**Group runtime:** the parent follows `route → agent_turn → route → … → finalize`. Each turn is a
sequential child run of the existing single-agent graph. `handoff_to` ends the current turn,
`ask_agent` returns a consult answer, and `post_to_group` persists visible progress. The calling
agent is resolved from run context, while handoff/consult targets are validated against the
group's membership server-side.

**Entry routing:** a user message in a group thread starts with an `@agent` mention when one is
present; otherwise it starts with the group's lead. Hop, ping-pong, token-budget, and nested-ask
guards stop further routing and let the lead finalize. Member context is a compact handoff brief
plus a bounded rolling group summary, not the full transcript. Non-`private_ok` targets receive no
note/memory-derived context and no note/memory retrieval tools.

**Group run rejections** (`POST /api/agents/run`):
- **400** `bad_request` — the body mixes a group run with an explicit `agentId` or `model`; each
  member brings its own.
- **409** `conflict` — a member (or the lead) is asleep; a second parent run is already in flight
  for the group.
- The user's message is linked to its run (`messages.run_id`) and the run row is created first, so
  the timeline can always connect the two.

**Privacy boundary:** the boundary is the *caller's* policy, not the prose it wrote. A member whose
model may read notes/memories can copy that material into any `task` or `question` it authors, so a
private-capable caller may only hand work to a private-capable target — a handoff or consult to a
non-private target is refused instead of being sanitised after the fact. A caller that never sees
private material may hand off anywhere.

**Approval resume:** the parked child run's persisted `group_context` is never trusted. On resume the
server re-reads the live group, resolves the acting member from the run row's `agent_id`, and
recomputes the privacy policy from that member's current model. A member removed while the run was
parked can no longer act, and the target set is the current membership.

**Token accounting:** a run that parks on an approval keeps the tokens it already spent; the resume
adds to them instead of replacing them, so the run row (and the group's cumulative budget) never
under-reports. Consult tokens are charged to the member turn and therefore to the group budget.
The group's finalization chain is the lead's model, the default model, the global fallback order,
and the models the group's own members use — so a rate-limited lead provider does not strand the
run. A group whose summary may contain private material keeps the Google-only chain.

**Durable follow-ups:** the parent's rolling summary is persisted on `agent_runs.group_context`, so
the next group run in the same conversation continues from it instead of starting cold.

**The ordinary chat route refuses group conversations:** `POST /api/chat` returns **409**
`group_thread` for a thread that belongs to a group. Group messages are group runs, never a chat
stream.

## 3f. Bot views, work tasks, and workspace (Phase 5)
These are read-model / file routes for the Bot UI. All require `requireUser()` and scope service-role reads by `user_id` (foreign/unknown resources return **404**).

| Method | Route | Description |
|---|---|---|
| GET | `/api/agents/:id/overview` | One bounded Bot-screen payload: live task, stage/child counts, active specialists, recent safe activity, pending approval count, recent finished tasks, workspace file counts, routine count |
| GET | `/api/work-tasks?agent_id=&status=&root_only=&limit=&offset=` | List caller-owned work tasks (filters: one Bot, one status, root-only) |
| GET | `/api/work-tasks/:id` | Task detail: tree, attempts, latest answer/result summary, not-executed proposals, workspace files/manifest |
| GET | `/api/workspace/files?status=&limit=&offset=` | List caller-owned workspace files plus quota/usage. When workspace is disabled (`WORKSPACE_BACKEND!=supabase`) returns `enabled:false` with no files |
| GET | `/api/workspace/files/:id/content` | Read a text-like workspace file as **untrusted** data. Own files only (**404** otherwise), text-like only (**415**), size-bounded (**413**), disabled workspace **409** `workspace_disabled` |
| DELETE | `/api/workspace/files/:id` | Discard/delete a caller-owned workspace file (frees quota). Idempotent; no approval; disabled workspace **409** |

**Workspace notes:** workspace is feature-flagged off by default. `ws_write/ws_read/ws_list` are agent tools (not HTTP routes) that write temp text files inside the run root. At run end temp files move to `pending_review` and a `workspace_keep_file` batch approval is raised; keep copies temp→artifacts and verifies hash/size, discard deletes.

## 4. Agents, runs, approvals
| Method | Route | Description |
|---|---|---|
| GET/POST | `/api/agents` | List / create (`AgentCreateSchema`: name, role, instructions, model, fallbackModels, avatar, isSupervisor). Full agent responses: `avatar` object (image avatars carry a response-only signed `url`; `value` stays the raw Storage path), `toolCount`, `isSupervisor`, `isSleeping` |
| PATCH/DELETE | `/api/agents/:id` | Update (`AgentPatchSchema`; `null` clears nullable fields) / delete |
| POST | `/api/agents/:id/avatar` | Returns a signed Storage upload URL for an image avatar |
| POST | `/api/agents/:id/sleep` | Sleep: sets `agents.sleeping` and pauses the agent's active runs (plus a supervisor's unfinished inline children); new tasks are rejected until wake |
| POST | `/api/agents/:id/wake` | Wake: clears `agents.sleeping` and emits `run/resumed` for the agent's paused runs plus the paused supervisors waiting on them |
| POST | `/api/agents/run` | Ordinary run: `{ goal, threadId?, model?, agentId?, inline?, tz? }` → `{ runId, status, threadId, agentId }`; group run: `{ groupId, goal, threadId?, inline?, tz? }` → `{ runId, status, groupId, threadId }` (queues Inngest unless `inline: true`; `agentId` scopes an ordinary run to an agent, `model` is preferred for task nodes; **409 when the target agent is asleep**). The optional `idempotency-key` header (UUID) makes the start retry-safe: a retry returns the existing run with `idempotent: true` and never starts a second task |
| GET | `/api/runs` | List recent top-level runs — supervisor children and group member turns are excluded and live under their parent |
| GET | `/api/runs/:id` | Status + result + the full `run_events` timeline (returned whole on each poll — there is no separate events/SSE route); includes the run agent's `avatar` object, `pendingApprovals`, and `children` for Supervisor or group parent runs (each child embedded with its agent summary) |
| POST | `/api/runs/:id/pause` | Pause an unfinished run (cascades to unfinished supervisor children); idempotent, **409** when already finished |
| POST | `/api/runs/:id/resume` | Resume a paused run → **202** `{ ok }` (queued as `run/resumed`); **409** when not paused or the agent is asleep; a run paused while parked on an undecided approval restores `awaiting_approval` instead of invoking |
| POST | `/api/runs/:id/cancel` | Cancel an unfinished run (cascades to unfinished supervisor children); idempotent, **409** when already finished |
| GET | `/api/approvals?status=pending` | List approvals by status (`pending` default; also `approved`, `denied`, `expired`) |
| GET | `/api/approvals/inbox?agent_id=&limit=` | Grouped pending-approval inbox (batch entries + lone approvals), sorted by soonest expiry; optional `agent_id` filter |
| GET | `/api/approvals/batch/:batchId` | Read one owned batch as the card view: decidable `items` plus verification-`flagged` items (never decidable/executable) |
| POST | `/api/approvals/:id` | `{ decision: "approve"\|"deny" }` → records decision and emits `approval/decided` (resumes the parked run). **409** for batch items — decide them via the batch route |
| POST | `/api/approvals/batch/:batchId` | Decide a batch atomically: `{ decisions?: [{id,decision}], all?: "approve"\|"deny", confirm?: {count, distinctTargets} }`. `approve-all` requires server-recomputed `confirm`; verify-flagged items are never decidable; expired items are stored as denied; resumes only when this request closes the batch |

**Ordinary Task Mode:** `POST /api/agents/run` creates or reuses an ordinary thread before the run starts. A client-generated thread UUID is preserved; an existing thread's persisted agent remains authoritative (a mismatched request is **409** `agent_mismatch`), while an unscoped thread is bound to the requested/default agent. The user's Task Mode turn is stored with `messages.run_id = runId`, and a successful root run stores its final assistant answer with the same `run_id`; group, child, Supervisor-child, and routine runs keep their own persistence paths. The response includes the resolved `threadId` so the client can continue the same conversation.

**Task Mode context:** a task started on an existing thread continues that conversation. Before the run is created, the server snapshots the earlier turns of the thread (last 12 turns, 1 500 characters each) into `agent_runs.thread_context`; the graph reads that snapshot and renders it into the plan and act prompts as context (the goal stays the only thing the task acts on). The snapshot is taken *before* the current user turn is written, so a task never answers itself.

**Task Mode idempotency:** the client sends a UUID in the `idempotency-key` header. The server stores it on `agent_runs.idempotency_key` (unique per user) and answers a repeated request with the run that already owns the key (`{ ..., idempotent: true }`), so a retried request never starts a second task and never repeats its side effects. A request without the header keeps the previous behaviour (every call starts a new run).

**Task Mode transcript durability:** the run's answer is written to the run row first (a strict write — a failed write fails the run step), and the visible transcript row is written by a separate, idempotent Inngest step (`persist-run-transcript`, message id = run id). A database failure therefore retries the write instead of re-running the agent, and it is never silently swallowed.

**Pause & sleep:** `paused` is a first-class run status. Pause flips only the status row — every node in both graphs sits behind a status boundary (`assertRunActive`, `apps/api/lib/agent/pause.ts`), so the graph stops at the next node boundary with the LangGraph checkpoint left before that node. The stop is control flow, not failure: `runAgent`/`runSupervisor` return `{status:"paused"}` (or `cancelled`) without failing the run, so the Inngest function succeeds and `onFailure` never fires. Resume emits `run/resumed`, which continues via `invoke(null)` — the boundary node re-runs and everything before it replays from the Postgres checkpointer (an empty thread falls back to a fresh input invoke). Resuming a run parked on an *undecided* approval restores `awaiting_approval` instead of invoking: `invoke(null)` would resume the interrupt with an undefined value and the tool gate would read the still-pending row as denied. Pause, cancel and sleep all cascade to unfinished supervisor children; a paused child parks its supervisor's `fan_out`, which resumes it from its own checkpoint on the parent's resume.

**Run dispatch/resume semantics:** `executeRun` routes by kind (`group`/`group-member`/`supervisor`/`agent`). Group-member child runs always use the single-agent graph. Delegated children run in approval `deny` mode (sensitive calls become proposals, not parks). On `approval/decided` Inngest resumes supervisor graphs for supervisor runs and the single-agent graph otherwise. On `run/resumed` it reconciles the linked work task, restores `awaiting_approval` when an undecided approval is still pending, and otherwise resumes from the checkpoint.

**Work task/run linkage:** runs may carry `work_task_id`, `routine_id`, `idempotency_key`, and `thread_context`. Routine ticks create the work task first (idempotent by routine occurrence client request id), then the linked run. `start_background_run` creates/reuses a task+run and dispatches Inngest; delegated children may not start background work.

**Supervisor runs:** runs whose agent has `is_supervisor = true` execute the dedicated supervisor graph `delegate → fan_out → verify → merge` (`apps/api/lib/agent/supervisor.ts`) instead of the single-agent graph. `delegate` emits ≥2 structured briefs on distinct specialist agents (capped at 4); `fan_out` creates full single-agent child runs (`agent_runs.parent_run_id`, idempotent on Inngest retry) and runs them in parallel with `approvalMode: "deny"` — children auto-deny sensitive tools instead of parking on approvals (v1 decision, not yet approval-gated); `verify` cross-checks their outputs with a model from a *different* provider than the workers (`pickCrossProviderModel`, keyed providers only); `merge` synthesizes the final answer with the run's model chain, applying the verifier's corrections. Fewer than 2 specialists falls back to the single-agent graph plus a `message` event. Dispatch is `executeRun` (`apps/api/lib/agent/execute.ts`), used by both POST `/api/agents/run` and the Inngest handler.

## 5. MCP store
| Method | Route | Description |
|---|---|---|
| GET | `/api/mcp/servers` | Registry with `connected` flag; camelCase rows incl. `instructions`. `?all=1` (admin) also returns disabled listings |
| GET | `/api/mcp/servers/:id` | Single listing (admin) |
| POST | `/api/mcp/servers` | Admin create listing (`MCPServerCreateSchema`); 409 on duplicate slug |
| PUT | `/api/mcp/servers/:id` | Admin update (`MCPServerPatchSchema`); supports `slug`, `instructions`, `disabled`; 409 on duplicate slug |
| DELETE | `/api/mcp/servers/:id` | Admin delete (cascades to tools/connections) |
| POST | `/api/mcp/connections` | `{ serverId | toolkit, apiKey? }` or returns `{ authorizationUrl, connectionId }` when sign-in is required; Composio toolkit connects also return `serverId`. `toolkit` materializes its `composio-<toolkit>` listing on first connect, then connects it |
| GET | `/api/mcp/composio/catalog` | Composio-as-source tab: browsable toolkit catalog (`?q=&category=`) with this user's connection state merged in; `{ configured:false }` (200) when `COMPOSIO_API_KEY` is unset |
| GET | `/api/mcp/oauth/callback` | Completes direct MCP OAuth, stores encrypted creds, discovers tools, then redirects to `pacbot://mcp/:serverId?status=connected` (or `status=error`) |
| GET | `/api/mcp/composio/callback` | Verifies Composio hosted sign-in and redirects to `pacbot://mcp/:serverId?status=connected`, `pending`, or `error`; the app polls `/verify` while pending |
| POST | `/api/mcp/connections/:id/verify` | Returns authoritative connection status; `{ issueLink:false }` is used for side-effect-free verification polling |
| DELETE | `/api/mcp/connections/:id` | Disconnect |
| GET | `/api/mcp/connections/:id/tools` | Live tool list |
| PUT | `/api/agents/:id/mcp` | `{ connectionId, tools:[{name, requiresApproval}] }` |

Listing CRUD is validated by the shared zod schemas in `packages/shared/src/mcp.ts` (`MCPServerCreateSchema`, `MCPServerPatchSchema`, `normalizeListingSlug`). `instructions` is plain setup guidance shown on the mobile integration detail screen and must never contain secrets.

## 6. Canvas & monitors
| Method | Route | Description |
|---|---|---|
| GET | `/api/canvases` / `/api/canvases/:id` | List / get |
| PUT | `/api/canvases/:id` | Replace spec (validated) |
| POST | `/api/canvases/:id/refresh` | Re-run data sources, no LLM; returns updated spec |
| DELETE | `/api/canvases/:id` | Delete |
| GET/POST/DELETE | `/api/monitors[/:id]` | Manage website monitors |

## 7. Inngest
`/api/inngest` serves functions.
| Event | Function |
|---|---|
| `agent/run.requested` | Execute graph in durable steps; write `run_events` |
| `approval/decided` | Resume waiting run |
| `run/resumed` | Continue a paused run from its graph checkpoint (`invoke(null)`); idempotent when no longer paused |
| `chat/completed` | Extract & upsert memories (facts/preferences/decisions; tasks become suggested rows) |
| `vault/changed` | Parse, chunk, embed changed notes + index `skills/**/SKILL.md` |
| `document/uploaded` | Parse, chunk, embed document |
| `canvas/refresh.requested` + cron | Refresh data-bound canvases |
| cron `reminder/tick` (every minute) | Send due task/event reminders via Expo push; idempotent via `reminder_log` |
| `agent/run.requested`, `approval/decided`, `run/resumed` | Send one top-level agent task outcome push after success/failure; routine runs use their routine-specific message and nested runs do not send separate pushes |
| cron `routine/tick` (every minute) | Fire due routines: create the run (idempotent via the unique `(routine_id, scheduled_for)`), insert the trigger message, advance `next_run_at`, emit `agent/run.requested`; the run's outcome is posted back into the thread |
| cron `monitor/tick` | Fetch pages, hash, diff, notify |
| cron `keepalive` (optional) | Touch DB to avoid pause |

## 8. Agent tools (built-in)
| Tool | Approval | Notes |
|---|---|---|
| `web_search(query)` | no | Cites sources |
| `fetch_page(url)` | no | Extracts readable text; content treated as untrusted |
| `search_notes(query,k)` | no | Hybrid |
| `read_note(path)` | no | |
| `write_note(path,content)` | **yes** | Commits to vault |
| `recall_memory(query)` / `save_memory(...)` | no | |
| `render_canvas(spec)` / `update_canvas(id,patch)` | no | Validated by zod `Canvas` |
| `load_skill(slug)` | no | Returns an **assigned** skill's body and narrows the tool set to the skill's declared `tools` (intersection only) |
| `create_task(...)` / `list_tasks(...)` | no | Tool-created rows carry `created_by='agent'` + `source_run_id`; results capped at ~50 items |
| `complete_task(id)` | no | |
| `update_task(id, ...)` | **conditional** | Needs approval only when the target is `created_by='user'` |
| `delete_task(id)` | **yes** | Soft delete; always gated |
| `create_event(...)` / `list_events(from,to)` | no | Recurrence is expanded on read |
| `update_event(id, ...)` | **conditional** | Needs approval only when the target is `created_by='user'` |
| `delete_event(id)` | **yes** | Soft delete; always gated |
| `find_free_slots(from,to,durationMinutes)` | no | Suggests free slots between existing events |
| `create_routine(name,prompt,schedule)` | no | Saves a **draft** routine and emits a `data-routine-proposal` part; the schedule is structured (frequency / weekdays / local `HH:mm`), never a cron string or a date |
| `list_routines()` | no | The user's routines with their schedule and next run |
| `update_routine(id,...)` | no | A changed schedule re-derives the RRULE and the next run |
| `pause_routine(id)` / `resume_routine(id)` | no | Pause / (re)activate a routine |
| `delete_routine(id)` | **yes** | Always gated |
| `handoff_to(agent, task, context?)` | no | Group-only: ends the current member turn and routes the task to an owned group member |
| `ask_agent(agent, question)` | no | Group-only: quick consult; returns the answer to the caller without transferring control |
| `post_to_group(message)` | no | Group-only: persists a visible progress update in the group chat |
| `create_monitor(url,...)` | yes | |
| `start_background_run(objective, task?, idempotency_key?)` | no | Creates/reuses a durable work task + agent run and dispatches Inngest; delegated children may not start background work |
| `get_task_status(run_id?)` / `list_background_tasks(...)` | no | Read caller-owned background run/task status (scoped to the same agent/thread when running inside a task thread) |
| `ws_write(path,content,mime?,description?,deliverable?)` | no | Workspace temp-file write (text-like only, size/quota limited, server-resolved path). Only offered when `WORKSPACE_BACKEND=supabase` |
| `ws_read(path)` / `ws_list()` | no | Read/list run workspace files; reads return untrusted-data notice. Only offered when workspace enabled |
| `workspace_keep_file` | **server-only** (approval) | Never offered to models. Review Files batch-approval action that keeps an approved temp file into artifacts |
| MCP tools | per-tool flag | Default **yes** |

**Conditional approvals:** the gate resolves the target row's `created_by` server-side (scoped to the run's user). `created_by='user'` → the call parks for approval; `agent`/`suggested` → it runs immediately; an unverifiable target (no id, row gone, wrong owner) → **requires** approval.

Supervisor delegation is not a tool: `is_supervisor` agents execute the dedicated `delegate → fan_out → verify → merge` graph described in §4 (the former `delegate(agent,task)` row was removed 2026-11-18).

Group collaboration is attached dynamically to a member's existing single-agent graph. The tool
caller is taken from the child run's agent identity, never from model arguments. Membership and
privacy checks happen before a handoff/consult executes; a breach stops routing rather than
silently calling a foreign agent. The group tools stay attached for every round of the member
turn — they are never narrowed away by the late-round heuristic or by a skill's `tools` list. A
consult may ask one further member for help (nested consults run one level deeper, up to
`maxDepth = 2`), and its tokens are charged to the group budget.

## 9. Streaming
AI SDK UI message stream. Custom data parts: `data-run-event` (node/tool progress), `data-approval` (pending approval card), `data-canvas` (canvas id), `data-routine-proposal` (the Phase 10 routine confirmation card — `{ routineId, name, prompt, scheduleLabel, nextRuns, tz, status }`).

## 10. Persistent dashboards (Phase 13)
All dashboard endpoints require `requireUser()` and use the shared schemas in `packages/shared/src/dashboard.ts`. Responses and requests use camelCase. Widget config is validated through the Canvas component schema; at most 24 widgets are allowed per dashboard and dashboard specs are capped at 500 KB.

| Method | Route | Description |
|---|---|---|
| GET | `/api/dashboards?limit=&offset=` | Paginated caller-owned dashboard summaries |
| POST | `/api/dashboards` | Create `{ title, description?, layout?, widgets?, createdByAgentId? }` → **201** `{ dashboard }`; capped at 20 creates per user per hour (**429** when exceeded) |
| GET | `/api/dashboards/:id` | Owned dashboard with widgets and current version |
| PUT | `/api/dashboards/:id` | Update `{ title?, description?, layout?, widgets?, createdByAgentId? }`; a widget array replaces the current set; saves a version snapshot |
| DELETE | `/api/dashboards/:id` | Delete an owned dashboard and its widgets/versions |
| GET | `/api/dashboards/:id/versions` | List version metadata, newest first |
| POST | `/api/dashboards/:id/restore` | Restore `{ version }` as a new current version; history remains immutable |
| POST | `/api/dashboards/:id/refresh` | Phase 13.2: enqueue refresh → **202** `{ refreshRunId, status: "queued" }`; caller-owned dashboards only; limit 10 requests per dashboard per hour (**429** when exceeded) |
| GET | `/api/dashboards/:id/refresh-runs?limit=` | Phase 13.2: recent refresh status and per-widget outcomes (limit 1–50) |
| GET | `/api/dashboards/:id/refresh-runs/:refreshRunId` | Phase 13.2: status/details for one owned refresh request |

Every service-role query filters by authenticated `user_id`; dashboard, widget and version RLS provide database-level ownership as defense in depth. Unknown or foreign dashboard IDs return **404**. Version listing returns at most the latest 50 snapshots; older snapshots are pruned on new revisions.

### Phase 13.2 agent tools
Agent tools are global and have no tier gate. The executor reads `userId` and `runId` from its trusted run context and loads the current `agentId` from that run; none of these identities can be supplied in tool arguments.

| Tool | Input | Behavior |
|---|---|---|
| `create_dashboard` | `{ title, description?, widgets, layout? }` | Creates an owned workspace and returns `{ dashboardId, title, version }`; agent attribution comes from run context |
| `get_dashboard` | `{ dashboardId }` | Returns the owned dashboard and widgets |
| `update_dashboard` | `{ dashboardId, updates: { title?, description?, layout? } }` | Updates metadata/layout and creates a version; widget changes use the widget-specific tools |
| `add_dashboard_widget` | `{ dashboardId, widget }` | Adds one validated widget, subject to the 24-widget cap |
| `update_dashboard_widget` | `{ dashboardId, widgetId, updates: { title?, config?, dataSource?, position?, size? } }` | Updates one owned widget; `type` is immutable for an existing widget |
| `remove_dashboard_widget` | `{ dashboardId, widgetId }` | Removes an owned widget; always uses the normal approval gate |
| `refresh_dashboard` | `{ dashboardId }` | Enqueues a refresh and returns `{ refreshRunId, status: "queued" }`; it does not claim completion before Inngest finishes |

Every tool validates input with shared Zod contracts, verifies ownership before reading or writing, and returns structured success/failure data. A foreign or unknown dashboard/widget ID returns a not-found result. Refresh is independently rate-limited and invokes no model.

**Agent visual-output instructions:** use a canvas for one-off research results, charts, structured reports and requested visualizations; use a dashboard for an explicitly requested persistent workspace or ongoing monitoring. Prefer updating an existing dashboard when it fits. Never fabricate values; identify sample data as sample data. Do not create a visual output when plain text is sufficient. Explain the output and return its dashboard ID and app destination. Advanced agents may proactively visualize when useful; basic agents must still create outputs when asked.

### Phase 13.2 refresh contract
The `dashboard/refresh.requested` Inngest event carries `{ refreshRunId, dashboardId, userId, requestedByAgentId? }`. The worker records `queued → running → succeeded | partial_failed | failed | no_op`, limits source work, deduplicates identical `(kind, query)` pairs within one refresh, and continues after an individual widget fails. The request row records bounded per-widget outcomes and timestamps.

The shared dashboard data binding adds a mapping object to the existing Canvas-compatible source `{ id, kind, query }`. Allowed mapping operations are type-specific and contain no executable expressions:

- `stat`: `count` or `sum` with a validated numeric field.
- `chart`: `group_sum` with validated category/value fields, at most 60 points.
- `table`: `rows` with up to 12 selected `{ key, label }` columns.
- `list`: `items` with validated title/subtitle fields.
- `markdown`: `summary` from the normalized source result.
- `image`: no data refresh; keep the configured HTTPS image unchanged.

Source rows are normalized from existing `web_search`, `search_notes`, `recall_memory`, `list_tasks`, and `list_events` integrations. Missing or non-numeric values are omitted; the worker never invents them. The mapper validates its resulting Canvas-compatible config before saving.

On refresh, the worker applies new data only to widgets whose IDs and source bindings still match the current dashboard. It preserves the latest dashboard title, layout, widget configuration and user edits. Successful widget updates form one new immutable dashboard version; failures keep their previous widget data and are returned in the refresh status. If every configured widget fails, the dashboard version does not change. With no configured data sources, the result is `no_op` and the version does not change.
