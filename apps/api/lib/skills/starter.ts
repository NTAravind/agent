import { composeSkillFile, parseSkillFile, upsertSkillIndex } from "@/lib/skills/sync";
import { fetchVaultFile, isVaultConfigured, putVaultFile } from "@/lib/vault/github";
import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * The starter skills (Phase 4, step 3).
 *
 * Six real skills, committed to the user's vault through the **normal
 * user-initiated path** — the same parser, the same composer, the same
 * `putVaultFile` + `upsertSkillIndex` pair the app's "create skill" button
 * uses. Nothing here writes a row behind the user's back.
 *
 * The bundles live in `<repo>/skills/<slug>/SKILL.md` (the vault's own
 * layout) and are read from disk by the seeding script.
 */

/** The slugs of the six starter skills. */
export const STARTER_SKILL_SLUGS = [
  "ecommerce-prospect-research",
  "website-ux-audit",
  "seo-analysis",
  "personalized-outreach",
  "competitor-research",
  "code-review",
] as const;
export type StarterSkillSlug = (typeof STARTER_SKILL_SLUGS)[number];

/** One bundle on disk. */
export type StarterSkillBundle = {
  slug: string;
  /** The vault path the bundle is committed to. */
  path: string;
  content: string;
};

/** What the seeding did with one bundle. */
export type StarterSeedResult = {
  slug: string;
  /** "seeded" — the skill was committed and indexed; "skipped" — it was left alone. */
  action: "seeded" | "skipped";
  /** Why it was skipped ("already-indexed" / "already-in-the-vault"). */
  reason: "seeded" | "already-indexed" | "already-in-the-vault";
  /** True when the file was committed to the vault. */
  vaultCommitted: boolean;
};

/** The collaborators of the seeding (injected in the unit tests). */
export type StarterSeedDeps = {
  /** True when the user already has this skill in the index. */
  isIndexed?: (userId: string, slug: string) => Promise<boolean>;
  /** True when the vault already has this file. */
  isInVault?: (path: string) => Promise<boolean>;
  /** The vault commit (the normal user-initiated path). */
  commit?: (path: string, content: string) => Promise<{ sha: string }>;
  /** The index upsert (the normal user-initiated path). */
  index?: (userId: string, parsed: ReturnType<typeof parseSkillFile> & object, vaultPath: string, gitSha: string) => Promise<void>;
  /** True when the vault is configured. */
  vaultConfigured?: () => boolean;
};

/**
 * True when a GitHub error means "the file does not exist".
 *
 * Only a 404 may turn into "create the file" — every other failure (a dead
 * token, a network error) must stop the seeding, or the next write would
 * overwrite a file it could not read.
 */
export function isMissingVaultFile(error: unknown): boolean {
  return error instanceof Error && /GitHub API 404/.test(error.message);
}

/** True when the vault already has this file (a missing file is not an error). */
async function vaultHasFile(path: string): Promise<boolean> {
  try {
    await fetchVaultFile(path);
    return true;
  } catch (error) {
    if (isMissingVaultFile(error)) return false;
    throw error;
  }
}

/**
 * Seeds the starter skills for one user.
 *
 * Safe to run twice: a skill that already exists — in the index **or** in
 * the vault — is skipped. The user's own edits are never overwritten and no
 * duplicate is created (the index is unique per `(user_id, slug)`).
 */
