# Phase 1 — Execution flows

Mermaid sequence diagrams. Flows (a) and (d) show the **proposed** Phase 3 behavior (work tasks, ceiling, revision) with the existing machinery they run on; (b) and (c) trace today's verified source paths with the Phase 3 additions marked. Existing steps carry file references; proposed steps are marked **[P3]** / **[P4]** / **[P5]**.

## (a) Bangalore scenario — end to end

User: *"Find 20 potential website development clients in Bangalore, evaluate their businesses and prepare personalized WhatsApp messages."* (SPEC.md §21; deterministic suite per BOT_MASTER_SPEC §12 — mock model + mock tools, no live web).

```mermaid
sequenceDiagram
    participant U as User (Expo)
    participant API as POST /api/agents/run
    participant IN as Inngest agent-run
    participant SUP as Supervisor graph
    participant POL as Policy layer [P3]
    participant WT as work_tasks [P3]
    participant CH as child runs (agent graph)
    participant G as tool_gate / tool_exec
    participant AP as approvals
    participant WS as workspace bucket [P5]
    participant MSG as messages (conversation)

    U->>API: goal + supervisor agentId (+ idempotency-key)
    API->>API: createRun (unique user,idempotency_key) (0021)
    API->>IN: agent/run.requested
    IN->>SUP: executeRun → selectRunDispatch → runSupervisor

    Note over SUP: delegate node (supervisor.ts:211) — the ONLY delegation path (ADR §1)
    SUP->>SUP: roster-aware specialist pool (ADR §5); stages[] from the brief (ADR §2)
    SUP->>SUP: normalizeBriefs ≤4 briefs per wave (parallel limit, not a total)
    SUP->>POL: [P3] compute ceiling: child ∩ parent ∩ brief.allowed_tools
    POL-->>SUP: effective tool set (stored in brief)

    Note over SUP: fan_out node (supervisor.ts:259) — stage by stage
    rect rgb(238,238,238)
    Note over SUP: stage 0 — Research + Website Analysis (parallel)
    loop wave of ≤4 children (max_parallel_children)
        SUP->>WT: [P3] insert child work_task (parent_task_id, root_task_id, stage=0, brief, ceiling)
        SUP->>CH: createRun parent_run_id=supervisorRun, work_task_id [P3]
        CH->>CH: runAgent: act_llm → tool_gate → tool_exec (rounds 0..3, steps ≤10)
        CH->>G: declaration → gate → exec (never bypassed)
        G->>AP: [P3] needs approval? findLatestApproval(run,tool,args_digest)
        alt sensitive call, unattended child
            AP-->>G: per brief mode: deny / queue→gate
        else approved
            G->>WS: [P5] ws_write(".temp/{user}/{root}/…") registered row
        end
        CH-->>SUP: structured result (ChildOutcome, supervisor.ts:344)
    end
    end
    Note over SUP: stage 1 — Outreach (starts only when every stage-0 child is terminal)
    SUP->>WT: [P3] child brief carries stage-0 results (summaries, not transcripts)
    SUP->>CH: createRun (stage=1) — 20 businesses → batched: b=2, 10 children, 3 waves (ADR §4)
    CH-->>SUP: 2 personalized WhatsApp drafts per child (per-item array)

    Note over SUP: verify node — cross-provider check (supervisor.ts:390). Verification is the NODE, not a specialist (ADR §3)
    SUP->>SUP: independent verifier rejects unsupported claims
    Note over SUP: merge node (supervisor.ts:437)
    SUP->>WT: [P3] aggregate: children completed + verification passed?
    WT-->>SUP: ok
    SUP->>SUP: result written to agent_runs.result
    SUP->>MSG: [P3] task-complete part {work_task_id, run_id, agent_id, conversation_id}
    SUP->>WS: [P5] run-end: one Review Files approval (edits = per-file keep/discard)
    SUP-->>IN: succeeded → persistRunTranscript (idempotent) → notifyRunOutcome
    IN-->>U: push + card: "<Bot> completed your task" [Open chat]
```

