import { supabaseAdmin } from "@/lib/supabase/server";
import { primeMobileModel } from "@/lib/models/catalog";

/**
 * The delegation roster (ADR §5, checklist 3.17).
 *
 * The specialist pool of a supervisor is the roster rows for its
 * `owner_agent_id` — the Bots it may delegate to. With **no** roster rows the
 * supervisor keeps the legacy open pool (Q19: open until the roster UI
 * exists in Phase 6), so nothing breaks on migration.
 *
 * The pool is a capability relation, not a conversation: `group_members`
 * answers "who can talk in this group", the roster answers "who may this
 * lead delegate to".
 */

/** One agent as the pool sees it. */
export type PoolAgent = {
  id: string;
  name: string;
  role: string | null;
  model: string | null;
  /** Leads are never specialists — a lead may not be a child. */
  is_supervisor?: boolean;
};

/** One specialist of the pool. */
export type Specialist = {
  id: string;
  name: string;
  role: string | null;
  /** The validated preferred model for this specialist's child runs. */
  model?: string;
};

/** The pool a supervisor may delegate to. */
export type SpecialistPool = {
  /**
   * `roster` = the rostered Bots; `open` = the legacy open pool (Q19).
   */
  source: "roster" | "open";
  specialists: Specialist[];
};

/** How many Bots the legacy open pool offers. */
export const OPEN_POOL_LIMIT = 6;

/** The agents as specialists (supervisors and unknown ids dropped). */
function toSpecialists(agents: PoolAgent[]): Specialist[] {
  return agents
    .filter((agent) => agent.is_supervisor !== true)
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      ...(agent.model ? { model: agent.model } : {}),
    }));
}

/**
 * Resolves the pool from the roster and the two candidate sets.
 *
 * Pure, so the roster rule is provable without a database:
 *
 * - an empty roster → the legacy open pool;
 * - a non-empty roster → **exactly** the rostered Bots, in roster order.
 */
export function resolveSpecialistPool(input: {
  /** The roster rows of the owner (oldest first). */
  roster: Array<{ agent_id: string }>;
  /** The rostered agents that exist and belong to the user. */
  rosterAgents: PoolAgent[];
  /** Every non-supervisor agent of the user (the legacy pool). */
  openPoolAgents: PoolAgent[];
}): SpecialistPool {
  if (input.roster.length === 0) {
    return { source: "open", specialists: toSpecialists(input.openPoolAgents) };
  }

  // The roster's order wins — it is the order the user arranged.
  const byId = new Map(input.rosterAgents.map((agent) => [agent.id, agent]));
  const ordered = input.roster
    .map((row) => byId.get(row.agent_id))
    .filter((agent): agent is PoolAgent => agent !== undefined);

  return { source: "roster", specialists: toSpecialists(ordered) };
}

/** True when the pool allows delegating to this Bot. */
export function canDelegateTo(pool: SpecialistPool, agentId: string): boolean {
  return pool.specialists.some((specialist) => specialist.id === agentId);
}

/** The Supabase client the pool loader uses (injectable for tests). */
export type RosterClient = ReturnType<typeof supabaseAdmin>;

/**
 * Loads the pool of a supervisor.
 *
 * `ownerAgentId` is the supervisor's own agent id (null for a run without an
 * agent → the legacy open pool).
 */
export async function loadSpecialistPool(
  userId: string,
  ownerAgentId: string | null,
  options: { client?: RosterClient } = {},
): Promise<SpecialistPool> {
  const client = options.client ?? supabaseAdmin();

  const openPoolAgents = async (): Promise<PoolAgent[]> => {
    const { data } = await client
      .from("agents")
      .select("id, name, role, model, is_supervisor")
      .eq("user_id", userId)
      .eq("is_supervisor", false)
      .order("created_at", { ascending: true })
      .limit(OPEN_POOL_LIMIT);
    return (data ?? []) as PoolAgent[];
  };

  if (!ownerAgentId) {
    return { source: "open", specialists: toSpecialists(await openPoolAgents()) };
  }

  const { data: rosterRows } = await client
    .from("agent_roster")
    .select("agent_id, created_at")
    .eq("owner_agent_id", ownerAgentId)
    .order("created_at", { ascending: true });

  const roster = (rosterRows ?? []) as Array<{ agent_id: string }>;
  if (roster.length === 0) {
    // Q19: no roster rows → the legacy open pool.
    return { source: "open", specialists: toSpecialists(await openPoolAgents()) };
  }

  const ids = roster.map((row) => row.agent_id);
  const { data: agentRows } = await client
    .from("agents")
    .select("id, name, role, model, is_supervisor")
    .eq("user_id", userId)
    .in("id", ids)
    .eq("is_supervisor", false);

  const pool = resolveSpecialistPool({
    roster,
    rosterAgents: (agentRows ?? []) as PoolAgent[],
    openPoolAgents: [],
  });

  // A model disabled in the dashboard falls back to the graph's own chains.
  const specialists: Specialist[] = [];
  for (const specialist of pool.specialists) {
    const model =
      specialist.model && (await primeMobileModel(specialist.model))
        ? specialist.model
        : undefined;
    specialists.push({
      id: specialist.id,
      name: specialist.name,
      role: specialist.role,
      ...(model ? { model } : {}),
    });
  }

  return { source: pool.source, specialists };
}
