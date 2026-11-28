import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * Execution-side safety for approved calls.
 *
 * An approval is consumed *after* a successful execution, so there is a window
 * in which the side effect happened but the approval is still open. A retry
 * (an Inngest retry, or a crash between the execution and the consume write)
 * re-enters the graph at `tool_exec` and would run the tool again.
 *
 * Two mechanisms close that window:
 *
 * 1. The execution idempotency key `K` (`lib/approval-digest`): internal
 *    creation-shaped tools de-duplicate on it, so the second attempt returns
 *    the recorded effect instead of creating a second row.
 * 2. The conditional consume (`WHERE id = ? AND consumed_at IS NULL`): the
 *    approval ends consumed exactly once, whichever attempt gets there first.
 *
 * The ledger is the record of "this effect already happened". It is keyed by
 * `K` — a value derived at runtime from the approval row, never stored on
 * the approval itself.
 */

/** One recorded side effect. */
export type ToolEffect = {
  /** The execution idempotency key `K`. */
  key: string;
  /** The tool that produced the effect. */
  tool: string;
  /** What the tool returned (replayed on a retry). */
  output: unknown;
};

/** Storage for recorded effects. */
export type ToolEffectLedger = {
  /** The effect recorded for this key, if any. */
  find(key: string): Promise<ToolEffect | null>;
  /** Records the effect. Must not overwrite an existing entry. */
  record(effect: ToolEffect): Promise<void>;
};

/** An in-memory ledger (tests, and any caller without a run timeline). */
export function inMemoryToolEffectLedger(): ToolEffectLedger {
  const entries = new Map<string, ToolEffect>();
  return {
    async find(key) {
      return entries.get(key) ?? null;
    },
    async record(effect) {
      if (!entries.has(effect.key)) entries.set(effect.key, effect);
    },
  };
}

/**
 * The production ledger: `run_events` rows of type `tool_effect`.
 *
 * The run timeline is already the durable, per-run log of what happened, so
 * the effect record lives there — no extra table, and the record survives the
 * crash that made the retry necessary.
 */
export function runEventToolEffectLedger(runId: string): ToolEffectLedger {
  return {
    async find(key) {
      const { data, error } = await supabaseAdmin()
        .from("run_events")
        .select("payload")
        .eq("run_id", runId)
        .eq("type", "tool_effect")
        .order("id", { ascending: false });

      if (error) {
        console.warn("[agent] could not read the effect ledger:", error.message);
        return null;
      }

      for (const row of data ?? []) {
        const payload = (row as { payload?: Record<string, unknown> | null }).payload;
        if (payload?.effectKey === key) {
          return {
            key,
            tool: String(payload.tool ?? ""),
            output: payload.output,
          };
        }
      }
      return null;
    },

    async record(effect) {
      const { error } = await supabaseAdmin().from("run_events").insert({
        run_id: runId,
        type: "tool_effect",
        payload: {
          effectKey: effect.key,
          tool: effect.tool,
          output: effect.output ?? null,
        },
      });

      // The record is the idempotency guarantee, not observability: a failed
      // write must be visible, because a retry could repeat the effect.
      if (error) {
        throw new Error(`Could not record the tool effect: ${error.message}`);
      }
    },
  };
}

/** What one execution did. */
export type ExecOutcome<T> = {
  /** The tool's output (the recorded one on a de-duplicated retry). */
  output: T;
  /** True when the effect had already happened and was replayed. */
  deduplicated: boolean;
  /** True when this call consumed the approval. */
  consumed: boolean;
};

/**
 * Runs one approved call at most once per execution key, then consumes the
 * approval.
 *
 * - The effect runs only when no effect is recorded for the key. A retry
 *   after a crash replays the recorded output instead of repeating the side
 *   effect.
 * - A failing effect records nothing and consumes nothing: the decision stays
 *   valid and the retry may run the same call again with the same key.
 * - The approval is consumed only after the effect succeeded, and the
 *   consume is a conditional update — it happens exactly once.
 */
export async function executeApprovedCall<T>(input: {
  /** The execution idempotency key `K`; null disables the de-duplication. */
  key: string | null;
  tool: string;
  /** The approval this call runs under; null when it needed no approval. */
  approvalId: string | null;
  effect: () => Promise<T>;
  ledger: ToolEffectLedger;
  consume: (approvalId: string) => Promise<boolean>;
}): Promise<ExecOutcome<T>> {
  if (input.key) {
    const existing = await input.ledger.find(input.key);
    if (existing) {
      // The effect already happened (a crash before the consume write).
      const consumed = input.approvalId ? await input.consume(input.approvalId) : false;
      return { output: existing.output as T, deduplicated: true, consumed };
    }
  }

  const output = await input.effect();

  if (input.key) {
    await input.ledger.record({ key: input.key, tool: input.tool, output });
  }

  const consumed = input.approvalId ? await input.consume(input.approvalId) : false;
  return { output, deduplicated: false, consumed };
}
