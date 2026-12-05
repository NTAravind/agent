import { z } from "zod";

/** Skills: reusable instruction bundles stored in the vault as SKILL.md files. */

/** Vault slug: lowercase kebab, e.g. "research-brief". */
export const SKILL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const skillSlugSchema = z
  .string()
  .min(1)
  .max(60)
  .regex(SKILL_SLUG_RE, "use lowercase letters, digits and hyphens");

/**
 * Frontmatter of `skills/<slug>/SKILL.md`. `description` is the one-liner the
 * system prompt shows (progressive disclosure); `tools` is an allowlist that
 * can only ever narrow the agent's tool set.
 *
 * The four optional fields are **descriptive metadata** (Phase 4, step 3):
 *
 * - `version` — the skill's own revision ("1.0.0");
 * - `optional_tools` — the tools the skill can make do with when they are
 *   available. They are **never granted**: like `tools`, they may only
 *   narrow, and a skill never adds a tool the agent does not have;
 * - `input_schema` — what the skill expects as input;
 * - `output_format` — what the skill produces.
 *
 * Every one of them is optional, so an old skill file keeps parsing exactly
 * as before.
 */
export const SkillFrontmatterSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().min(1).max(200),
  tools: z.array(z.string().min(1).max(100)).max(50).optional(),
  /** The skill's own version ("1.0.0"). */
  version: z.string().min(1).max(40).optional(),
  /** Tools the skill may use when they are available — never granted. */
  optional_tools: z.array(z.string().min(1).max(100)).max(50).optional(),
  /** What the skill expects as input (descriptive). */
  input_schema: z.string().max(2000).optional(),
  /** What the skill produces (descriptive). */
  output_format: z.string().max(2000).optional(),
});
export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

/** Skill as API responses return it (camelCase). */
export const SkillSchema = z.object({
  id: z.string().uuid(),
  slug: skillSlugSchema,
  name: z.string(),
  description: z.string(),
  body: z.string(),
  tools: z.array(z.string()),
  /** The skill's own version (null when the file names none). */
  version: z.string().nullable().default(null),
  /** Tools the skill may use when they are available (never granted). */
  optionalTools: z.array(z.string()).default([]),
  /** What the skill expects as input (descriptive). */
  inputSchema: z.string().nullable().default(null),
  /** What the skill produces (descriptive). */
  outputFormat: z.string().nullable().default(null),
  vaultPath: z.string().nullable(),
  enabled: z.boolean(),
  /** Agents this skill is assigned to (from agent_skills). */
  assignedAgentIds: z.array(z.string().uuid()),
  updatedAt: z.string(),
});
export type Skill = z.infer<typeof SkillSchema>;

/** POST /api/skills body. `slug` defaults to a slugified `name`. */
export const SkillCreateSchema = z.object({
  slug: skillSlugSchema.optional(),
  name: z.string().min(1).max(80),
  description: z.string().min(1).max(200),
  body: z.string().max(40_000).default(""),
  tools: z.array(z.string().min(1).max(100)).max(50).optional(),
  /** The skill's own version. */
  version: z.string().min(1).max(40).optional(),
  /** Tools the skill may use when they are available — never granted. */
  optionalTools: z.array(z.string().min(1).max(100)).max(50).optional(),
  /** What the skill expects as input (descriptive). */
  inputSchema: z.string().max(2000).optional(),
  /** What the skill produces (descriptive). */
  outputFormat: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
});
export type SkillCreate = z.infer<typeof SkillCreateSchema>;

/** PATCH /api/skills/:id body — every field optional. */
// `.partial()` alone is not enough: in Zod v4 a `.default()` inside the
// schema still fills in when the key is absent (body would become ""), which
// would wipe content on an enabled-only patch. Override `body` to plain
// optional so "absent" means "keep the current value".
export const SkillPatchSchema = SkillCreateSchema.partial().extend({
  body: z.string().max(40_000).optional(),
});
export type SkillPatch = z.infer<typeof SkillPatchSchema>;

/** PUT /api/agents/:id/skills body — the full assignment set for the agent. */
export const AgentSkillsPutSchema = z.object({
  skillIds: z.array(z.string().uuid()).max(100),
});
export type AgentSkillsPut = z.infer<typeof AgentSkillsPutSchema>;
