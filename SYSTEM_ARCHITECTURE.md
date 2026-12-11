# Autonomous AI Agent Platform — System Architecture & Implementation Guide

> **Version:** 2.4
> **Status:** Development blueprint (Phases 0–11 implemented; Phase 11 live model acceptance pending provider quota; backend slices added for work tasks, approval batching/inbox, task workspace, and bot read models)
> **Audience:** Developers maintaining or extending the platform

---

## 1. System Overview

This is a **personal, single-user autonomous AI agent platform** with a Next.js API backend and Expo mobile client. The platform enables users to create agents that can:

- Browse the web and fetch pages
- Search and write to a personal Obsidian-style vault (GitHub-backed)
- Execute multi-step research tasks autonomously in the background
- Delegate work to specialist sub-agents (supervisor pattern)
- Coordinate dynamic groups of agents with sequential handoffs, visible group chat, and bounded routing
- Use external MCP servers as dynamically discovered capabilities
- Render native dashboards ("canvases") from structured specs
- Remember facts, preferences, and decisions across conversations
- Track durable work as work tasks linked to runs (including routine/background/delegated work)
- Stage/review workspace files produced during runs before keeping them as artifacts

### High-Level Architecture

```
┌─────────────┐     HTTPS (JWT)      ┌──────────────────┐
│   Expo App  │ ───────────────────► │  Next.js on      │
│  (Mobile)   │ ◄─────────────────── │  Vercel (API)    │
└─────────────┘   stream / poll      └────────┬─────────┘
                                              │
                    ┌─────────────────────────┼─────────────────────────┐
                    ▼                         ▼                         ▼
             ┌─────────────┐           ┌─────────────┐           ┌─────────────┐
             │   Supabase  │           │   Inngest   │           │  Providers  │
             │  Postgres   │           │  (Durable    │           │  (Google,   │
             │  + pgvector │           │   Execution)│           │   Groq,     │
             │  + Realtime │           │             │           │   OpenRouter,│
             │  + Storage  │           │             │           │   Mistral,  │
             │  + Auth     │           │             │           │   DeepSeek, │
             └──────┬──────┘           └──────┬──────┘           │   Cohere,   │
                    │                         │                  │   HuggingFace)│
                    ▼                         ▼                  └──────┬──────┘
             ┌─────────────┐           ┌─────────────┐                 │
             │    GitHub   │           │  MCP Servers│ ◄───────────────┘
             │  (Vault)    │           │  (Tools)    │
             └─────────────┘           └─────────────┘
```

### Key Design Principles

| Principle | Implementation |
|-----------|----------------|
| **Server owns intelligence, client owns pixels** | All model calls, tool execution, and agent logic run on the server; Expo only renders |
| **Durable by default** | Anything >~1 min runs in Inngest; never inside a chat request |
| **Approve before harm** | Sensitive tools (`write_note`, delete tools, MCP tools flagged `requires_approval`, workspace keep, dashboard widget removal) park the run until user decides; approvals are bound to exact args and batchable |
| **Specs, not code** | Agents emit validated JSON (Canvas, tool args); never executable code |
| **Rebuildable** | Supabase is an index; GitHub vault is source of truth for notes |
| **Provider-agnostic** | 7 providers behind unified `getModel()` / `withFallback()` layer |
| **Privacy-aware** | `private_ok` flag gates note/memory context to Google models only |

---

## 2. Monorepo Structure

```
autonomous-ai/
│
├── apps/
│   ├── api/                    # Next.js 16 App Router (API routes, Inngest endpoint)
│   │   ├── app/api/            # Route handlers (/chat, /agents, /runs, /mcp, /canvases, ...)
│   │   ├── lib/
│   │   │   ├── agent/          # LangGraph graphs, state, checkpointer, runs, supervisor, group, dispatch, background runs
│   │   │   ├── groups/         # Group store/runtime context, privacy policy, collaboration tools
│   │   │   ├── models/         # Provider registry, resolver, fallback, capability gate, usage
│   │   │   ├── mcp/            # Registry, connections, tools-loader, providers, security
│   │   │   ├── chat/           # Streaming, persist, system-prompt, attachments
│   │   │   ├── knowledge/      # Notes search, memory extraction, vault sync
│   │   │   ├── canvases/       # Canvas CRUD, validation, renderer components
│   │   │   ├── approvals/      # Approval lifecycle (+ digest/consume helpers)
│   │   │   ├── work-tasks/     # Durable work-task store/status writer/run-sync
│   │   │   ├── workspace/      # Task workspace storage, quotas, ws_* tools, review/keep
│   │   │   ├── bot-views/      # Owner-scoped read models (overview, work tasks, inbox)
│   │   │   ├── supabase/       # Server/admin clients
│   │   │   ├── inngest/        # Functions, events, client
│   │   │   ├── tools/          # Web search, fetch_page
│   │   │   └── vault/          # GitHub sync
│   │   └── package.json
│   │
│   └── mobile/                 # Expo SDK 58 + Expo Router
│       ├── src/app/            # File-based routing (tabs + groups, run, canvas, notes, settings)
│       ├── src/components/     # Reusable UI (chat/group bubbles, composer, avatars, canvas renderer, ...)
│       └── package.json
│
├── packages/
│   └── shared/                 # Zod schemas + shared types (imported as @agent/shared)
│       ├── src/
│       │   ├── agent.ts        # Agent, run, message types
│       │   ├── mcp.ts          # MCP server, connection, tool types
│       │   ├── models.ts       # Model registry entry, capabilities
│       │   ├── canvas.ts       # Canvas spec schema (Stat, Chart, Table, ...)
│       │   ├── groups.ts       # Agent group, membership, handoff schemas
│       │   └── approval.ts     # Approval status types
│       └── package.json
│
├── db/
│   ├── apply.sql               # Historical schema bundle (includes migration 0018)
│   └── migrations/             # Numbered migrations (0001–0018+)
│
├── docs/
│   └── spec/                   # Source-of-truth specifications
│       ├── MASTER_SPEC.md
│       ├── FEATURES.md
│       ├── TECH_STACK.md
│       ├── ARCHITECTURE.md
│       ├── DATABASE_SCHEMA.md
│       ├── API_SPEC.md
│       ├── UI_UX_SPEC.md
│       └── IMPLEMENTATION_PLAN.md
│
├── package.json                # Root workspace (npm workspaces)
├── pnpm-workspace.yaml
└── AGENTS.md                   # Next.js agent feedback block
```

**Install:** `npm install` from repo root.

---

## 3. Data Layer (Supabase Postgres)

### Schema Highlights

All tables use UUID PKs, `timestamptz`, FKs, and **Row Level Security** (`user_id = auth.uid()`). Service role bypasses RLS — server code must always filter by `user_id`.

```sql
-- Core tables (see db/migrations for full DDL)

-- Conversations
threads (id, user_id, agent_id, group_id, title, created_at, updated_at)
messages (id, thread_id, user_id, role, agent_id, model, parts jsonb,
          from_agent_id, to_agent_id, handoff jsonb, run_id, created_at)  -- run_id links task/group transcript rows

-- Memory (long-term, cross-thread)
memories (id, user_id, kind[fact|preference|decision|task], content, source_thread_id, embedding vector(768), created_at)
-- HNSW index on embedding for vector search

-- Second Brain (GitHub vault index)
notes (id, user_id, path, title, frontmatter, content_hash, git_sha, updated_at, unique(user_id, path))
note_chunks (id, note_id, idx, heading, content, embedding vector(768), tsv tsvector)
note_links (from_note, to_path)

-- Agents & MCP
agents (id, user_id, name, avatar jsonb, role, system_prompt, model, fallback_models text[], config, is_supervisor)
mcp_servers (id, slug, name, description, instructions, provider, category, endpoint, auth_type, config, capabilities, icon_url, is_verified, is_free_tier, enabled)
user_mcp_connections (id, user_id, server_id, credentials_ciphertext, credentials_iv, credentials_tag, key_version, status, metadata)
agent_mcp_servers (id, agent_id, user_mcp_connection_id, enabled)
agent_mcp_tool_permissions (id, agent_id, mcp_tool_id, enabled, approval_required, risk_level)

-- Skills (progressive-disclosure instruction bundles; vault is source of truth)
skills (id, user_id, slug, name, description, body, tools text[], vault_path, git_sha, enabled, updated_at, unique(user_id, slug))
agent_skills (agent_id, skill_id, enabled)  -- PK (agent_id, skill_id); RLS joins through agents

-- Runs & Events
agent_runs (id, user_id, agent_id, thread_id, parent_run_id, group_id, routine_id, work_task_id,
            idempotency_key, thread_context jsonb, group_context jsonb, group_depth,
            goal, status[queued|running|awaiting_approval|paused|succeeded|failed|cancelled],
            result, error, model, tokens_used, created_at, finished_at)
run_events (id bigserial, run_id, type[node_start|node_end|tool_call|tool_result|message|error], payload jsonb, created_at)
approvals (id, run_id, user_id, tool_name, args, args_digest, reason, batch_id, flagged, flags jsonb,
           status[pending|approved|denied|expired], consumed_at, created_at, decided_at, expires_at)
chat_approval_grants (id, tool_call_id unique, user_id, thread_id, agent_id, connection_id, tool_name,
                      input_digest, status[pending|denied|expired|consumed], expires_at, decided_at, consumed_at)
agent_tool_permissions (id, agent_id, tool_name, approval_requires) -- persistent native-tool "once is enough" grants

-- Canvas
canvases (id, user_id, title, spec jsonb, data_sources jsonb, version, created_by_run, created_at, updated_at)

-- Productivity (Phase 9) — tasks, calendar, reminders
task_lists (id, user_id, name, sort, created_at, updated_at)
tasks (id, user_id, list_id, parent_id, title, notes, status[open|done|cancelled], priority,
       due_at, due_all_day, remind_at, rrule, reminded_at, completed_at,
       created_by[user|agent|suggested], source_run_id, deleted_at, created_at, updated_at)
calendar_events (id, user_id, title, description, starts_at, ends_at, all_day, tz, location,
                 rrule, exdates jsonb, reminders jsonb, created_by[user|agent|suggested],
                 source_run_id, ical_uid, deleted_at, created_at, updated_at)
push_tokens (id, user_id, expo_token unique, platform[ios|android], last_seen, created_at)
reminder_log (id, user_id, item_type[task|event], item_id, remind_at, sent_at,
              unique(item_type, item_id, remind_at))   -- idempotent reminder delivery

-- Routines (Phase 10) — chat-first scheduling
routines (id, user_id, agent_id, thread_id, name, prompt, schedule jsonb, rrule, tz,
          source_text, status[draft|active|paused|completed], approval_mode[queue|deny],
          next_run_at, last_run_at, consecutive_failures, created_at, updated_at)
-- agent_runs gains: routine_id, scheduled_for (unique(routine_id, scheduled_for)), tz
-- agents gains: primary_thread_id   -- agents are chats: one persistent thread per agent

-- Work tasks (durable goal behind runs)
work_tasks (id, user_id, agent_id, root_task_id, parent_task_id, stage, depends_on[],
            idempotency_key, conversation_id, routine_id, objective, brief jsonb, plan jsonb,
            status[pending|running|awaiting_approval|awaiting_review|completed|failed|cancelled|skipped],
            result jsonb, completion_criteria jsonb, revision_count, started_at, finished_at, timestamps)
-- agent_runs.work_task_id links execution attempts to a work task; run-sync reconciles lifecycle

-- Workspace (Phase 5A, feature-flagged WORKSPACE_BACKEND=supabase)
workspace_files (id, user_id, path unique(user_id,path), created_by_agent, work_task_id, group_run_id, run_id,
                 mime, size, content_hash, status[temp|pending_review|kept|discarded],
                 description, source, deliverable, review_batch_id, expires_at, timestamps)
-- Private Storage bucket `workspace`; RLS select-own; server-only writes. temp files reviewed via Review Files batch.

-- Agent groups & handoff (Phase 11) — dynamic, separate from Supervisor
agent_groups (id, user_id, name, description, lead_agent_id, mode[handoff|roundtable],
              max_hops, token_budget, created_at, updated_at)
group_members (group_id, agent_id, role[lead|member], created_at)
-- threads.group_id links the durable group chat; agent_runs.group_id links a group parent/turn
-- messages.from_agent_id/to_agent_id + handoff {from,to,task} + run_id preserve group history

-- Provider Catalog & Usage
provider_models (provider, model_id, app_id, label, capabilities, context_window, tier, metadata, mobile_enabled, fetched_at)
provider_usage (id bigserial, user_id, provider, model, run_id, input_tokens, output_tokens, status, latency_ms, created_at)
```

