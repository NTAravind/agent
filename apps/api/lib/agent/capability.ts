import { loadAgentMcpTools } from "@/lib/mcp/tools-loader";
import { supabaseAdmin } from "@/lib/supabase/server";
import { declarations } from "@/lib/agent/tools";
import { CHILD_FORBIDDEN_TOOLS, SERVER_ONLY_TOOLS } from "@/lib/policy/tools";
import { workspaceEnabled } from "@/lib/workspace/config";
import { WORKSPACE_TOOL_NAMES } from "@/lib/workspace/tools";

/**
 * The capability cards of the delegation pool (checklist 4.3/4.4).
 *
 * A card is what the **lead** is allowed to know about a Bot it may
 * delegate to:
 *
 * - its **name** and **role**;
 * - the **skills** assigned to it — the name and the one-line description
 *   only (the body is loaded on demand through `load_skill`);
 * - a **short tool summary** — the core built-in tools plus the Bot's own
 *   remote (MCP) tools.
 *
 * What a card never carries, by construction:
 *
 * - the Bot's `system_prompt` — the card is built from a fixed column list
 *   that does not include it;
 * - any **memory** — a card never reads the user's memories;
 * - any **non-rostered Bot** — the cards are built from the pool, which is
 *   the roster (or, with no roster rows, the legacy open pool).
 *
 * The same cards drive the **capability refusal**: a delegation that names
 * a skill or a tool the target Bot does not have is refused server-side,
 * with a run event of its own — distinct from the **access** refusal of a
 * Bot that is not in the pool at all.
 */

/** One skill on a capability card. */
export type CapabilitySkill = {
  /** The vault slug (`load_skill(slug)`). */
  slug: string;
  name: string;
  /** The one-line description the card shows. */
  description: string;
};

/** The capability card of one Bot. */
export type CapabilityCard = {
  agentId: string;
  name: string;
  role: string | null;
  /** The skills assigned to the Bot (name + description only). */
  skills: CapabilitySkill[];
  /** Every tool the Bot may call as a delegated child. */
  tools: string[];
  /** The short tool summary the card shows. */
  toolSummary: string;
};

/**
 * The core built-in tools — the ones a card names.
 *
 * The task, event and routine tools are the same for every Bot, so a card
 * counts them instead of listing them ("+16 task/schedule tools").
 */
export const CORE_TOOLS: readonly string[] = [
  "web_search",
  "fetch_page",
  "search_notes",
  "read_note",
  "recall_memory",
  "list_memories",
  "save_memory",
  "write_note",
  "render_canvas",
  "update_canvas",
  "load_skill",
];

/**
 * The built-in tools a delegated child may call.
 *
 * `start_background_run` is excluded: a child may never start durable work
 * of its own (`CHILD_FORBIDDEN_TOOLS`), so a card must not offer it.
 *
 * The workspace tools are excluded while the workspace is switched off —
 * a card must never name a tool the Bot cannot actually call.
 *
 * The **server-only** tools are excluded as well: a model may never call
 * them, so a card must not offer them either.
 */
export function childBuiltinTools(): readonly string[] {
  return Object.keys(declarations)
    .filter((name) => !CHILD_FORBIDDEN_TOOLS.includes(name))
    .filter((name) => !SERVER_ONLY_TOOLS.includes(name))
    .filter((name) => workspaceEnabled() || !WORKSPACE_TOOL_NAMES.includes(name as never))
    .sort();
}

/** The built-in tools a delegated child may call (read at module load). */
export const CHILD_BUILTIN_TOOLS: readonly string[] = childBuiltinTools();

/** How a card's tool list is rendered. */
export function summarizeTools(tools: readonly string[]): string {
  const names = [...new Set(tools)].sort();
  const core = CORE_TOOLS.filter((name) => names.includes(name));
  const remote = names.filter((name) => name.startsWith("mcp_"));
  const otherBuiltins = names.filter(
    (name) => !name.startsWith("mcp_") && !CORE_TOOLS.includes(name),
  );

  const parts: string[] = [];
  if (core.length > 0) parts.push(core.join(", "));
  if (otherBuiltins.length > 0) {
    parts.push(`+${otherBuiltins.length} task/schedule tools`);
  }
  if (remote.length > 0) parts.push(remote.join(", "));
  return parts.length > 0 ? parts.join("; ") : "no tools";
}

/** Builds one card from what the server knows about a Bot. */
export function buildCapabilityCard(input: {
  agentId: string;
  name: string;
  role: string | null;
  skills: CapabilitySkill[];
  /** The Bot's own remote (MCP) tool names. */
  remoteTools?: readonly string[];
}): CapabilityCard {
  const tools = [
    ...new Set([...childBuiltinTools(), ...(input.remoteTools ?? [])]),
  ].sort();
  return {
    agentId: input.agentId,
    name: input.name,
    role: input.role,
    skills: input.skills,
    tools,
    toolSummary: summarizeTools(tools),
  };
}

/**
 * The capability-card section of the delegate prompt.
 *
 * One card per Bot of the pool — the rostered Bots, or the legacy open pool
 * when the roster is empty. Nothing else appears here: no `system_prompt`,
 * no memory, no Bot outside the pool.
 */