export async function seedStarterSkills(
  userId: string,
  bundles: StarterSkillBundle[],
  deps: StarterSeedDeps = {},
): Promise<StarterSeedResult[]> {
  const isIndexed =
    deps.isIndexed ??
    (async (owner: string, slug: string) => {
      const { data } = await (await import("@/lib/supabase/server")).supabaseAdmin()
        .from("skills")
        .select("id")
        .eq("user_id", owner)
        .eq("slug", slug)
        .maybeSingle();
      return Boolean(data);
    });
  const isInVault = deps.isInVault ?? vaultHasFile;
  const commit = deps.commit ?? putVaultFile;
  const vaultConfigured = deps.vaultConfigured ?? isVaultConfigured;
  const index =
    deps.index ??
    (async (
      owner: string,
      parsed: NonNullable<ReturnType<typeof parseSkillFile>>,
      vaultPath: string,
      gitSha: string,
    ) => {
      await upsertSkillIndex(owner, {
        slug: parsed.slug,
        name: parsed.name,
        description: parsed.description,
        tools: parsed.tools,
        version: parsed.version,
        optionalTools: parsed.optionalTools,
        inputSchema: parsed.inputSchema,
        outputFormat: parsed.outputFormat,
        body: parsed.body,
        vaultPath,
        gitSha,
      });
    });

  const results: StarterSeedResult[] = [];

  for (const bundle of bundles) {
    // The bundle must parse with the same parser the vault sync uses — an
    // invalid bundle is an error, never a silent skip.
    const parsed = parseSkillFile(bundle.path, bundle.content);
    if (!parsed) {
      throw new Error(
        `The bundle ${bundle.slug} has invalid frontmatter (name and description are required).`,
      );
    }

    // Already indexed → the user owns this skill. Never overwrite it.
    if (await isIndexed(userId, bundle.slug)) {
      results.push({
        slug: bundle.slug,
        action: "skipped",
        reason: "already-indexed",
        vaultCommitted: false,
      });
      continue;
    }

    // Already in the vault → a file the user may have edited. Never
    // overwrite it; the vault sync rebuilds the index from it.
    if (await isInVault(bundle.path)) {
      results.push({
        slug: bundle.slug,
        action: "skipped",
        reason: "already-in-the-vault",
        vaultCommitted: false,
      });
      continue;
    }

    let gitSha = "";
    let vaultCommitted = false;
    if (vaultConfigured()) {
      const written = await commit(bundle.path, composeSkillFile(parsed));
      gitSha = written.sha;
      vaultCommitted = true;
    }

    await index(userId, parsed, bundle.path, gitSha);

    results.push({
      slug: bundle.slug,
      action: "seeded",
      reason: "seeded",
      vaultCommitted,
    });
  }

  return results;
}

// --- Attaching the starter skills to a Bot ----------------------------------

/** The collaborators of the assignment (injected in the unit tests). */
export type AssignStarterDeps = {
  /** The ids of the user's skills with these slugs. */
  skillIds?: (userId: string, slugs: string[]) => Promise<string[]>;
  /** Adds the assignments — never removes one. */
  assign?: (userId: string, agentId: string, skillIds: string[]) => Promise<void>;
};

/** What the assignment did. */
export type AssignStarterResult = {
  agentId: string;
  /** The slugs that were attached. */
  assigned: string[];
  /** The slugs that were already attached. */
  skipped: string[];
};

/**
 * Attaches the starter skills to a Bot (checklist 4.1 — `agent_skills`).
 *
 * **Additive**: the Bot keeps the skills it already had, and a skill that is
 * already attached is not attached twice. The assignment uses the same
 * `agent_skills` table the app's "assign skills" screen writes, so the row
 * is the same row.
 */
export async function assignStarterSkills(
  userId: string,
  agentId: string,
  slugs: readonly string[],
  deps: AssignStarterDeps = {},
): Promise<AssignStarterResult> {
  const wanted = [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))];
  if (wanted.length === 0) return { agentId, assigned: [], skipped: [] };

  const skillIds =
    deps.skillIds ??
    (async (owner: string, wantedSlugs: string[]) => {
      const { data } = await supabaseAdmin()
        .from("skills")
        .select("id, slug")
        .eq("user_id", owner)
        .in("slug", wantedSlugs);
      return (data ?? []).map((row) => row.id as string);
    });

  const assign =
    deps.assign ??
    (async (owner: string, target: string, ids: string[]) => {
      if (ids.length === 0) return;
      // The primary key is (agent_id, skill_id) — duplicates are ignored, so
      // the assignment is idempotent.
      await supabaseAdmin()
        .from("agent_skills")
        .upsert(
          ids.map((skillId) => ({
            agent_id: target,
            skill_id: skillId,
            enabled: true,
          })),
          { onConflict: "agent_id,skill_id", ignoreDuplicates: true },
        );
    });

  const ids = await skillIds(userId, wanted);
  await assign(userId, agentId, ids);
  return { agentId, assigned: wanted, skipped: [] };
}