Notes:
- **Specialists: Research, Website Analysis, Outreach** (3 briefs ≤ the 4-brief parallel limit). **Verification is the `verify` node**, not a fourth specialist (ADR §3): a specialist placed in `fan_out` runs *in parallel* with its siblings and only sees its own brief, so it cannot verify outputs that do not exist yet — and the existing node already uses a cross-provider model (`supervisor.ts:390-434`). *Spec wording to amend (needs approval):* BOT_MASTER_SPEC §12 line 136 lists "Verification" among the suite's runs — proposed reading: that is the `verify` step, and the line should say "…primary plus Research, Website Analysis, Outreach, with the independent verify step".*
- **Dependent stages:** stage 1 (Outreach) starts only after every stage-0 child is terminal; stage-0 results reach stage-1 briefs as structured summaries, never full transcripts (ADR §2).
- **Sizing for 20 businesses:** per-item would be 20 × 2 stages = 40 children > `max_children_per_task` 25, so children are **batched** (`b = 2`) → 20 children total, ≤ 4 per wave (3 waves per stage); each child returns a per-item array, so personalization is preserved (ADR §4).
- Outreach **produces drafts only**; any send tool is `SENSITIVE_TOOLS`-gated (`approvals.ts:15-20`) → approval pause (flow c).
- Website Analysis with no browser backend offers only `fetch_page` (spec §12) — backend unset ⇒ tool not offered (spec §0.5).

## (b) Routine-triggered run

```mermaid
sequenceDiagram
    participant CRON as Inngest cron * * * * *
    participant TICK as routine-tick (functions.ts:420)
    participant SCH as fireRoutine (scheduler.ts:116)
    participant DB as agent_runs / routines
    participant IN as Inngest agent-run
    participant EX as executeRun
    participant G as tool_gate
    participant WT as work_tasks [P4]
    participant MSG as routine thread

    CRON->>TICK: tick
    TICK->>SCH: runRoutineTick() — due routines only (store.ts:236)
    SCH->>SCH: hasLiveRun? LIVE=[queued,running,awaiting_approval] (scheduler.ts:33)
    alt previous run still live
        SCH->>MSG: "Skipped … previous one is still going" (scheduler.ts:127)
    else due
        SCH->>DB: insert run (routine_id, scheduled_for) — unique index is the idempotency anchor (0017:82)
        DB-->>SCH: 23505 → skipped (exactly-once)
        SCH->>WT: [P4] insert work_task (routine_id, objective=routine.prompt)
        SCH->>DB: advance next_run_at from scheduled instant (never backfill)
        SCH->>MSG: user-role trigger message + routine-trigger part
        SCH->>IN: agent/run.requested {approvalMode: deny | gate} (scheduler.ts:197-209)
        IN->>EX: executeRun
        Note over EX: resume path re-reads routine.approval_mode (execute.ts:110-122)
        EX->>G: sensitive call
        alt approval_mode = deny
            G->>G: auto-deny, run continues (graph.ts:480-495)
        else approval_mode = queue (maps to gate, scheduler.ts:208)
            G->>DB: status=awaiting_approval, interrupt (graph.ts:511-532)
            Note over DB: run PARKS — occurrence counted live,<br/>later fires skip until decided or 24h TTL→deny
        end
        EX-->>IN: result
        IN->>SCH: handleRoutineOutcome (success/failure streak, auto-pause @3)
        SCH->>MSG: result posted in thread
        SCH->>IN: chat/completed → memory extraction (scheduler.ts:338)
    end
```

⚠ The `queue → gate` parking in the boxed branch is gap 6 / risk R-3: spec §8 says *nothing blocks on a human* in `queue` mode. **Resolution needed (Q3)** before Phase 4 exit.

## (c) Approval pause and resume

