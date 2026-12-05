import { ceilingAllows } from "@/lib/policy/tools";

/**
 * Which MCP tools may stay offered in a late round (Phase 3C, Part B — Q7).
 *
 * The agent graph's default is a **shrinking** tool set: rounds 0–1 see
 * everything, later rounds see the core tools only (search, fetch, notes,
 * skills). That heuristic was right when the tool set was small, but it
 * silently threw away the MCP tools of an agent that had them — a Gmail
 * read in round 3 was impossible even though the tool was right there.
 *
 * So the late rounds keep the MCP tools **that the server can vouch for**:
 *
 * - **named** — the tool is named in the task brief's `allowed_tools`
 *   (a delegated child) or in the agent's own enabled MCP set (a run that
 *   was not delegated);
 * - **enabled** — the runtime only carries the tools the agent has enabled
 *   and no permission has blocked;
 * - **in the ceiling** — the delegation ceiling still applies, exactly as it
 *   does in the early rounds;
 * - **capped** — at most `cap` of them (default 8, hard max 12), so a late
 *   round can never turn into a tool catalogue.
 *
 * The cap's order is deterministic: the **MCP runtime's own order** — the
 * loader sorts the tools by "no approval needed first", then by
 * `serverSlug:name` — and the brief's order only ever breaks a tie, which
 * the runtime's unique order never produces. So the same agent, the same
 * brief and the same cap always yield the same late-round tool set.
 *
 * The offered tools are still ordinary calls: they go through `tool_gate`
 * and `tool_exec` like every other tool, including the approval they may
 * need.
 */

/** The default cap on the late-round MCP tools. */
export const DEFAULT_LATE_MCP_CAP = 8;

/** The hard cap: a configuration may lower it, never raise it. */
export const HARD_MAX_LATE_MCP_CAP = 12;

/**
 * The configured cap — `MCP_LATE_ROUND_CAP`, default 8, hard max 12.
 *
 * A garbage value falls back to the default; a value above the hard max is
 * clamped to it. `0` is legal and means "no MCP tool in a late round".
 */
export function lateMcpCap(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = (env.MCP_LATE_ROUND_CAP ?? "").trim();
  if (!raw) return DEFAULT_LATE_MCP_CAP;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_LATE_MCP_CAP;
  return Math.min(parsed, HARD_MAX_LATE_MCP_CAP);
}

/**
 * The MCP tools that stay offered in a late round.
 *
 * - `runtimeNames` — the MCP tools the runtime exposes, **in the runtime's
 *   own order** (the order the cap truncates);
 * - `named` — the names that may stay: the brief's `allowed_tools` for a
 *   delegated child, the agent's own enabled MCP set otherwise;
 * - `ceiling` — the delegation ceiling (null = unrestricted);
 * - `cap` — how many may stay (default: the configured cap).
 */
export function lateMcpTools(input: {
  runtimeNames: readonly string[];
  named: readonly string[];
  ceiling?: readonly string[] | null;
  cap?: number;
}): string[] {
  const named = new Set(input.named);
  const ceiling = input.ceiling ?? null;
  const cap = Math.max(
    0,
    Math.min(input.cap ?? lateMcpCap(), HARD_MAX_LATE_MCP_CAP),
  );
  const kept: string[] = [];
  for (const name of input.runtimeNames) {
    if (!named.has(name)) continue;
    if (!ceilingAllows(ceiling, name)) continue;
    kept.push(name);
    if (kept.length >= cap) break;
  }
  return kept;
}
