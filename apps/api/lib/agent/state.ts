import { Annotation } from "@langchain/langgraph";

import type { ProposedAction } from "@agent/shared";

import { mergeProposalState } from "@/lib/agent/proposals";
import { MAX_TARGETS_PER_RUN } from "@/lib/agent/targets";
import type { ToolCallInfo } from "@/lib/agent/tools";
import type { GroupHandoff } from "@/lib/groups/types";

/**
 * Agent graph state (plan → act ⇄ tools → observe).
 *
 * Persisted between nodes by the Postgres checkpointer, keyed by the run id —
 * so an Inngest retry resumes the run from the last completed node, and an
 * approval interrupt parks the run exactly at the tool gate.
 */
export type AgentFinding = {
  step: string;
  summary: string;
  toolCalls: number;
};

export type ObserveAction = "continue" | "revise" | "finish";

export const AgentState = Annotation.Root({
  userId: Annotation<string>,
  runId: Annotation<string>,
  goal: Annotation<string>,

  /**
   * Earlier turns of the conversation this run continues, already rendered as
   * a compact prompt block. Empty for a first turn.
   */
  threadContext: Annotation<string>({
    reducer: (_prev, next) => next ?? _prev ?? "",
    default: () => "",
  }),

  /** The research steps produced by the plan node. */
  planSteps: Annotation<string[]>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => [],
  }),
  /** Which plan step the act node executes next. */
  stepIndex: Annotation<number>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => 0,
  }),
  /** Completed act steps (the max-step guard). */
  iterations: Annotation<number>({
    reducer: (prev, next) => Math.max(prev, next ?? 0),
    default: () => 0,
  }),
  findings: Annotation<AgentFinding[]>({
    reducer: (prev, next) => [...prev, ...(next ?? [])],
    default: () => [],
  }),

  /** Tool calls awaiting the gate / execution. */
  pendingCalls: Annotation<ToolCallInfo[]>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => [],
  }),
  /** Transcript of executed tool calls and results (ReAct-style context). */
  toolLog: Annotation<string[]>({
    reducer: (prev, next) => [...prev, ...(next ?? [])],
    default: () => [],
  }),
  /** LLM round-trips within the current step (the per-step loop guard). */
  roundsThisStep: Annotation<number>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => 0,
  }),
  /** Approval row the run is currently parked on, if any. */
  awaitingApprovalId: Annotation<string | null>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => null,
  }),
  /**
   * Sensitive calls recorded as proposals (Phase 3B): a delegated child
   * never executes them and never parks — the gate appends them here and the
   * run stores them on its work task when it succeeds. The reducer dedupes
   * by `(tool, args_digest)` and caps the list, so a re-entered gate cannot
   * duplicate or balloon them.
   */
  proposedActions: Annotation<ProposedAction[]>({
    reducer: (prev, next) => mergeProposalState(prev, next),
    default: () => [],
  }),
  /**
   * The sensitive calls this run **skipped instead of executing** (Phase 4,
   * Q3): an unattended run (a routine in `queue` mode) has nobody to ask, so
   * it never parks — the call is recorded here and the run continues. The
   * reducer dedupes by `(tool, args_digest)` and caps the list, so a re-entered
   * gate cannot duplicate or balloon it.
   */
  notExecuted: Annotation<ProposedAction[]>({
    reducer: (prev, next) => mergeProposalState(prev, next),
    default: () => [],
  }),
  /**
   * The targets the run **observed** in raw tool output (Phase 3C, A1):
   * the candidate addresses, URLs and phone numbers extracted from the
   * tools that fetched external data. Only the candidates are kept — never
   * a page body — and the list is capped, so a huge page cannot blow up the
   * checkpoint. The list is the provenance corpus the batch safeguards
   * check a proposal's target against.
   */
  observedTargets: Annotation<string[]>({
    reducer: (prev, next) => {
      const merged = [...(prev ?? [])];
      for (const target of next ?? []) {
        if (!merged.includes(target)) merged.push(target);
      }
      return merged.slice(0, MAX_TARGETS_PER_RUN);
    },
    default: () => [],
  }),
  /**
   * Skill-driven tool allowlist: null = not narrowed yet. Set by tool_exec
   * when a loaded skill declares `tools` (intersected with the current set —
   * skills can only narrow, never grant). Checkpointed, so narrowing survives
   * Inngest retries and approval resumes.
   */
  toolAllow: Annotation<string[] | null>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => null,
  }),
  /**
   * Bodies of skills loaded this run. These are trusted, user-authored vault
   * content (unlike findings, which can echo untrusted tool output) — finalize
   * applies them to the final answer. Deduped by slug, capped in count.
   */
  loadedSkills: Annotation<Array<{ slug: string; body: string }>>({
    reducer: (prev, next) => {
      const merged = [...(prev ?? [])];
      for (const entry of next ?? []) {
        if (!merged.some((item) => item.slug === entry.slug)) merged.push(entry);
      }
      return merged.slice(0, MAX_LOADED_SKILLS);
    },
    default: () => [],
  }),

  /**
   * A group handoff requested by the current member. Set by the group tool
   * executor and consumed by the turn's finalize node.
   */
  groupHandoff: Annotation<GroupHandoff | null>({
    reducer: (_prev, next) => next ?? null,
    default: () => null,
  }),

  /**
   * True while the run is in its **Review Files** round (Phase 5A, step 4).
   *
   * The review round runs after the final answer: the files the run wrote
   * are offered to the user, and the approved keeps go through the same
   * `tool_gate → tool_exec` round as every other call. The flag tells the
   * gate's and the executor's routing that this round is the last one — the
   * run ends after it instead of starting another model turn.
   */
  reviewPhase: Annotation<boolean>({
    reducer: (_prev, next) => next ?? _prev ?? false,
    default: () => false,
  }),

  /** The observe node's decision for what happens next. */
  nextAction: Annotation<ObserveAction | null>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => null,
  }),
  /** Why the previous act failed / what to do differently (self-correction). */
  revisionNote: Annotation<string | null>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => null,
  }),
  failed: Annotation<boolean>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => false,
  }),
  done: Annotation<boolean>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => false,
  }),
  result: Annotation<string | null>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => null,
  }),
  /** Model that wrote the final report (for agent_runs.model). */
  finalModel: Annotation<string | null>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => null,
  }),
});

export type AgentStateType = typeof AgentState.State;

/** Hard cap on completed act steps — the run must always finish. */
export const MAX_AGENT_STEPS = 10;
/** Hard cap on LLM/tool round-trips within one step. */
export const MAX_TOOL_ROUNDS_PER_STEP = 4;
/** Max distinct skill bodies carried in state (finalize prompt budget). */
const MAX_LOADED_SKILLS = 4;