export function capabilityCardSection(cards: readonly CapabilityCard[]): string {
  if (cards.length === 0) {
    return "Specialists (capability cards): none — this run has no specialist to delegate to.";
  }
  const lines: string[] = [
    "Specialists (capability cards — one per Bot you may delegate to; name only these Bots, and only give a Bot a brief it can actually do):",
  ];
  for (const card of cards) {
    const skills =
      card.skills.length > 0
        ? card.skills
            .map((skill) => `${skill.slug} — ${skill.description}`)
            .join("; ")
        : "none";
    lines.push(
      `- ${card.agentId} — ${card.name}${card.role ? ` (${card.role})` : ""}`,
    );
    lines.push(`  Skills: ${skills}`);
    lines.push(`  Tools: ${card.toolSummary}`);
  }
  return lines.join("\n");
}

/** What a delegation brief requires of the target Bot. */
export type CapabilityRequirement = {
  /** The skill slugs the brief names. */
  skills?: readonly string[];
  /** The tool names the brief names. */
  tools?: readonly string[];
};

/** The result of the capability check. */
export type CapabilityCheck =
  | { ok: true }
  | {
      ok: false;
      /** The required skills the Bot does not have. */
      missingSkills: string[];
      /** The required tools the Bot does not have. */
      missingTools: string[];
      /** The refusal message (it becomes the run event's message). */
      message: string;
    };

/**
 * Checks a brief against the target Bot's capability.
 *
 * Pure: the same card and the same requirement always give the same
 * answer. A missing skill or a missing tool is a **capability** refusal —
 * the Bot is allowed to receive the delegation, it simply cannot do it.
 */
export function checkCapability(
  card: CapabilityCard | undefined,
  requirement: CapabilityRequirement,
): CapabilityCheck {
  const requiredSkills = (requirement.skills ?? [])
    .map((slug) => slug.trim())
    .filter(Boolean);
  const requiredTools = (requirement.tools ?? [])
    .map((name) => name.trim())
    .filter(Boolean);

  const hasSkill = new Set((card?.skills ?? []).map((skill) => skill.slug));
  const hasTool = new Set(card?.tools ?? []);
  const missingSkills = requiredSkills.filter((slug) => !hasSkill.has(slug));
  const missingTools = requiredTools.filter((name) => !hasTool.has(name));

  if (missingSkills.length === 0 && missingTools.length === 0) return { ok: true };

  const parts: string[] = [];
  if (missingSkills.length > 0) {
    parts.push(`the skill(s) ${missingSkills.join(", ")}`);
  }
  if (missingTools.length > 0) {
    parts.push(`the tool(s) ${missingTools.join(", ")}`);
  }
  const label = card?.name ?? card?.agentId ?? "the target Bot";
  return {
    ok: false,
    missingSkills,
    missingTools,
    message: `${label} does not have ${parts.join(" or ")} — the delegation was refused (capability).`,
  };
}

// --- Loading the cards -------------------------------------------------------

/** The collaborators of the card loader (injected in the unit tests). */
export type CapabilityDeps = {
  /** The skills assigned to a Bot. */
  listSkills?: (userId: string, agentId: string) => Promise<CapabilitySkill[]>;
  /** The Bot's own remote (MCP) tool names. */
  listRemoteTools?: (userId: string, agentId: string) => Promise<string[]>;
};

/** The enabled skills assigned to a Bot. */
export async function listAssignedSkills(
  userId: string,
  agentId: string,
): Promise<CapabilitySkill[]> {
  const admin = supabaseAdmin();
  const { data: assignments } = await admin
    .from("agent_skills")
    .select("skill_id, enabled")
    .eq("agent_id", agentId)
    .eq("enabled", true);
  if (!assignments?.length) return [];

  const ids = assignments.map((row) => row.skill_id as string);
  const { data: skills } = await admin
    .from("skills")
    .select("slug, name, description, enabled")
    .eq("user_id", userId)
    .in("id", ids)
    .eq("enabled", true);
  return (skills ?? []).map((row) => ({
    slug: row.slug as string,
    name: (row.name as string) ?? (row.slug as string),
    description: (row.description as string) ?? "",
  }));
}

/** The remote (MCP) tool names a Bot may call. */
export async function listRemoteToolNames(
  userId: string,
  agentId: string,
): Promise<string[]> {
  const runtime = await loadAgentMcpTools(userId, agentId);
  return [...runtime.tools.keys()];
}

/**
 * Builds the capability cards of a pool.
 *
 * The pool decides **who** is on a card (rostered Bots, or the legacy open
 * pool); the loader only fills in what each of them can do. A Bot whose
 * skills or tools cannot be read still gets a card — with what is known —
 * so a transient read failure never silently removes a Bot from the pool.
 */
export async function loadCapabilityCards(
  userId: string,
  specialists: ReadonlyArray<{ id: string; name: string; role: string | null }>,
  deps: CapabilityDeps = {},
): Promise<CapabilityCard[]> {
  const listSkills = deps.listSkills ?? listAssignedSkills;
  const listRemoteTools = deps.listRemoteTools ?? listRemoteToolNames;

  const cards: CapabilityCard[] = [];
  for (const specialist of specialists) {
    const [skills, remoteTools] = await Promise.all([
      listSkills(userId, specialist.id).catch(() => []),
      listRemoteTools(userId, specialist.id).catch(() => []),
    ]);
    cards.push(
      buildCapabilityCard({
        agentId: specialist.id,
        name: specialist.name,
        role: specialist.role,
        skills,
        remoteTools,
      }),
    );
  }
  return cards;
}
