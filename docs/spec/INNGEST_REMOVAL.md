# Inngest Removal Specification

This document maps every Inngest usage in the codebase to document the migration from Inngest to a self-hosted, Postgres-driven, time-aware worker.

## Send Call Sites (13 locations)

| # | File | Line | Event Type | Payload | Purpose |
|---|------|------|------------|---------|---------|
| 1 | `apps/api/lib/dashboards.ts` | 577-583 | `dashboardRefreshRequested` | `{ userId, dashboardId, refreshRunId }` | Trigger dashboard refresh job |
| 2 | `apps/api/lib/agent/background-runs.ts` | 144 | `agentRunRequested` | `{ runId, userId, goal, ... }` via `defaultSend()` | Enqueue agent run job |
| 3 | `apps/api/lib/agent/sleep.ts` | 103 | `runResumed` | `{ runId, userId }` | Resume suspended run |
| 4 | `apps/api/lib/agent/batch-sweep.ts` | 105-119 | `approvalDecided` | `{ approvalId, decision, comment }` | Resume agent after approval |
| 5 | `apps/api/lib/routines/scheduler.ts` | 230 | `agentRunRequested` | `{ runId, userId, goal, ... }` via `defaultSend()` | Schedule routine execution |
| 6 | `apps/api/app/api/agents/run/route.ts` | 94, 337, 493 | `agentRunRequested` | Event from client or inline mode | Dispatch agent run via API |
| 7 | `apps/api/app/api/runs/[id]/resume/route.ts` | 35 | `runResumed` | `{ runId, userId }` | Resume run from API |
| 8 | `apps/api/app/api/approvals/[id]/route.ts` | 52-59 | `approvalDecided` | `{ approvalId, decision, comment }` | Handle single approval decision |
| 9 | `apps/api/app/api/approvals/batch/[batchId]/route.ts` | 154 | `approvalDecided` | `{ approvalId, decision, comment }` | Handle batch approval decision |
| 10 | `apps/api/app/api/chat/route.ts` | 370-376 | `chatCompleted` | `{ userId, threadId, messageId }` | Post-chat agent processing |
| 11 | `apps/api/app/api/notes/sync/route.ts` | 38 | `vaultChanged` | `{ userId }` | Trigger vault sync |
| 12 | `apps/api/app/api/webhooks/github/route.ts` | 75 | `vaultChanged` | `{ userId, ref }` | GitHub webhook handler |
| 13 | `apps/api/lib/routines/scheduler.ts` | 239 | `chatCompleted` | `{ threadId, userId, messageId }` | Memory extraction trigger |
| 14 | `apps/api/lib/routines/scheduler.ts` | 615 | `chatCompleted` | `{ threadId, userId, messageId }` | Memory extraction (in handleRoutineOutcome) |

## Event Type Definitions (8 types)

| Event Type | Definition File | Line | Schema | Used in Send Calls |
|------------|-----------------|------|--------|-------------------|
| `agentRunRequested` | `inngest/events.ts` | v4 | `{ runId, userId, goal, threadId?, groupId?, preferredModel?, tz?, agentId?, routineId?, approvalMode? }` | Yes (lines 5, 6) |
| `approvalDecided` | `inngest/events.ts` | v4 | `{ approvalId, runId, userId, decision }` | Yes (lines 4, 8, 9) |
| `runResumed` | `inngest/events.ts` | v4 | `{ runId, userId }` | Yes (lines 7, 11) |
| `chatCompleted` | `inngest/events.ts` | v4 | `{ userId, threadId, messageId }` | Yes (lines 10, 13, 14) |
| `vaultChanged` | `inngest/events.ts` | v4 | `{ userId, ref? }` | Yes (lines 11, 12) |
| `dashboardRefreshRequested` | `inngest/events.ts` | v4 | `{ userId, dashboardId, refreshRunId }` | Yes (line 1) |
| `canvasRefreshRequested` | `inngest/events.ts` | v4 | `Not found in send calls` - defined but not used | No |
| `documentUploaded` | `inngest/events.ts` | v4 | `Not found in send calls` - defined but not used | No |
| `monitorTick` | `inngest/events.ts` | v4 | `Not found in send calls` - defined but not used | No |