```mermaid
sequenceDiagram
    participant G as tool_gate (graph.ts:468)
    participant DB as approvals / agent_runs
    participant LG as LangGraph interrupt
    participant U as User (Expo)
    participant API as POST /api/approvals/:id
    participant IN as Inngest approval-resume
    participant R as resumeAgentRun

    G->>G: requiresApproval(tool,args) || mcp.requiresApproval (graph.ts:476-478)
    G->>DB: findLatest(run, tool, args_digest) [P3] — legacy (run,tool) while digest NULL (approvals.ts:176-189)
    alt no row yet
        G->>DB: createApproval {args, args_digest, reason, expires_at=+24h} (approvals.ts:76)
        G->>DB: run status = awaiting_approval (graph.ts:529)
        G->>LG: void interrupt({approvalId, tool}) (graph.ts:532)
        LG-->>G: park — graph state persisted by Postgres checkpointer
    end
    Note over G: INVOKE RESUMES HERE ONLY AFTER DECISION

    U->>API: { decision: "approve" | "deny" } (+ edits [P5])
    API->>DB: decideApproval — expired-at-decision stored as expired (approvals.ts:195)
    API->>IN: approval/decided {runId, userId} (approvals route:37)
    IN->>R: resumeAgentRun (functions.ts:171-188)
    R->>R: beginResume: paused → running; if pending approvals remain → restore awaiting_approval, DO NOT invoke (execute.ts:95-108)
    R->>G: graph continues at tool_gate — re-reads the DB ROW, not the resume value (graph.ts:465-467,512)
    alt status = approved
        G->>G: call proceeds to tool_exec
    else denied / expired
        G->>G: toolLog "DENIED — do not retry", re-plan (graph.ts:551-558)
    end
    IN->>IN: persistRunTranscript (idempotent) + notifyRunOutcome
    IN->>IN: if member child finished → resume group parent (functions.ts:210-215)
```

Key properties preserved: the **row** is authoritative; expired pending = deny (`graph.ts:537-544`); a run parked on approvals is never graph-resumed with `invoke(null)` (`execute.ts:95-108`).

## (d) Child task failure and revision

```mermaid
sequenceDiagram
    participant SUP as Supervisor/lead
    participant POL as Policy layer [P3]
    participant WT as work_tasks [P3]
    participant C as child run (agent graph)
    participant DB as agent_runs / run_events
    participant MSG as conversation

    SUP->>POL: [P3] ceiling for child B on task T (attempt n)
    SUP->>WT: [P3] task T status=running (first attempt creates it)
    SUP->>C: createRun parent_run_id, work_task_id=T
    C->>DB: run_events: node/tool timeline (0005:24)
    C-->>SUP: status=failed (error on run row; ChildOutcome, supervisor.ts:360-366)

    alt revisions remain (revision_count < max_revisions_per_task)
        SUP->>WT: [P3] request revision: same task T, revision_count++
        Note over WT: T keeps objective/brief/plan;<br/>a NEW run = a NEW attempt, not a new task
        SUP->>C: createRun work_task_id=T (new run; idempotency key per attempt)
        C-->>SUP: status=succeeded, structured result
        SUP->>SUP: verify (cross-provider, supervisor.ts:390)
        SUP->>WT: T status=completed, result={summary, child_task_ids, verification}
        WT->>MSG: task-complete part → "<Bot> completed your task"
    else revisions exhausted
        SUP->>WT: T status=failed, result carries per-child outcomes
        WT->>MSG: task-complete part with failure summary (UI shows failed state)
        Note over SUP: merge never invents findings for failed children<br/>(supervisor.ts:455-459 "Do not invent their findings")
    end

    Note over SUP: parent lead does NOT mark its own task completed<br/>until children completed AND verification passes (spec §4)
```

Pause interaction: a child that pauses (`RunPausedError`, `supervisor.ts:382`) pauses the parent too; resume re-enters `fan_out`, which **reuses** existing children by index (`supervisor.ts:264-313`) — revisions therefore never duplicate children on retry.