### Retention Policy (500 MB free cap)
- Prune `run_events` and `provider_usage` >30 days
- Keep `agent_runs` summaries
- Truncate large tool outputs before storing
- Files only in Storage (buckets: `attachments`, `avatars`)

---

## 4. Model Layer (`apps/api/lib/models/`)

### 4.1 Registry (`registry.ts`)

Single source of truth for all models. Each entry:

```typescript
interface ModelRegistryEntry {
  id: string;                    // "provider:model-id" (app-level stable ID)
  provider: Provider;            // google | groq | openrouter | mistral | deepseek | huggingface | cohere
  providerModelId: string;       // ID the provider expects
  label: string;                 // Display name
  capabilities: {                // Feature flags
    tools: boolean;
    vision: boolean;
    structuredOutput: boolean;
    reasoning: boolean;
    pdf: boolean;
  };
  contextWindow: number;
  privateOk: boolean;            // Can receive note/memory context? (Google only)
  tier: "free" | "paid";
}
```

**Current defaults (2026-11-20):**
- Default: `google:gemini-3.6-flash` (3.8-flash has capacity issues on free tier)
- Fallback chain: `groq:gpt-oss-120b` → `google:gemini-3.8-flash` → `openrouter:gemini-3.8-flash`
- Fast model (routing/summaries): `google:gemini-3.5-flash-lite`
- Embeddings: `google:gemini-embedding-001` (768 dims, fixed)

### 4.2 Resolver (`resolver.ts`)

```typescript
// Lazy-initializes provider SDKs from env vars
function providerInstances(): ProviderInstance { ... }

// Returns AI SDK LanguageModel or throws typed error
export function getModel(id: string): LanguageModel { ... }
export function resolveModel(id: string): { entry; model } { ... }

// Checks if provider has API key configured
export function isProviderConfigured(provider: Provider): boolean
export function providersWithKeys(): Provider[]
```

**Env vars:** `GOOGLE_GENERATIVE_AI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY`, `HUGGINGFACE_API_KEY`, `COHERE_API_KEY`

### 4.3 Capability Gate (`capability.ts`)

```typescript
// Throws if model lacks required capability
export function assertCapabilities(entry: ModelRegistryEntry, required: RequiredCapabilities): void
```

Prevents silent degradation — a request needing `vision` or `tools` will skip models that don't support it.

### 4.4 Fallback Chain (`fallback.ts`)

```typescript
export async function withFallback<T>(
  ids: string[],
  run: (model, entry) => Promise<T>,
  options: FallbackOptions
): Promise<FallbackResult<T>>
```

**Algorithm:**
1. For each model ID in order:
   - Skip if unknown or capability mismatch (logs `skipped`)
   - Skip if provider API key missing (logs `skipped`)
   - Call `run(model, entry)`
   - On retryable failure (429, 5xx, timeout): retry once with backoff
   - On non-retryable or exhausted retries: continue to next model
2. If all fail: throw `ModelLayerError` with full attempt log

**Usage tracking:** Every attempt writes to `provider_usage` (provider, model, tokens, status, latency).

### 4.5 Generate Helpers (`generate.ts`)

```typescript
// Streaming text with fallback
export async function generateTextWithFallback(options): Promise<{ text, modelId, result }>

// Structured output with fallback
export async function generateObjectWithFallback<SCHEMA>(options): Promise<{ object, modelId }>
```

Used by chat route, agent graph nodes, supervisor graph, memory extraction.

---

## 5. Chat Pipeline (`/api/chat`)

### Request Flow

```
POST /api/chat
  │
  ├─► requireUser(JWT) → user.id
  ├─► Validate body (ChatRequestSchema): { threadId?, messages[], model?, agentId?, attachments? }
  ├─► Resolve model: request.model → defaultMobileModel → DEFAULT_MODEL_ID
  │     └─► primeMobileModel() checks provider_models.mobile_enabled
  ├─► Thread: create or fetch (client generates threadId)
  ├─► Load attachments → check vision/pdf requirements
  ├─► Build model messages (last 16 messages + attachments)
  ├─► Persist user message
  ├─► Build tools:
  │     ├─► buildKnowledgeTools(userId, threadId) → search_notes, read_note, recall_memory, list_memories, save_memory
  │     ├─► buildWebTools() → web_search, fetch_page
  │     └─► buildSkillTools({ userId, agentId? }) → load_skill   (agent chats only)
  ├─► Build system prompt (with memories/notes if model.privateOk; skill index if agentId)
  ├─► createChatStream({ messages, modelIds: [requested, ...fallbacks], tools, maxSteps: 6, ... })
  │     └─► Uses AI SDK streamText with withFallback internally
  └─► Stream UI message stream to client
        └─► onFinish: persist assistant message → inngest.send(chatCompleted) for memory extraction
```

### Streaming Response

Uses **AI SDK UI Message Stream** (`createUIMessageStreamResponse`). Custom data parts:
- `data-run-event` — node/tool progress (for agent mode)
- `data-approval` — pending approval card
- `data-canvas` — canvas ID rendered

---

## 6. Agent Runtime (LangGraph)

### 6.1 Single-Agent Graph (`apps/api/lib/agent/graph.ts`)

**State:**
```typescript
interface AgentState {
  userId: string;
  runId: string;
  goal: string;
  planSteps: string[];           // 2-4 concrete steps from plan node
  stepIndex: number;
  roundsThisStep: number;        // tool rounds in current step (max 5)
  findings: AgentFinding[];      // step summaries
  toolLog: string[];             // compacted tool call history
  pendingCalls: ToolCallInfo[];  // calls awaiting gate/exec
  revisionNote: string | null;   // self-correction guidance
  toolAllow: string[] | null;    // skills can narrow the offered tools (null = not narrowed)
  failed: boolean;
  iterations: number;            // total act rounds (max 10)
  done: boolean;
  result: string;
  finalModel: string | null;
}
```

**Nodes (checkpointed):**

| Node | Model | Purpose |
|------|-------|---------|
| `plan` | FAST_MODELS | Break goal into 2-4 research steps |
| `act_llm` | ACT_MODELS | Execute current step with tools; returns calls or step summary |
| `tool_gate` | — | Check approvals: sensitive tools → `interrupt()` parks run; `deny` mode auto-denies (supervisor children) |
| `tool_exec` | — | Execute approved calls (built-in or MCP); append to toolLog |
| `observe` | FAST_MODELS | Decide: `continue` | `revise` | `finish` |
| `self_correct` | FAST_MODELS | Generate new approach for failed step |
| `finalize` | FINAL_MODELS | Write final report from findings |

**Routing:**
```
START → plan → act_llm
  ├─► tool_gate (if pendingCalls) → tool_exec → act_llm
  └─► observe (if step done or failed)
        ├─► finalize (if finish or max steps)
        ├─► self_correct (if revise or failed) → act_llm
        └─► act_llm (continue)
```

**Key Constants:**
- `MAX_AGENT_STEPS = 10` (total act_llm rounds)
- `MAX_TOOL_ROUNDS_PER_STEP = 5`
- `TOOL_LOG_WINDOW = 4` (older calls collapsed to count)
- `TOOL_LOG_CAPS` — per-tool in-memory tool-log caps (default 500 chars; `load_skill` 8000 so skill bodies stay readable)
- `CORE_TOOLS` — tools kept in late rounds (`load_skill` included)

**Per-node model chains:**
- `FAST_MODELS = [prepended, gemini-3.5-flash-lite, default, ...fallbacks]`
- `ACT_MODELS = [prepended, default, ...fallbacks]`
- `FINAL_MODELS = [prepended, gemini-3.8-flash, default, ...fallbacks]`

**Durability:** Compiled with **Postgres checkpointer** (`thread_id: agent-run-${runId}`). Inngest retries resume from last completed node.