## Function Definitions (12 functions)

| # | Function | Trigger | Cron | Purpose |
|---|----------|---------|------|---------|
| 1 | `keepalive` | Event | n/a | Health check for worker |
| 2 | `chatCompletedFunction` | Event | n/a | Process completed chat interactions → `extractMemories()` |
| 3 | `vaultChangedFunction` | Event | n/a | Sync vault after changes → `syncVault()` |
| 4 | `agentRunFunction` | Event | n/a | Execute agent run → `executeRun()` |
| 5 | `approvalResumeFunction` | Event | n/a | Resume after approval decision → `resumeAfterApproval()` |
| 6 | `runResumeFunction` | Event | n/a | Resume suspended run → `resumeExecution()` |
| 7 | `canvasRefreshFunction` | Cron | `10 6 * * *` | Refresh canvas dashboards |
| 8 | `mcpSyncFunction` | Cron | `30 4 * * *` | Sync MCP servers |
| 9 | `reminderTickFunction` | Cron | `*/1 * * * *` | Send due reminders → `runReminderTick()` |
| 10 | `routineTickFunction` | Cron | `*/1 * * * *` | Schedule routine executions → `runRoutineTick()` |
| 11 | `approvalSweepFunction` | Cron | `*/5 * * * *` | Sweep expired approvals → `expireStaleApprovals()` |
| 12 | `dashboardRefreshFunction` | Event | n/a | Refresh dashboard widgets (triggered by `enqueueDashboardRefresh()`) |

## Function Implementation Patterns

All functions follow this pattern:

```typescript
export const XFunction = createFunction({
  name: "X",
  key: "X",
  events: [ eventType "type.name" ],
},
cron: "*/5 * * * *", // optional for scheduled
() => {
  return step.run("description", async () => {
    // implementation with retries
  });
});
```

### Retry Patterns:
- `step.run()` wrappers for durability
- Retry counts: 0-3 depending on criticality
- Some functions have concurrency limits

## Migration Strategy

### New Jobs Table Schema

**Migration file:** `db/migrations/0036_worker_jobs.sql`

```sql
create table jobs (
  id uuid primary key default gen_random_uuid(),
  type text not null check (type in (
    'agent_run',           -- Execute agent run (agentRunRequested event)
    'approval_resume',     -- Resume after approval (approvalDecided event)
    'run_resume',          -- Resume suspended run (runResumed event)
    'chat_completed',      -- Post-chat processing (chatCompleted event)
    'vault_changed',       -- Vault sync trigger (vaultChanged event)
    'dashboard_refresh',   -- Dashboard widget refresh (dashboardRefreshRequested event)
    'routine_tick',        -- Routine scheduling (routineTick cron)
    'reminder_tick',       -- Reminder delivery (reminderTick cron)
    'approval_sweep'       -- Expired approval sweep (approvalSweep cron)
  )),
  payload jsonb not null default '{}'::jsonb,
  user_id uuid references auth.users(id) on delete cascade,
  status text not null default 'pending' 
    check (status in ('pending', 'running', 'completed', 'failed', 'cancelled')),
  run_at timestamptz not null,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  attempt_count int not null default 0,
  max_attempts int not null default 3,
  last_error text,
  -- Idempotency key for deduplication; unique constraint enforces single execution
  unique_key text unique,
  -- Last job's run_at + interval for worker sleep calculation
  next_wake_at timestamptz,
  -- Reference to the run if this job was triggered by one
  run_id uuid references agent_runs(id) on delete set null
);

-- Index for worker efficiency: drain due jobs by status
create index idx_jobs_status_run_at on jobs (status, run_at);

-- Index for worker to sleep until nextWakeAt
create index idx_jobs_next_wake_at on jobs (next_wake_at);

-- Index for job type lookups
create index idx_jobs_type_status_run_at on jobs (type, status, run_at);

-- Index for run lookup (cancel all jobs for a run)
create index idx_jobs_run_id on jobs (run_id) where run_id is not null;

-- Index for user-specific job queries
create index idx_jobs_user_status on jobs (user_id, status);

-- Index for idempotency
create index idx_jobs_unique_key on jobs (unique_key);
```

**Worker process:** `apps/api/lib/worker.ts` (to be created)
- LISTENs on `jobs_wake` notifications from triggers (or falls back to 60s polling)
- Dispatches to handler functions based on job `type`
- Calculates `next_wake_at` from remaining pending jobs for sleep optimization

### Worker Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Self-Hosted Worker                       │
├─────────────────────────────────────────────────────────────┤
│  1. Drain due jobs (status='pending' AND run_at <= now)     │
│  2. Claim job (UPDATE SET status='running' WHERE...)       │
│  3. Execute job handler based on type                      │
│  4. Update job status, record result or error              │
│  5. Calculate nextWakeAt from remaining jobs                 │
│  6. Sleep until nextWakeAt OR 60s for safety               │
└─────────────────────────────────────────────────────────────┘
```

### Event Type to Job Type Mapping

| Inngest Event | Job Type | Handler | Source File |
|--------------|----------|---------|-------------|
| `agentRunRequested` | `agent_run` | `resumeExecution()` | `apps/api/lib/agent/execute.ts` |
| `approvalDecided` | `approval_resume` | `resumeAfterApproval()` | `apps/api/lib/agent/execute.ts` |
| `runResumed` | `run_resume` | `resumeExecution()` | `apps/api/lib/agent/execute.ts` |
| `chatCompleted` | `chat_completed` | Memory extraction handler | `apps/api/app/api/chat/route.ts` |
| `vaultChanged` | `vault_changed` | Vault sync handler | `apps/api/app/api/notes/sync/route.ts`, `apps/api/app/api/webhooks/github/route.ts` |
| `dashboardRefreshRequested` | `dashboard_refresh` | `enqueueDashboardRefresh()` | `apps/api/lib/dashboards.ts` |
| `routineTick` | `routine_tick` | `runRoutineTick()` | `apps/api/lib/routines/scheduler.ts` |
| `reminderTick` | `reminder_tick` | `runReminderTick()` | `apps/api/lib/reminders.ts` |
| `approvalSweep` | `approval_sweep` | `runApprovalSweep()` | `apps/api/lib/agent/batch-sweep.ts` |

### Handler Location Details

**agent_run, approval_resume, run_resume jobs:**
- All handled by `executeAndResume()` pattern in `apps/api/lib/agent/execute.ts`
- Uses `executeAgentRun()`, `resumeExecution()`, `resumeAfterApproval()` functions
- These are pure server-side functions (no Next.js-specific imports)

**reminder_tick job:**
- Already has `runReminderTick()` function in `apps/api/lib/reminders.ts`
- Calls `computeDueReminders()`, sends pushes via `sendPush()`
- Worker should call this function directly

**routine_tick job:**
- Already has job conversion logic in `apps/api/lib/routines/scheduler.ts`
- Converts to database inserts for agent runs
- Worker should call the core scheduling logic directly

**approval_sweep job:**
- Has `runApprovalSweep()` function in `apps/api/lib/agent/batch-sweep.ts`
- Uses dependency injection for `send` function (to be replaced with direct call)
- Worker should call this function directly

**dashboard_refresh job:**
- Uses `enqueueDashboardRefresh()` which creates `dashboard_refresh_runs` record
- Need to create `processDashboardRefresh(refreshRunId)` handler
- Should refresh all widgets and update the run status

**chat_completed job:**
- Memory extraction in `apps/api/lib/routines/scheduler.ts` `handleRoutineOutcome()`
- Worker calls extracted memory storage functions directly

**vault_changed job:**
- Sync vault in `apps/api/app/api/notes/sync/route.ts`
- Worker calls vault sync and chunk/embedding update directly

**agent_run, approval_resume, run_resume jobs:**
- All handled by `executeAndResume()` pattern in `apps/api/lib/agent/execute.ts`
- Uses `executeAgentRun()`, `resumeExecution()`, `resumeAfterApproval()` functions
- These are pure server-side functions (no Next.js-specific imports)

**reminder_tick job:**
- Already has `runReminderTick()` function in `apps/api/lib/reminders.ts`
- Calls `computeDueReminders()`, sends pushes via `sendPush()`
- Worker should call this function directly

**routine_tick job:**
- Already has job conversion logic in `apps/api/lib/routines/scheduler.ts`
- Converts to database inserts for agent runs
- Worker should call the core scheduling logic directly

**approval_sweep job:**
- Already has `expireStaleApprovals()` function in `apps/api/lib/approvals.ts`
- Simple SQL update: pending → expired where expires_at < now
- Worker should call this function directly

**dashboard_refresh job:**
- Uses `enqueueDashboardRefresh()` which creates `dashboard_refresh_runs` record
- Need to create `processDashboardRefresh(refreshRunId)` handler
- Should refresh all widgets and update the run status

### Idempotency Keys

Each job type needs a unique key for idempotency:

- **agent_run**: `routine_id:scheduled_for` 
- **approval_resume**: `approval_id`
- **run_resume**: `run_id`
- **chat_completed**: `run_id:timestamp`
- **vault_changed**: `user_id:ref_hash`
- **dashboard_refresh**: `dashboard_id:refresh_run_id`
- **routine_tick**: `routine_id:scheduled_for` (same as agent_run)
- **reminder_tick**: `item_type:item_id:remind_at`

### Safety Mechanisms

1. **60s Poll Fallback**: Worker wakes every 60s even if nextWakeAt is far away
2. **Job Locking**: Status transitions prevent double-processing
3. **Unique Keys**: Database constraint prevents duplicate jobs
4. **Attempt Tracking**: Failed jobs are retried up to max attempts

## Files to Remove

- `apps/api/lib/inngest/` (entire directory)
- Inngest from `package.json` dependencies

## Files to Modify

### Event Send Sites → Job Enqueues

Replace:
```typescript
await inngest.send(eventType.create({ ... }));
```

With:
```typescript
await enqueueJob({
  type: "job_type",
  payload: { ... },
  userId: ...,
  runAt: new Date(),
  uniqueKey: "...",
});
```

### API Routes

1. `apps/api/app/api/inngest/route.ts` → Remove entirely
2. Update approval routes to call worker directly instead of via Inngest
3. Update chat route to use direct job enqueue
4. Update run/resume routes similarly

### Existing Workers (Cron-based)

These functions need to be converted to direct database operations:

1. **reminderTickFunction** → `apps/api/lib/reminders.ts` `runReminderTick()`
   - Already exists! Worker just calls this function

2. **routineTickFunction** → `apps/api/lib/routines/scheduler.ts`
   - Already exists! Converts to job enqueues

3. **approvalSweepFunction** → `apps/api/lib/approvals.ts`
   - Need to find or create sweep function

4. **dashboardRefreshFunction** → `apps/api/lib/dashboards.ts`
   - Need to create refresh job handler

## Verification Checklist

- [ ] All 12 Inngest functions mapped to job handlers
- [ ] All `inngest.send()` calls replaced with job enqueues
- [x] Jobs table migration created and applied (`db/migrations/0036_worker_jobs.sql`)
- [ ] Worker process created with NOTIFY/LISTEN
- [ ] 60s safety poll implemented
- [ ] All idempotency keys defined
- [ ] Inngest client removed from all imports
- [ ] All API routes updated to use new patterns
- [ ] Tests updated or removed
- [ ] Documentation updated