**Interrupt Handling:** LangGraph JS `interrupt()` resolves (doesn't throw). Detection via `result.__interrupt__` array or caught `GraphInterrupt`.

### 6.2 Built-in Tools (`apps/api/lib/agent/tools.ts`)

Declarations (schemas only) → executed by `tool_exec` after gate.

| Tool | Approval | Description |
|------|----------|-------------|
| `web_search(query)` | no | Tavily, cites sources |
| `fetch_page(url)` | no | Extracts readable text (untrusted) |
| `search_notes(query, k)` | no | Hybrid vector + FTS on vault |
| `read_note(path)` | no | Full note + backlinks |
| `recall_memory(query)` | no | Vector search on `memories` |
| `list_memories(limit)` | no | Recent memories |
| `save_memory(kind, content)` | no | Upsert with dedupe (cosine ≥0.92) |
| `write_note(path, content)` | **yes** | Commits to GitHub vault |
| `render_canvas(spec)` | no | Validated Canvas spec → saved |
| `update_canvas(id, spec)` | no | Replace canvas spec |
| `load_skill(slug)` | no | Loads an **assigned** skill's body (12k cap) and narrows `toolAllow` to the skill's declared `tools` — intersect only, never a grant |
| `create_task(listId, title, dueAt?, priority?)` | no | Creates a task tagged `created_by='agent'` + `source_run_id` |
| `list_tasks(listId?, status?)` | no | Lists tasks (capped at 50 results) |
| `update_task(id, ...)` | **conditional** | Edits a task — needs approval only when the target is `created_by='user'` |
| `complete_task(id)` | no | Marks a task done (`status='done'`, `completed_at`) |
| `delete_task(id)` | **yes** | Soft-deletes a task (always needs approval) |
| `create_event(title, startsAt, endsAt, rrule?, reminders?)` | no | Creates a calendar event tagged `created_by='agent'` + `source_run_id` |
| `list_events(from, to)` | no | Lists events; recurring rules are **expanded on read** (no materialised occurrences) |
| `update_event(id, ...)` | **conditional** | Edits an event — needs approval only when the target is `created_by='user'` |
| `delete_event(id)` | **yes** | Soft-deletes an event (always needs approval) |
| `find_free_slots(from, to, durationMinutes)` | no | Suggests free slots between existing events |
| `create_routine(name, prompt, schedule)` | no | Proposes a **structured** schedule (never a cron string, never a date) → saved as a `draft` routine + a `data-routine-proposal` UI part |
| `list_routines()` | no | Lists the user's routines with their schedule and next run |
| `update_routine(id, name?, prompt?, schedule?)` | no | Updates a routine; a changed schedule re-derives the RRULE and the next run |
| `pause_routine(id)` | no | Pauses a routine (keeps its schedule) |
| `resume_routine(id)` | no | Resumes/activates a routine and schedules its next occurrence |
| `delete_routine(id)` | **yes** | Deletes a routine (always needs approval) |
| `handoff_to(agent, task, context?)` | no | Group-only: ends the current member turn and routes the task to an owned group member |
| `ask_agent(agent, question)` | no | Group-only: consults an owned group member and returns the answer without transferring control |
| `post_to_group(message)` | no | Group-only: persists a visible progress update in the group chat |
| `start_background_run(objective, task?, idempotency_key?)` | no | Creates/reuses a durable work task + agent run and dispatches Inngest; delegated children may not start background work |
| `get_task_status(run_id?)` / `list_background_tasks(...)` | no | Read caller-owned background run/task status (scoped to the same agent/thread when in a task thread) |
| `ws_write(path,content,mime?,description?,deliverable?)` | no | Workspace temp-file write (text-like only, size/quota limited, server-resolved path). Only offered when `WORKSPACE_BACKEND=supabase` |
| `ws_read(path)` / `ws_list()` | no | Read/list run workspace files; reads return untrusted-data notice. Only offered when workspace enabled |
| `workspace_keep_file` | **server-only** (approval) | Never offered to models. Review Files batch-approval action that keeps an approved temp file into artifacts |

**MCP Tools:** Loaded dynamically at run start via `loadMcpToolsForRun()` — namespaced as `mcp_<slug>_<tool>`, max 20 per run.

**Skill index:** Each run loads the agent's assigned skills (`loadSkillIndexForRun`) and injects *name + description only* into the `act_llm` and `finalize` system prompts (`GraphDeps.skillIndex`); the body is fetched on demand by `load_skill`. `tool_exec` records narrowing as a `toolAllow` payload on the `tool_exec` `node_end` timeline event.

**Work tasks & background runs:** durable work is represented as `work_tasks` rows linked to `agent_runs.work_task_id`. Routine fires create the task first (idempotent by occurrence key) then the linked run. `start_background_run` is a model-callable door to the same durable path (creates/reuses task+run, dispatches Inngest) but is refused for delegated children. Run lifecycle sync (`lib/work-tasks/run-sync.ts`) reconciles task status best-effort and never blocks the run.

**Workspace (feature-flagged):** when `WORKSPACE_BACKEND=supabase`, runs get `ws_write/ws_read/ws_list` for temp text files under a server-derived root. At run end, temp files become `pending_review` and a Review Files batch approval (`workspace_keep_file`) is raised; keep copies temp→artifacts and verifies hash/size. Workspace is off by default (no tools/routes expose files).

**Productivity tools (Phase 9):** Task/event tools live in the same registry and run through the same gate. `create_*`/`list_*`/`complete_*`/`find_free_slots` never need approval; `update_*` needs approval **only** when the target row's `created_by='user'`; `delete_*` always needs approval. Tool-created rows carry `created_by='agent'` and the run's `source_run_id`; `extractMemories` writes detected tasks as `created_by='suggested'` rows (shown in the app as suggestions to accept/dismiss) instead of memories. Results are capped at 50 items.

**Routine tools (Phase 10):** `create_routine` never schedules anything by itself — it saves a **draft** and emits a `data-routine-proposal` UI part; the app shows a confirmation card and the user activates it (`POST /api/routines/:id/activate`). The model supplies a *structured* schedule (`frequency`, `days_of_week`/`day_of_month`, local `HH:mm`); the server converts it to an RRULE and computes the concrete instants in the user's timezone (`apps/api/lib/routines/schedule.ts`) — model-supplied dates are never trusted. `userId`, `agentId`, `threadId` and the timezone always come from the request/run context, never from the model's arguments. A routine's `approval_mode` (`queue` | `deny`) becomes the run's `approvalMode`, so a recurring job can never park on a human decision — and the policy survives a resume.

**Group tools (Phase 11):** these are attached dynamically only while a member turn is running. The caller is read from the child run's agent identity. `handoff_to` and `ask_agent` resolve the requested target against the owned group's membership before doing any work; a non-member target is rejected. `handoff_to` persists `{ from, to, task }`, ends the child turn, and lets the parent graph route onward. `ask_agent` returns a bounded consult answer to the caller. `post_to_group` writes visible progress. Note/memory retrieval tools are removed for a non-`private_ok` target.

### 6.3 Execution Entry Points

```typescript
// apps/api/lib/agent/graph.ts
export async function runAgent(input: RunAgentInput): Promise<{ status, result? }>
export async function resumeAgentRun(input: { runId, userId }): Promise<{ status, result? }>
// RunAgentInput: { runId, userId, goal, threadId?, preferredModel?, approvalMode?: "gate" | "deny" }

// apps/api/lib/agent/execute.ts
export async function executeRun(input): Promise<{ status, result? }>
export async function resumeExecution(input): Promise<{ status, result? }>      // run/resumed (pause/wake resume)
export async function resumeAfterApproval(input): Promise<{ status, result? }>    // approval/decided (dispatches supervisor vs agent)
```

- `runAgent`/`resumeAgentRun`: load MCP runtime, compile graph with Postgres checkpointer (`agent-run-${runId}`), invoke / resume with `Command({ resume: true })`.
- `executeRun()` is the durable dispatch entry (Inngest `agent/run.requested`). It selects kind via `selectRunDispatch()` (`group` | `group-member` | `supervisor` | `agent`), loads run context (including `routine_id`/`work_task_id`/thread/group context), applies routine/delegated-child approval policy (`routine.approval_mode` via `routineApprovalMode()`; delegated child defaults to `deny`), and routes to `runSupervisor`, `runGroupMemberTurn`, or `runAgent`.
- `resumeExecution()` handles parked-run resume (`run/resumed`, e.g. `POST /api/runs/:id/resume`): reconciles task state, restores `awaiting_approval` when a paused run is still parked on undecided approval, re-applies routine approval mode, then continues via `executeRun({ resume: true })`. `resumeAfterApproval()` handles `approval/decided` and resumes the affected run only (supervisor graph vs single-agent graph by stored run shape); it never bulk-resumes other awaiting runs in the same thread.
- Run-lifecycle reconciliation is best-effort: task-stage mapping (`running/awaiting_approval|awaiting_review|succeeded/failed/cancelled`) is synced through `reconcileWorkTaskForRun()` from run creation/transition points; sync failures are logged and do not fail the run.
- **Token accounting:** a run that parks on an approval keeps the tokens it already spent; resume adds to the persisted total (group parent total is derived from child rows).

### 6.4 Durable Work Tasks, Background Runs & Workspace

**Work tasks (`lib/work-tasks/*`)** are the durable “goal” record behind execution. `work_tasks` rows store objective/brief/plan/status/result, optional `conversation_id`/`routine_id`, root/parent linkage, and idempotency keys. `agent_runs.work_task_id` links runs to the task.

- **Run sync:** `reconcileWorkTaskForRun()` maps run lifecycle to task status (`running` / `awaiting_approval` / `awaiting_review` / `completed` / `failed` / `cancelled`) and is called from run create/execute/resume/transition paths best-effort (never blocks run progress).
- **Sources:** routine tick creates/reuses a task by occurrence idempotency key, then creates a linked run. `start_background_run` (model tool) creates/reuses a task+run for the caller’s Bot/thread context and dispatches `agent/run.requested`.
- **Background-run start rules:** caller identity is taken from the current run row (Bot/thread/timezone), not model args; model supplies objective/task/idempotency key. Delegated children are denied from starting background work (`delegated_child_cannot_start_background_work`). Reused live task can return `task_already_running`; reused terminal task returns `task_already_finished` unless `force_new_task` is explicitly handled by route/service callers.
- **Background status tools:** `get_task_status` / `list_background_tasks` read caller-owned runs/tasks (scoped to same agent/thread when invoked from a task thread) for polling without model-written SQL.
- **Task-complete/transcript:** Inngest run handlers persist a run transcript row idempotently (`persist-run-transcript` step) and post a task-complete card (`post-task-complete` step) for completed work-task runs; group/child/routine transcript ownership rules remain specific to those run kinds.
- **Workspace (`lib/workspace/*`, flag `WORKSPACE_BACKEND=supabase`):** server-derived run roots hold temp text files (`ws_write/ws_read/ws_list`). Paths are resolved/sandboxed by server; writes enforce text-like MIME, max file size, and per-task quota. On run end, temp files become `pending_review` and a Review Files batch approval is emitted (`workspace_keep_file`, server-only tool, not model-callable). Keep copies temp→artifacts, verifies hash/size, marks kept; discard/expired handling prevents temp leakage. User-facing routes are owner-scoped: `GET /api/workspace/files` (list), `GET /api/workspace/files/:id/content` (text content, untrusted-data wrapper; 415/413 on unsupported/too-large), `DELETE /api/workspace/files/:id` (idempotent discard, frees quota). Disabled workspace returns `workspace_disabled` (409 on content/delete; list reports disabled).

### 6.5 Bot Read Models / Task Routes

Owner-scoped read models (`lib/bot-views/*`) power Bot surfaces without exposing cross-user data:

- `GET /api/agents/:id/overview` returns `BotOverview` (Bot identity + `workInFlight` active work tasks, recent `producedFiles` from workspace artifacts, recent completed/running/failed runs, `needsAttentionCount`).
- `GET /api/work-tasks/:id` returns `WorkTaskDetail` (`task`, linked `agent`, `sourceThread`, chronological `runs`, `currentRunId`) or 404 when missing/not owned.
- `GET /api/approvals/inbox` returns grouped pending approvals (`batch` entries with full `BatchView` + single entries) sorted by soonest expiry.
- Approval decisions: `POST /api/approvals/:id` (single, non-batch only) and `POST /api/approvals/batch/:batchId` (atomic batch decisions; expired pending marked denied; run resumed only when request closes the batch). `GET /api/approvals/batch/:batchId` returns the batch card view.

### 6.6 Dynamic Agent Groups (`apps/api/lib/agent/group.ts`)

Groups are a separate mechanism from Supervisor. Supervisor remains the fixed
`delegate → fan_out → verify → merge` graph and keeps its parallel children with
`approvalMode: "deny"`; groups do not modify or reuse that orchestration.

```
GROUP PARENT GRAPH (checkpointed)
route → agent_turn → route → … → finalize
             │
             └─► sequential child run of the existing single-agent graph
                 (member model + tools + skills; approvalMode: "gate")
```

- **Durable chat:** a group owns a thread. `POST /api/agents/run` with `groupId` creates the parent
  run first, persists the user message linked to it (`messages.run_id`), and emits
  `agent/run.requested`. An `@agent` mention chooses the first member; otherwise the required lead
  starts. `POST /api/chat` refuses a group thread with **409 `group_thread`** — group messages are
  group runs, never a chat stream.
- **Turn execution:** `agent_turn` creates one child run at a time. The child runs the normal
  single-agent graph with the member's own model, tools, skills, and persisted brief. The child and
  parent each use the Postgres checkpointer. The group tools (`handoff_to`, `ask_agent`,
  `post_to_group`) stay attached in every round of the member turn — the late-round heuristic and a
  skill's `tools` list never narrow them away.
- **Approval handoff:** while a child is parked, the parent is also `awaiting_approval`. Approval
  resumes the child graph first; the parent then resumes from its own checkpoint. On resume the
  server **re-reads the live group** and re-derives the acting member from the run row's `agent_id`;
  the persisted `group_context` is never trusted for membership or privacy.
- **Handoff marker:** `handoff_to` persists `{ from, to, task }` and ends the child turn. The parent
  routes to the target. This marker boundary is a deliberate deviation from a LangGraph `Command`,
  because the member work is an independently checkpointed child graph.
- **Compact context:** each turn receives a bounded handoff brief plus a rolling, compacted group
  summary — never the full transcript. `agent_runs.group_context` persists the brief, membership
  snapshot, summary, and privacy policy. On the **parent** run it also stores the group's durable
  `summary` and `tokensUsed`, so a follow-up run in the same conversation continues from it.
- **Guardrails:** the parent stops routing when `max_hops` is reached, an A→B→A→B ping-pong is
  detected, the per-group token budget is exhausted, or nested-ask depth is exceeded. The lead then
  finalizes from the evidence that exists. The group run's token total includes child usage and
  consult tokens; a run that parks on an approval keeps what it already spent, and the resume adds
  to it instead of replacing it. Nested consults are reachable: a member may consult once, and the
  consulted member may consult once more (`maxDepth = 2`). The finalization chain is the lead's
  model, the default model, the global fallback order, and the models the group's own members
  already use — a lead whose provider is rate-limited can still finalize with a model the group has
  proven it can reach.
- **Privacy:** if the target model is not `private_ok`, the server removes the prior rolling summary
  and free-form private context, and strips note/memory retrieval tools. Private-safe group turns
  and consults use a Google-only fallback chain so a private context cannot cross providers. The
  boundary is the **caller's** policy, not the prose it wrote: a private-capable member may not hand
  work or a question to a non-private member at all, because a copied private fact is
  indistinguishable from ordinary text.
- **Single writer:** a group has at most 12 members (the lead counts) and one live parent run. A
  second parent is refused with 409, a sleeping member is refused with 409, and a group with a live
  run cannot be deleted (409). Membership replacement runs in one transaction
  (`replace_group_members`), so a reader never sees a half-replaced group.

---

## 7. Supervisor / Multi-Agent (`apps/api/lib/agent/supervisor.ts`)

### Architecture

Supervisor **never researches itself**. It delegates to specialist agents (non-supervisor agents owned by user).

```
SUPERVISOR GRAPH (4 nodes, checkpointed)
┌─────────────────────────────────────────────────────────────┐
│ delegate  ──► fan_out (parallel) ──► verify ──► merge       │
└─────────────────────────────────────────────────────────────┘
       │              │                   │           │
       ▼              ▼                   ▼           ▼
  LLM plans      Creates child      Cross-check   Synthesizes
  briefs for     runs (single-      with model    final report
  each specialist agent graphs)      from DIFFERENT   applying
  (≥2, ≤4)                         provider         corrections
```

### State

```typescript
interface SupervisorState {
  userId: string;
  runId: string;
  goal: string;
  briefs: Brief[];              // { agentId, task } — normalized to ≥2, ≤4
  children: ChildOutcome[];     // { runId, agentId, name, status, answer }
  verification: string;         // Cross-check notes
  result: string;
  finalModel: string | null;
}
```

### Node Details

| Node | Model | Key Logic |
|------|-------|-----------|
| `delegate` | FAST_MODELS | LLM splits goal into briefs per specialist; `normalizeBriefs()` ensures ≥2 distinct agents, pads with generic tasks if needed |
| `fan_out` | — | For each brief: create/load child run (`parent_run_id`), run `runAgent({ approvalMode: "deny" })` in parallel (`Promise.allSettled`). Idempotent on retry (reuses existing child runs by index). Sensitive calls are auto-denied and recorded as proposals (not parked approvals). |
| `verify` | Cross-provider | `pickCrossProviderModel(workerProviders)` — selects strongest model from provider **not used by any worker**. Falls back to FINAL_MODELS if no cross-provider option. Outputs bullet corrections or "No material issues." |
| `merge` | FINAL_MODELS | Synthesizes final report from specialist answers + verification notes |

### Specialist Pool

```typescript
// Loads user's non-supervisor agents (oldest first, max 6)
async function loadSpecialists(userId): Promise<Specialist[]>
```

Each specialist carries its configured `model` (validated via `primeMobileModel`).

### Fallback

If `<2` specialists: logs message, delegates to single-agent `runAgent()`.

### Execution

```typescript
export async function runSupervisor(input: RunAgentInput): Promise<{ status, result? }>
```

Dispatched by `executeRun()` for agents with `is_supervisor = true`.

---

## 8. MCP Manager & Capability Registry

### 8.1 Catalog (`apps/api/lib/mcp/registry.ts`)

Global `mcp_servers` table (seeded, admin-managed). Each listing:

```typescript
interface ServerRow {
  id, slug, name, description, instructions,
  provider: "direct" | "composio",
  category, endpoint, transport, auth_type: "none" | "api_key" | "oauth",
  config, capabilities, icon_url, is_verified, is_free_tier, enabled
}
```

**Public listing** merges user's `user_mcp_connections` → `connected`, `connectionId`, `connectionStatus`.

### 8.2 Connections (`apps/api/lib/mcp/connections.ts`)

Per-user credentials stored encrypted:

```sql
user_mcp_connections:
  credentials_ciphertext bytea,  -- AES-256-GCM
  credentials_iv bytea,
  credentials_tag bytea,
  key_version text,              -- "v1"
  status: "pending" | "connected" | "expired" | "error"
```

**OAuth flow:**
1. `POST /api/mcp/connections` → returns `{ authorizationUrl, connectionId }` (PKCE + DCR)
2. User completes in browser → `/api/mcp/oauth/callback` (direct) or `/api/mcp/composio/callback` (Composio)
3. Callback: exchanges code, encrypts tokens, discovers tools, redirects to `pacbot://mcp/:serverId?status=connected`

**API Key flow:** Direct insert with encrypted key.

### 8.3 Tool Discovery & Loading (`apps/api/lib/mcp/tools-loader.ts`)

At **run start** (`loadMcpToolsForRun`):

1. Load agent's enabled `agent_mcp_servers` (join `user_mcp_connections` where `status = "connected"`)
2. Load enabled `mcp_servers` and their cached `mcp_tools`
3. Apply per-agent `agent_mcp_tool_permissions` (enable/approval/risk overrides)
4. **Namespace tool names:** `mcp_<slug>_<tool>` (prevents shadowing built-ins)
5. Cap at **20 tools/run** (prefer read/low-approval tools)
6. Build `McpToolRuntime`:
   - `tools: Map<name, LoadedMcpTool>`
   - `declarations: Record<name, AI SDK Tool>` (schemas only, no execute)
   - `approvalRequired: Set<name>`
   - `handles(name)`, `requiresApproval(name)`, `execute(name, args)`

### 8.4 Providers (`apps/api/lib/mcp/providers/`)

| Provider | Execution |
|----------|-----------|
| `direct-remote.ts` | Streamable HTTP POST to server endpoint with decrypted credentials |
| `composio.ts` | Calls Composio API (`executeTool`) with user's connection |

**Security:** Tool descriptions sanitized at discovery; schemas size-capped; `jsonSchema()` validates model input; server re-validates.

---

## 9. Memory System

### Three Memory Types

| Type | Scope | Storage | Retrieval |
|------|-------|---------|-----------|
| **Workspace** | Shared across authorized agents | `memories` table (kind=fact/preference/decision/task) | Vector search (pgvector HNSW) injected into system prompt |
| **Private Agent** | Per-agent | `agents.config` JSONB + memories tagged by agent | Same table, filtered by agent context |
| **Temporary Task** | Single run | LangGraph checkpointer state + `run_events` | In-memory during execution |

### Memory Extraction (Inngest: `chat/completed`)

```typescript
// apps/api/lib/memory/extract.ts
async function extractMemories(userId, threadId):
  1. Fetch last 40 messages from thread
  2. Build transcript (role: text)
  3. Call fast model with structured output prompt
  4. Dedupe against existing (cosine ≥0.92)
  5. Upsert to `memories` with embeddings
```

**Prompt:** Extracts only durable info — facts, preferences, decisions, tasks. Skips small talk, transient context, assistant self-references.

### Retrieval (Chat + Agent)

- `buildSystemPrompt(userId, lastUserMessage?)` fetches top-k memories via `searchMemories(query, k=8)`
- Only sent to models with `privateOk: true` (Google)
- Agent tools: `recall_memory`, `list_memories`, `save_memory`

---

## 10. Second Brain (GitHub Vault)

### Sync Pipeline

```
GitHub Push → Webhook (/api/webhooks/github HMAC) → Inngest (vault/changed)
                                                              │
                                                              ▼
                                          Fetch changed .md files
                                                              │
                                                              ▼
                                          Parse frontmatter + [[wikilinks]]
                                                              │
                                                              ▼
                                          Chunk by heading → embed → upsert
                                                              │
                                          notes, note_chunks (embedding + tsvector), note_links
```

### Agent Tools

| Tool | Purpose |
|------|---------|
| `search_notes(query)` | Hybrid search (vector + FTS reciprocal-rank fusion) |
| `read_note(path)` | Full content + backlinks |
| `write_note(path, content)` | Commits to repo (requires approval) |

**RPC:** `search_notes(query_embedding, query_text, k)` combines cosine distance + `ts_rank`.

### Skills (vault → index)

```
skills/<slug>/SKILL.md  ──syncVault──►  parseSkillFile (frontmatter: name, description, tools[])
        │                                      │
        │ (app edits via API)                  ▼
        └── putVaultFile / deleteVaultFile  skills table (index, whole body — no chunk/embed)
                                              │
                                     agent_skills (assignments)
```

- `SKILL.md` files are **excluded from note ingestion** (not chunked/embedded, not added to `seenPaths`).
- Sync also deletes index rows whose vault file vanished (`removeMissingSkills`).
- App-side create/edit/delete commits the file first (user-initiated → **no approval**), then upserts the index row.
- Path shape is strict: `skills/<slug>/SKILL.md` with a valid slug.

---

## 11. Canvas System

### Spec Schema (`packages/shared/src/canvas.ts`)

```typescript
interface CanvasSpec {
  title?: string;
  root: CanvasComponent;        // Single root component
  dataSources?: DataSource[];   // Refreshable queries
}

type CanvasComponent =
  | { type: "stat";     props: { value, label, trend?, prefix?, suffix? } }
  | { type: "chart";    props: { kind: "line"|"bar"|"pie"; data, xKey, yKey?, ... } }
  | { type: "table";    props: { columns, data, sortable?, filterable? } }
  | { type: "list";     props: { items, renderItem } }
  | { type: "markdown"; props: { content } }
  | { type: "image";    props: { src, alt, aspect? } }
  | { type: "button";   props: { label, action: { type: "open_url"|"run_agent"|"refresh_canvas", ... } } }
  | { type: "tabs";     props: { tabs: { label, content: CanvasComponent }[] } }
  | { type: "stack";    props: { direction: "horizontal"|"vertical"; gap; children: CanvasComponent[] } }
```

**Constraints:** Nesting ≤4, spec ≤100 KB.

### Lifecycle

1. Agent calls `render_canvas({ title, spec })` → validated via `validateCanvasSpec()` → saved to `canvases` → returns `{ canvasId }`
2. Mobile renders natively via `CanvasRenderer` (React Native components)
3. **Refresh:** `POST /api/canvases/:id/refresh` re-runs `dataSources` (web_search → search_notes → recall_memory pipeline, **no LLM**) → updates spec
4. **Scheduled:** Inngest cron `0 6 * * *` refreshes all data-bound canvases

---

## 12. Approval System

### Sensitive Tools

```typescript
// apps/api/lib/approvals.ts
export const SENSITIVE_TOOLS = new Set([
  "write_note", "delete_task", "delete_event", "delete_routine",
  "workspace_keep_file",      // Review Files keep decision (server-only tool)
  "remove_dashboard_widget",  // destructive dashboard mutation
]);
export const CONDITIONAL_APPROVAL_TOOLS = new Set(["update_task", "update_event"]);
// MCP tools: per-tool `requires_approval` (default true, risk_level=high forces true)
```

**Conditional approvals (Phase 9):** `update_task` / `update_event` look up the target row's
`created_by` (server-side, `user_id` scoped). `created_by='user'` → the call parks for approval;
`created_by='agent'`/`'suggested'` → it runs immediately. A target that cannot be verified
(missing id, row gone, not owned by the user) **requires** approval — the gate never silently
proceeds on an unknown target. The decision logic is pure (`needsApproval`) and unit-tested.

**User-initiated edits never need approval:** `PUT`/`DELETE /api/notes/:path` (the user's own
note edits) commit straight to the vault. Only the agent's `write_note` tool is gated.

### Lifecycle

```
Tool Gate (graph node)
    │
    ├─► Sensitive tool detected
    │
    ├─► Resolve by exact call binding (run_id + tool_name + args_digest)
    │     ├─► Not found → createApproval({ status: "pending", expires_at: +24h, args_digest })
    │     │         → appendRunEvent(tool_call, { approvalId })
    │     │         → updateRun(status: "awaiting_approval")
    │     │         → interrupt({ approvalId, tool })  // PARKS RUN
    │     │
    │     └─► Found → check status
    │           ├─► "approved" (unconsumed) → allow; tool_exec records execution/consumption
    │           ├─► "denied"/"expired"/consumed-invalid → deny, add to toolLog "DENIED: do not retry"
    │           └─► "pending" + expired → mark expired, treat as denied
    │
    └─► Non-sensitive → allow

User Decision
    ├─► POST /api/approvals/:id { decision: "approve"|"deny" }
    │     → decides single approval, emits approval/decided, resumes run
    │     → 409 for batch items (batch items must be decided via batch route)
    ├─► POST /api/approvals/batch/:batchId { decisions?/all?, confirm? }
    │     → atomic validation; server recomputes approve-all confirm (count/distinctTargets)
    │     → verification-flagged items never decidable/executable
    │     → expired pending items stored as denied
    │     → resumes run only when this request closed the batch
    │
    └─► Inngest approval/decided handler resumes the correct graph:
          supervisor run → runSupervisor resume; otherwise → runAgent resume

Expiry: expired pending approvals are treated as denied; batch decision marks expired rows as denied.
```

**Approval binding/safety:** approvals are bound to canonical arg digest (`args_digest`); execution is idempotent (`consumed_at`/execution ledger) so retries do not replay side effects. `GET /api/approvals/inbox` groups pending approvals across Bots/runs into batch entries or single entries (soonest-expiry first) for the inbox UI; `GET /api/approvals/batch/:batchId` returns the card view (decidable items + flagged items).

### Supervisor / Delegated Children

Delegated children run with `approvalMode: "deny"` — sensitive calls do **not** park the child. They are recorded as proposals (with exact args digest/rationale) for the parent to batch into a user approval round. Ordinary supervisor-child behavior remains “no unattended sensitive side effects.”

---

## 13. Inngest Functions (`apps/api/lib/inngest/functions.ts`)

| Event | Function | Purpose |
|-------|----------|---------|
| `agent/run.requested` | `runAgent()` / `runSupervisor()` / `runGroup()` | Durable graph execution, writes `run_events`; group runs execute sequential member child runs |
| `approval/decided` | `resumeAgentRun()` | Resume parked ordinary/Supervisor/group child run; the group parent resumes after its child completes |
| `chat/completed` | `extractMemories()` | Background memory extraction |
| `vault/changed` | GitHub webhook handler | Parse, chunk, embed changed notes |
| `document/uploaded` | Parse/uploaded files | Process uploads |
| `canvas/refresh.requested` + cron | `refreshCanvas()` | Re-run data sources |
| `monitor/tick` (cron) | Website monitors | Fetch, hash, diff, notify |
| `reminder/tick` (cron, every minute) | `runReminderTick()` | Due task/event reminders → Expo push (idempotent) |
| `routine/tick` (cron, every minute) | `runRoutineTick()` | Fires due routines → run row + trigger message + `agent/run.requested` (idempotent) |
| `keepalive` (cron) | Touch DB | Prevent Supabase pause |

**Key:** Each graph node = Inngest `step.run()` → checkpointed, retried independently.

---

## 14. Mobile App (Expo)

### Navigation (Expo Router v5, headless tabs)

```
Root Stack (_layout.tsx):
  (tabs)            → bottom tab group (session-guarded)
  threads, note, tasks, calendar, memories, skills, skills/[id], routines,
  groups, groups/[id], groups/[id]/edit, agents/[id], agents/[id]/edit,
  run, canvas, canvas/[id], mcp, mcp/[id], sign-in, auth/callback

Tabs group (app/(tabs)/_layout.tsx, expo-router/ui <Tabs>):
  1. Chat       → (tabs)/chat.tsx      (free chat or agent chat via ?agentId=)
  2. Agents     → (tabs)/agents.tsx    (list + pinned creatures)
  3. Today      → (tabs)/index.tsx     (agenda: events + due/overdue tasks, quick-add)
  4. Notes      → (tabs)/notes.tsx     (folder tree + list) → /note (root stack)
  5. More       → (tabs)/more.tsx      (Canvas, Routines, Groups, MCP, Skills, Memories, account)

Deep links: chat?threadId=, chat?agentId=, agents/[id], agents/[id]/edit,
            note?path=, tasks, calendar, run/[id], skills, skills/[id] ('new' = create),
            routines, groups, groups/[id], groups/[id]/edit
```

> Detail routes stay in the **root stack** (not inside the tab group): the headless tab
> navigator only creates screens for its `TabTrigger` targets, so a nested route that is
> not a trigger would be unreachable.

### Key Screens

| Screen | Purpose |
|--------|---------|
| **Chat** | Streaming conversation, ModelPicker, AgentPicker (free chat), Composer with mode toggles (DeepSearch, Think, Task), attachments, approval cards, canvas inline previews |
| **Agents** | List with organic creature avatars, quick-access pinned row, swipe actions (pause, notify), search modal |
| **Agent Overview** | Avatar, quick actions (pause, sleep, memory), info, tools sheet, danger zone |
| **Agent Editor** | Identity (avatar picker: emoji/icon/upload + colors), Model (primary + fallback chips), Supervisor toggle, Instructions, Skills (assign/unassign, saved immediately) |
| **Today** (new, Phase 9) | Agenda of today's events + due/overdue tasks, one-tap completion, quick-add task, suggested-task accept/dismiss, "AI" badge on agent-created items |
| **Tasks** (new, Phase 9) | Lists (chips + create), subtasks (parent/child), due date + priority, tap-to-complete, delete |
| **Calendar** (new, Phase 9) | Month / week / agenda views, create & edit event (time, all-day, location, weekly repeat, reminder), recurring dots per day |
| **Notes** | Obsidian-style: folder tree, wikilinks, backlinks, hybrid search (FTS + vector) |
| **Note editor** (new, Phase 9) | Markdown editing, rename/move (path), save & delete — commits to the vault without approval |
| **Runs** | Timeline with node events, tool chips, specialist child runs, final result |
| **Canvas** | Native renderer for all component types (stat, chart, table, markdown, image, button, tabs, stack), pull-to-refresh |
| **MCP Store** | Browse catalog, connect (OAuth/API key), per-tool enable/approval toggles |
| **Memories** | List extracted memories with delete |
| **Skills** | List of `skills/<slug>/SKILL.md` bundles (tools chips, assignment count), editor with name/slug/description/tool-allowlist/body, delete; entry point is the More hub |
| **Routines** (new, Phase 10) | List of routines (schedule label, next run, status), sheet with pause/resume/edit/run-now/past runs; entry point is the More hub |
| **Groups** (new, Phase 11) | List of dynamic groups, group editor (members, lead, mode, hop cap, token budget), and durable group chat with avatars, handoff chips, `@agent` mentions, and child-run links; entry point is the More hub |
| **Settings** | Account, default model/fallbacks, memory viewer, vault sync status, theme |

**Group conversations in the app (Phase 11):** a group conversation is never opened in the ordinary
chat screen. The Conversations list routes a group thread to the group screen (with a group badge
and the group name), and `/chat?threadId=<group thread>` redirects to the group screen as soon as
the thread loads. The group screen accepts an optional `threadId`, reads the group's live parent
run on mount, and restores the amber **running · View run** pill, so a run that continued after the
app was killed is still visible and cancellable.

**Routines in the app (Phase 10):** the agent chat header has a **clock icon** that opens the
routine sheet for that agent. A proposed routine renders as a **confirmation card** (name,
schedule, next three runs) with a Confirm button — nothing recurring starts until the user taps
it. A routine-fired message renders as a **chip** (`Routine · <name>`), not a normal user bubble.
The chat request carries the device timezone so "every Monday at 9" means 9 where the user is.

**Push notifications (Phase 9):** on launch the app registers its Expo push token with
`POST /api/push-tokens`; reminder taps deep-link into `/` (Today) or `/calendar`. Remote push
requires a **development build** (Expo Go cannot receive remote notifications on Android
since SDK 53). The EAS project id is read from `Constants.expoConfig.extra.eas.projectId`
(or `EXPO_PUBLIC_EAS_PROJECT_ID`); without it, registration is skipped and the app keeps working.

**API client resilience (Phase 9):** every call goes through `apps/mobile/src/lib/api-session.ts`
(`authedFetch`): it refreshes the Supabase session when the access token is expired (or within a
minute of expiry) and retries once on a 401, so a stale token never surfaces as a failure. A 403
is surfaced as-is. `apps/mobile/src/lib/api.ts` parses response bodies defensively:
a non-JSON body (Vercel's HTML 404 for a route missing from the deployed build, proxy error
pages) becomes a readable `ApiRequestError` instead of a bare `SyntaxError`.

### Design System

- **Colors:** Grok Obsidian (pitch black `#000000`, graphite `#121215`, thin borders `rgba(255,255,255,0.08)`)
- **Typography:** HeroUI Native variants (heading 32, title 24, body 16, body-xs 12)
- **Icons:** Lucide React Native (centralized in `constants/icons.ts`)
- **Components:** HeroUI Native + React Native Reusables (shadcn-style)
- **Responsive:** Phone (<768) single col, Tablet (≥768) two-col sidebar, Desktop (≥1024) persistent sidebar

---

## 15. Security Model

| Layer | Mechanism |
|-------|-----------|
| **Auth** | Supabase JWT on every request; a Supabase Auth trigger limits account creation to one user |
| **RLS** | `using (user_id = auth.uid())` on all tables; child tables join through parent |
| **Secrets** | Only in Vercel env; MCP credentials AES-256-GCM encrypted at rest; decrypted server-side at runtime only |
| **Prompt Injection** | All web content, files, MCP tool descriptions/results treated as untrusted. Sensitive tools require approval by default. Tool output never changes tool allow-list. |
| **Canvas** | Fixed component enum; no eval, no model-supplied code. WebView sandboxed (no network, no native bridge). |
| **Private Context** | Note/memory context only sent to `private_ok` models (Google). Free tiers of other providers assumed to log/train. |
| **Skills** | `load_skill` only returns skills assigned to the run's agent (agent id from run row, never a model arg). A skill's `tools` list can only **narrow** the offered set (`narrowToolSet` = intersection of current ∩ available ∩ declared) — skills can never add a tool. Skill files are untrusted content like notes. Skill writes skip approvals because they are user-initiated, not model-initiated. |
| **Productivity (Phase 9)** | Tasks/events are soft-deleted (`deleted_at`) and scoped by `user_id` in every query. The agent can only act on rows owned by the run's user. Editing a user-created row needs approval; deleting always does. Recurrence is expanded on read (never materialised), and reminders are claimed in `reminder_log` (unique key) so a push fires at most once. |
| **Routines (Phase 10)** | The model never supplies dates: it emits a *structured* schedule and the server computes the instants in the user's timezone. `userId`, `agentId`, `threadId` and the timezone come from the request/run context, never from the model's arguments. A routine only starts after the user confirms it (`activate`). Each occurrence creates at most one run (unique `(routine_id, scheduled_for)`), and deleting a routine is approval-gated. |
| **Groups (Phase 11)** | Group membership and lead are validated server-side; the caller comes from run context. Membership targets are resolved only against the owned group, and membership is replaced in one transaction. Non-`private_ok` targets receive no prior rolling summary, private/free-form context, or note/memory tools, and private-safe fallbacks stay Google-only. A private-capable member may not hand work or a question to a non-private member at all. On an approval resume, membership and privacy are re-read live from the group — the persisted `group_context` is never trusted. Hop, ping-pong, token-budget, and nested-ask guards stop routing; service-role queries explicitly filter by owner. |
| **Rate Limiting** | Endpoint rate limits; per-run step/token caps to protect free quotas. |
| **MCP Security** | Validate all tool inputs; restrict server network access; isolate untrusted servers; enforce timeouts; limit output sizes; maintain execution logs; never expose secrets to descriptions/context. |

---

## 16. Key Flows Summary

### 16.1 Short Chat (≤30s)
```
User → POST /api/chat → streamText (withFallback) → UI stream → persist → chatCompleted → Inngest (memory)
```

### 16.2 Long Task (Agent Run)
```
User → POST /api/agents/run { goal, agentId?, threadId?, groupId? }
      → create run (queued; may link work_task_id/routine_id/group context) → inngest.send(agent/run.requested)
Inngest (run.requested) → executeRun()
      → select run kind: group | group-member | supervisor | agent
      → run graph with Postgres checkpointer (`agent-run-${runId}`)
      → tool gate: sensitive? create exact-arg approval (args_digest), park run (awaiting_approval) on interrupt
      → user decision: POST /api/approvals/:id (single) or /api/approvals/batch/:batchId (batch)
      → inngest.send(approval/decided) → resumeRunForApprovalByKind() (affected run only)
      → manual resume: POST /api/runs/:id/resume → run/resumed → resumeRunByKind() (reconciles parked approvals)
      → on completion/failure/cancel: reconcile linked work_task status (best-effort)
      → persist transcript row idempotently; post task-complete card when applicable
Mobile → GET /api/runs/:id (timeline/events) or Supabase Realtime
```

### 16.3 Supervisor Task
```
User → POST /api/agents/run (supervisor agent) → runSupervisor()
      → delegate: LLM creates briefs for ≥2 specialists
      → fan_out: parallel child runs (approvalMode: "deny")
      → sensitive child calls are auto-denied and recorded as proposals (exact args digest/rationale), not parked approvals
      → verify: cross-provider model checks for contradictions
      → merge: synthesizes final report
      → Single parent run with embedded children in GET /api/runs/:id
```

### 16.4 MCP Tool Execution
```
Agent calls mcp_context7_query_docs
      → tool_gate: checks approvalRequired (per-agent permission row)
      → If approved: tool_exec → executeDirectTool(userId, connectionId, externalToolId, args)
      → Direct: POST to MCP server endpoint with decrypted credentials
      → Composio: POST to Composio API with user's connection
      → Result → toolLog → next act_llm round
```

### 16.5 Skill Load (progressive disclosure)
```
Run start → loadSkillIndexForRun → prompt gets "- slug: description" lines only
Agent calls load_skill(slug)
      → pickAssignedSkill (assigned + enabled, else found:false)
      → body returned (≤12k) + toolAllow := toolAllow ∩ available ∩ declared.tools
      → next act_llm round is offered only the narrowed set (timeline shows toolAllow)
```

### 16.6 Reminder Delivery (Phase 9)
```
Inngest cron "reminder/tick" (* * * * *) → runReminderTick(now)
      → load due tasks (remind_at ≤ now, open) + events with reminders
      → expand recurring items (rrule, anchored to the item's DTSTART)
      → compute each occurrence's reminder instant (event: start − minutesBefore)
      → filterAlreadyReminded (reminder_log)
      → claimReminders: INSERT reminder_log rows (unique item_type+item_id+remind_at)
            → 23505 conflict ⇒ another tick owns it ⇒ skip (at-most-once)
      → sendPush: Expo Push Service REST, fans out to the user's tokens
      → success ⇒ tasks.reminded_at updated
      → no delivery ⇒ releaseReminders (delete claims) ⇒ the next tick retries
```

### 16.7 Routine Scheduling (Phase 10)
```
User (agent chat): "every Monday at 9 summarize my open tasks"
      → POST /api/chat → the model calls create_routine(name, prompt, schedule{weekly, MO, 09:00})
      → server normalises the schedule → routines row (status='draft', rrule, next_run_at=null)
      → the stream emits a data-routine-proposal part → the app renders the confirmation card
      → User taps Confirm → POST /api/routines/:id/activate → status='active', next_run_at = 09:00 IST

Inngest cron "routine/tick" (* * * * *) → runRoutineTick(now)
      → load due routines (status='active', next_run_at ≤ now)
      → overlap? (a previous run is still queued/running/awaiting_approval)
            → yes ⇒ post a note in the thread, advance the schedule, skip
      → INSERT agent_runs (routine_id, scheduled_for=the occurrence, tz)   -- unique ⇒ idempotent
      → INSERT the trigger message (role='user', parts marked { source: "routine" })
      → advance next_run_at FROM the scheduled instant (a missed occurrence fires once, never backfilled)
      → inngest.send(agent/run.requested { routineId })
      → Inngest: runAgent() → the result is posted as an assistant message in the same thread
      → handleRoutineOutcome: success ⇒ reset the failure streak + Expo push
                               failure ⇒ streak++; after 3 ⇒ auto-pause + explain in the chat
```

### 16.8 Agent Group Task (Phase 11)
```
User → group thread message or @agent mention
      → POST /api/agents/run { groupId, goal, threadId? }
          → 400 if the body carries agentId/model (the group owns both)
          → 409 if a member is asleep, or a parent run is already in flight
      → create group parent run → persist user message linked to it (run_id)
      → agent/run.requested
      → route: lead first unless an @agent mention selected another member
      → agent_turn: create sequential child run of the existing single-agent graph
          → member calls handoff_to / ask_agent / post_to_group
          → privacy boundary: a private-capable member may not hand work to a non-private member
          → sensitive tool? child parks for approval; parent also waits
      → handoff marker {from,to,task} → parent routes to the next member
      → guard breach (hops / A→B→A→B / token budget / ask depth) → stop routing
      → lead finalizes from the compact rolling summary + existing evidence
      → group parent + member children are visible in GET /api/runs/:id
      → the parent's rolling summary + token total are persisted for the next follow-up
```

`POST /api/chat` refuses a group thread with **409 `group_thread`** — a group conversation is a
group run, never a chat stream. The mobile app mirrors that rule: the Conversations list and the
chat screen both route a group thread to the group screen.

---

## 16.9 Work Task / Background Run / Workspace Review (current backend slices)

```
User/Agent starts durable work
      → start_background_run (model tool) OR routine tick / POST /api/agents/run path
      → create/reuse work_task (idempotency key) + create agent_run(work_task_id,...)
      → inngest.send(agent/run.requested)
      → executeRun() dispatches by run kind (group/group-member/supervisor/agent)
      → run transitions reconcile to work_task status (best-effort)

Background status
      → get_task_status / list_background_tasks read caller-owned run/task rows

Workspace (when WORKSPACE_BACKEND=supabase)
      → ws_write/ws_read/ws_list operate on server-resolved temp run root
      → run end: temp files → pending_review; emit Review Files batch (`workspace_keep_file`)
      → user decides via POST /api/approvals/batch/:batchId
      → keep copies temp→artifacts + verifies hash/size; discard removes temp
      → GET /api/workspace/files lists caller files; GET /api/workspace/files/:id/content reads text; DELETE /api/workspace/files/:id discards

Approval resume
      → POST /api/approvals/:id (single) or /api/approvals/batch/:batchId (batch)
      → emit approval/decided
      → Inngest resumes only the affected run kind (supervisor/group-member/agent)

Bot read surfaces
      → GET /api/agents/:id/overview (in-flight/recent work, produced files, needs attention)
      → GET /api/work-tasks/:id (task + source thread + runs/currentRunId)
      → GET /api/approvals/inbox (pending single/batch approvals, soonest expiry first)
```

## 17. Configuration & Environment

### Required Vercel Env Vars

| Variable | Purpose |
|----------|---------|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Database & auth |
| `DATABASE_URL` | Postgres pooler URI (for LangGraph checkpointer) |
| `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY` | Inngest |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Default provider (required) |
| `GROQ_API_KEY` | Fallback provider |
| `OPENROUTER_API_KEY` | Long-tail fallback |
| `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY`, `HUGGINGFACE_API_KEY`, `COHERE_API_KEY` | Optional additional providers |
| `TAVILY_API_KEY` | Web search |
| `GITHUB_VAULT_TOKEN`, `GITHUB_VAULT_REPO` | Vault sync (e.g. `owner/repo`) |
| `GITHUB_WEBHOOK_SECRET` | HMAC verification |
| `ENCRYPTION_KEY` | 32-byte hex for AES-256-GCM (MCP credentials) |
| `TOOL_APPROVAL_SECRET` | Optional HMAC secret for signed approval-digest tokens (defaults to `ENCRYPTION_KEY` in dev) |
| `WORKSPACE_BACKEND` | `off` (default) or `supabase` to enable task workspace storage/routes/tools |
| `WORKSPACE_STORAGE_BUCKET` | Workspace bucket name (default `workspace`) |
| `WORKSPACE_MAX_FILE_BYTES`, `WORKSPACE_MAX_TASK_BYTES` | Optional workspace size caps (defaults 10 MB/file, 100 MB/task-run root) |
| `EXPO_PUBLIC_API_BASE_URL` | Mobile → API base |

### Mobile (Expo) Env

| Variable | Purpose |
|----------|---------|
| `EXPO_PUBLIC_API_BASE_URL` | API base URL |
| `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Supabase client |

---

## 18. Testing & Verification

### Unit Tests (`apps/api/lib/**/__tests__/`)
- Model resolver, fallback ordering, capability gate
- Encryption round-trip, SSRF protection, risk classification
- MCP tool namespacing, redaction, listing schema validation
- Supervisor brief normalization, cross-provider picker
- Agent schema, canvas schema
- Skills: frontmatter parse/compose round-trip (incl. list-after-empty-key fix), path detection, slugify, `narrowToolSet` (never adds), `pickAssignedSkill` guard, `skillIndexSection` (body-free)
- Productivity (Phase 9): RRULE expansion (weekly anchor keeps the time of day, EXDATEs exclude one occurrence, explicit DTSTART wins, unparseable rule falls back), snake_case↔camelCase row/insert/update mappers, approval decision (`needsApproval`: create/list/complete never gated, delete always gated, edit gated only for user-created items, unknown target gated), reminder scheduling (`computeDueReminders`)
- Routines (Phase 10): timezone-aware wall-clock math (`zonedTimeToUtc` across a DST transition), `computeNextRuns` (weekly/daily/monthly/one-shot, strictly after the reference instant), RRULE derivation, schedule labels, trigger-message detection, schedule normalisation (one-shot derives its wall clock from `run_at`)
- Groups (Phase 11): membership and `@agent` resolution, max-hop/A→B→A→B/token-budget/nested-ask guards, private-context stripping and note/memory-tool filtering, non-private consult privacy, the private-caller → non-private-target boundary, group-tool protection across rounds and skill narrowing, shared schemas (including the 12-member cap), and rolling-summary compaction

### Contract Tests (Manual, Consumes Quota)
- One tool-call prompt per registry model
- One structured-output prompt per registry model
- One image prompt per vision-capable model

### Integration Tests
- Graph with mocked LLM/tools
- Approval resume flow
- Vault sync on fixture repo

### Security Tests
- Prompt injection fixtures (malicious page/tool result must not trigger tools)
- RLS tests with second user

### Manual Verification Scripts (`apps/api/scripts/`)
- `check-providers.ts` — runs same prompt on each provider, forces 429 on primary
- `check-skills.ts` — skills E2E: index body-free, assignment guard, chat prompt index, real run follows loaded skill + narrowing timeline event (consumes quota)
- `check-tasks.ts` — productivity E2E: task/list CRUD + soft delete, agent tools (`create_task`/`list_tasks`/`create_event`/`list_events`), recurring expansion, approval gate matrix, reminder claim-once, notes write/delete, HTTP route checks (Phase 9)
- `check-routines.ts` — routines E2E: agent tool proposes a draft with a structured schedule, the preview lands at 09:00 IST, the tick fires a due routine exactly once, an overlapping run is skipped, a missed occurrence is never backfilled, a one-shot completes, the approval gate covers `delete_routine`, HTTP route checks (Phase 10)
- `check-routine-chat.ts` — the chat-first flow: the model calls `create_routine` and the stream carries a `data-routine-proposal` part with the right schedule (Phase 10, consumes quota)
- `check-groups.ts` — groups E2E: CRUD, transactional lead/membership replacement, durable group-thread creation, group run entry and the `run_id`-linked user message, the chat route's 409 `group_thread` refusal, the 400 for a mixed group/agent body, the 409 for a concurrent parent and for a sleeping member, the 409 delete guard, a deterministic member child turn with its `{from,to,task}` handoff, RLS visibility, and a cancel-then-delete cleanup that verifies zero remaining rows including the group and its membership (Phase 11)
- `check-groups-live.ts` — the live Phase 11 acceptance: a real three-member group completes the task through **≥2 visible handoffs**, the markers name the next member, the group chat shows them, and the lead publishes a final answer (Phase 11, **consumes provider quota**)
- `check-deployed.ts` — the Phase 9 + Phase 10 + Phase 11 route checks against a **deployed** API (`npx tsx --env-file=.env.local scripts/check-deployed.ts [base-url]`), so a deploy can be verified without touching the app
- `check-supervisor.mjs` — 11 supervisor E2E checks *(claimed; not present in repo)*
- `check-agent-crud.mjs`, `check-agent-avatars.mjs`, `check-chat-route.mjs`, etc. *(claimed; not present in repo)*

---

## 19. Development Workflow

### Phase Order (IMPLEMENTATION_PLAN.md)

| Phase | Focus | Done When |
|-------|-------|-----------|
| 0 | Setup (monorepo, Supabase, Vercel, Inngest, shadcn/ui) | Signed-in Expo calls `/api/health` |
| 0.5 | LLM Provider Layer | Same prompt runs on Google/Groq/OpenRouter; forced 429 falls through |
| 1 | Chat | Multi-turn chat with images streams on real phone |
| 2 | Search + Notes + Memory | Agent cites old note + recalls preference in new thread |
| 3 | Agent Graph | 5-min research task runs after closing app, posts result |
| 4 | Approvals | Deny re-plans, approve proceeds, expiry works |
| 5 | Canvas | "Make dashboard of X" yields native refreshable canvas |
| 5.1 | Provider Dashboard + Task Model Chooser | Dashboard refreshes catalogs; toggle changes mobile models |
| 6 | MCP Store | Add server in ≤3 taps, use tool in next run |
| 7 | Multi-Agent | Supervisor delegates to 2+ agents, merges cross-checked results |
| 8 | Skills | An assigned skill loads on demand and can only narrow the tool set |
| 9 | Productivity | Tasks, calendar, note editing, reminders; agent adds tasks/events; user-created items protected by approvals |
| 10 | Routines | "every Monday at 9 do X" yields a proposal card with correct IST dates; the result posts back into the same chat; 3 failures auto-pause |
| 11 | Agent Groups | A 3-agent group completes ≥2 visible handoffs; guards stop ping-pong; non-private targets receive no private context |

**Rule:** Work one phase at a time. Don't start next until current phase confirmed.

---

## 20. Extension Points

| Want to add... | Where to start |
|----------------|----------------|
| **New model provider** | 1. Add to `PROVIDER_ENV_KEYS` in `resolver.ts`<br>2. Add SDK import & case in `providerInstances()`<br>3. Add entries to `MODEL_REGISTRY` with capabilities<br>4. Add env var to Vercel |
| **New built-in tool** | 1. Add declaration to `declarations` in `tools.ts`<br>2. Add case in `executeToolCall`<br>3. Add to `SENSITIVE_TOOLS` if needs approval<br>4. Add to `CORE_TOOLS` if should persist in late rounds |
| **New MCP server type** | 1. Add provider in `mcp/providers/` implementing `execute()`<br>2. Add case in `tools-loader.ts` runtime `execute()`<br>3. Seed `mcp_servers` with new `provider` value |
| **New Canvas component** | 1. Add to `CanvasSpec` schema in `packages/shared/src/canvas.ts`<br>2. Add renderer in `apps/mobile/src/components/canvas/`<br>3. Add to `validateCanvasSpec()` allowed types |
| **New memory kind** | 1. Add to `kind` enum in `memories` table & `MemorySchema`<br>2. Update extraction prompt in `extract.ts` |
| **New approval type** | 1. Add tool to `SENSITIVE_TOOLS` or MCP tool `requires_approval`<br>2. Approval UI already generic (shows tool, args, reason) |
| **A new scheduled job** | 1. Add a table + a `lib/<job>/` module (pure logic + store)<br>2. Add one cron in `lib/inngest/functions.ts` (never one cron per item)<br>3. Make the occurrence idempotent with a unique key |

---

## 21. Common Debugging

| Symptom | Check |
|---------|-------|
| Chat returns "provider_not_configured" | Verify API key in Vercel env; `providersWithKeys()` |
| Agent run stuck at `awaiting_approval` | Check `approvals` table; Inngest `approval/decided` event delivered? |
| MCP tools not appearing | `user_mcp_connections.status = "connected"`? `agent_mcp_servers.enabled = true`? Server `enabled = true`? Tool `enabled = true`? |
| Fallback not working | `withFallback` logs attempts; check `provider_usage` for `skipped` reasons |
| Canvas not refreshing | `dataSources` in spec valid? `POST /api/canvases/:id/refresh` works? Cron registered? |
| App shows a JSON parse error | The API returned a non-JSON body — usually Vercel's HTML 404 for a route missing from the deployed build. Redeploy the API (`check-deployed.ts` verifies it). |
| Every API call returns 401 | The stored access token expired — the app refreshes and retries automatically now; if it persists, sign out and back in. |
| Reminder push not arriving | Device registered in `push_tokens`? `EXPO_PUBLIC_EAS_PROJECT_ID` set? `reminder_log` row exists (claimed)? `reminder/tick` cron running? Remote push needs a **dev build** (not Expo Go on Android) |
| Recurring event shows the wrong time | The rule must be anchored to the item's `starts_at` (DTSTART) — `expandStarts` in `lib/recurrence.ts` |
| A routine fires at the wrong hour | The schedule's `time` is the user's **local** wall clock — check `routines.tz` and that the client sent its device timezone (`tz` in the chat body). `rrule@2.8` ignores `tzid` for `BYHOUR`, so the occurrences are computed by `lib/routines/schedule.ts`, not by the library. |
| A routine never fires | `routines.status='active'`? `next_run_at` in the past? Is the `routine/tick` cron deployed in Inngest? Did the run fail 3 times (auto-paused)? Check `agent_runs` for the routine. |
| A group never hands off | Is the target in `group_members`? Did the member call `handoff_to` (not `ask_agent`)? Check the parent `group_context`, hop count, ping-pong history, token budget, and child run result. |
| A group member receives private context | Check the target model's `privateOk` flag and the persisted group privacy policy; non-private targets must have no prior summary and no note/memory tools. A private-capable member handing work to a non-private member is refused outright — check the caller's own `privateOk`. |
| A group run returns 409 | Either a member is asleep, or a parent run for that group is still in flight (`agent_runs.group_id` + `parent_run_id is null` + an active status). Cancel the old run first. |
| The chat screen opens a group conversation | A group thread is routed to the group screen by the Conversations list and by the chat screen's own redirect; the API answers 409 `group_thread` if a client posts to `/api/chat` with a group thread. |
| Group routes return 404 after deploy | The deployed build predates Phase 11; redeploy the API, then rerun `check-deployed.ts`. |
| Memory not retrieved | Model `privateOk = true`? `searchMemories` returning results? |
| Supabase paused | Keepalive cron running? `SELECT 1` from Vercel? |

---

## 22. File Map (Key Implementation Files)

```
apps/api/lib/
├── agent/
│   ├── graph.ts           # Single-agent LangGraph (plan→act→gate→exec→observe→correct→finalize)
│   ├── supervisor.ts      # Supervisor graph (delegate→fan_out→verify→merge; unchanged by groups)
│   ├── group.ts           # Group graph (route→agent_turn→route→finalize) + child-turn orchestration
│   ├── state.ts           # AgentState, AgentFinding types
│   ├── runs.ts            # CRUD for agent_runs, run_events
│   ├── checkpointer.ts    # Postgres checkpointer (LangGraph)
│   └── execute.ts         # runAgent, runSupervisor, runGroup/execute dispatch
├── models/
│   ├── registry.ts        # MODEL_REGISTRY, DEFAULT_MODEL_ID, FALLBACK_ORDER
│   ├── resolver.ts        # getModel(), resolveModel(), providerInstances()
│   ├── fallback.ts        # withFallback(), classifyError()
│   ├── capability.ts      # assertCapabilities()
│   ├── generate.ts        # generateTextWithFallback, generateObjectWithFallback
│   ├── usage.ts           # recordUsage() → provider_usage
│   ├── embeddings.ts      # Fixed embedding model
│   └── catalog.ts         # primeMobileModel(), defaultMobileModel()
├── mcp/
│   ├── registry.ts        # Catalog CRUD, toPublicServer, connectionStateByServer
│   ├── connections.ts     # OAuth/API key flows, encrypt/decrypt credentials
│   ├── tools-loader.ts    # loadMcpToolsForRun(), namespacing, runtime build
│   ├── providers/
│   │   ├── direct-remote.ts
│   │   └── composio.ts
│   └── security/          # redact-secrets, validate-endpoint
├── chat/
│   ├── stream.ts          # createChatStream (AI SDK streamText + tools)
│   ├── persist.ts         # Thread/message CRUD
│   ├── system-prompt.ts   # buildSystemPrompt (memories + notes)
│   └── attachments.ts     # Load/process uploads
├── knowledge/
│   └── search.ts          # searchNotes, searchMemories, upsertMemories, vault sync
├── skills/
│   ├── load.ts            # listSkillsForAgent, pickAssignedSkill, loadSkillBody, narrowToolSet, buildSkillTools, skillIndexSection, API helpers (rowToSkill, setAgentSkills)
│   ├── sync.ts            # parseSkillFile, composeSkillFile, upsertSkillIndex, removeMissingSkills, slugifyName
│   └── index.ts           # re-exports
├── groups/
│   ├── store.ts           # Owned-group CRUD, membership, group/runtime loading, public mappers
│   ├── privacy.ts         # Target-model privacy policy + note/memory tool filtering
│   ├── tools.ts           # handoff_to, ask_agent, post_to_group runtime tools
│   └── types.ts           # Persisted group context and handoff marker types
├── approvals.ts           # SENSITIVE_TOOLS, CONDITIONAL_APPROVAL_TOOLS, needsApproval, create/get/decide/expire approvals
├── canvases.ts            # CRUD, validateCanvasSpec, refresh
├── productivity.ts        # task/event row↔API mappers (rowToTask, taskInsert, eventUpdate, …)
├── recurrence.ts          # buildRRuleSet, expandStarts (RRULE expansion, DTSTART-anchored)
├── reminders.ts           # computeDueReminders, runReminderTick, claim/release reminders
├── routines/
│   ├── schedule.ts        # timezone-aware wall-clock math, computeNextRuns, RRULE derivation, schedule labels
│   ├── store.ts           # routine CRUD, activation, due-routine query, run history
│   ├── tools.ts           # buildRoutineTools (chat) + runRoutineTool (graph), schedule normalisation
│   └── scheduler.ts       # runRoutineTick, fireRoutine, runRoutineNow, handleRoutineOutcome
├── push.ts                # sendPush — Expo Push Service REST client
├── inngest/
│   ├── client.ts          # inngest client
│   ├── events.ts          # Event definitions (chatCompleted, agentRunRequested, ...)
│   └── functions.ts       # All Inngest function handlers
├── tools/
│   ├── web.ts             # webSearch (Tavily), fetchPage
│   └── knowledge.ts       # buildKnowledgeTools, buildWebTools
├── vault/
│   ├── sync.ts            # syncVault: notes + skills/<slug>/SKILL.md branches
│   ├── parse.ts           # frontmatter/wikilink parsing (parseFrontmatter)
│   └── github.ts          # putVaultFile / deleteVaultFile (commit to repo)
└── supabase/
    ├── server.ts          # supabaseAdmin (service role)
    └── client.ts          # createServerClient (user JWT)

apps/api/app/api/
├── skills/route.ts            # GET (list + assignedAgentIds), POST (vault commit + index)
├── skills/[id]/route.ts       # PATCH (recompose+commit), DELETE (file then row)
├── agents/[id]/skills/route.ts  # PUT { skillIds } (replace assignment set)
├── task-lists/route.ts        # GET (list), POST (create)
├── task-lists/[id]/route.ts   # PATCH (rename/sort), DELETE (soft delete)
├── tasks/route.ts             # GET (filters), POST (create)
├── tasks/[id]/route.ts        # GET, PATCH, DELETE (soft delete)
├── events/route.ts            # GET (from/to → expanded occurrences), POST (create)
├── events/[id]/route.ts       # GET, PATCH, DELETE (soft delete)
├── push-tokens/route.ts       # POST (register/upsert), DELETE (?expoToken=)
├── notes/[path]/route.ts      # PUT (vault commit, user-initiated), DELETE (vault + index)
├── routines/route.ts          # GET (list + preview), POST (create a draft)
├── routines/[id]/route.ts     # GET, PATCH (name/prompt/schedule/status), DELETE
├── routines/[id]/activate/route.ts  # POST — confirm the proposal (the gate)
├── routines/[id]/run-now/route.ts   # POST — run it immediately (the schedule is untouched)
├── routines/[id]/runs/route.ts      # GET — the runs this routine produced
├── groups/route.ts            # GET (list), POST (create)
├── groups/[id]/route.ts       # GET (+ latest threadId), PATCH, DELETE
└── groups/[id]/members/route.ts # PUT (replace membership; lead always included)

packages/shared/src/skill.ts   # SkillFrontmatterSchema, SkillCreate/Patch, AgentSkillsPut
packages/shared/src/tasks.ts   # TaskList/Task/CalendarEvent/PushToken schemas + EventsRangeQuery
packages/shared/src/routines.ts # RoutineSchedule/Routine/RoutineCreate/Patch + RoutineRun schemas
packages/shared/src/groups.ts   # GroupCreate/Patch/Members, AgentGroup, handoff schemas
apps/api/scripts/check-skills.ts  # live skills E2E check
apps/api/scripts/check-tasks.ts   # live productivity E2E check (Phase 9)
apps/api/scripts/check-routines.ts    # live routines E2E check (Phase 10)
apps/api/scripts/check-routine-chat.ts # live chat-first proposal check (Phase 10)
apps/api/scripts/check-groups.ts       # live group/RLS/persistence check (Phase 11)
apps/api/scripts/check-deployed.ts # live productivity + routines + groups E2E against a deployed API

apps/mobile/src/lib/
├── api.ts           # apiFetch (defensive JSON parsing), ApiRequestError
├── api-session.ts   # authedFetch: proactive session refresh + 401 retry (Phase 9)
├── productivity.ts  # tasks, task lists, events, push tokens (mobile client)
├── routines.ts      # routines: list, activate, pause, resume, update, delete, run-now, runs
├── groups.ts        # groups: list/create/update/delete, membership, group chat/run entry
├── push.ts          # Expo push token registration on launch
└── dates.ts         # IST date/day helpers for the agenda views

apps/mobile/src/components/
├── routine-proposal-card.tsx # the confirmation card (name, schedule, next runs, Confirm)
├── routine-sheet.tsx         # the routine list + detail sheets (pause/resume/edit/run-now/runs)
├── group-editor.tsx          # Group create/edit form (members, lead, mode, hop cap)
└── group-message-bubble.tsx  # Group avatars, handoff chip, child-run link

apps/mobile/src/app/groups/ # Groups list, group editor, group chat
```

---

*Generated from live codebase audit (2026-11-20; updated 2026-11-21 for Phase 8 — Skills, Phase 9 — Tasks, Calendar, Notes editing, reminders, Phase 10 — Routines, and Phase 11 — Agent Groups & Handoff). Phases 0–11 are implemented; Phase 11's live ≥2-handoff model acceptance remains pending provider quota, and the deployed API still requires the Phase 11 redeploy. This document reflects the actual implementation, not just the spec.*
