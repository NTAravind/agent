/**
 * Seeds the six starter skills into the user's vault and skill index
 * (Phase 4, step 3).
 *
 *   npx tsx --env-file=.env.local scripts/seed-starter-skills.ts --user <user-id> --confirm
 *
 * The rules this script follows:
 *
 * 1. **Explicit and opt-in.** It refuses to run without `--confirm`, and
 *    `--dry-run` prints what it would do and changes nothing.
 * 2. **The normal user-initiated vault commit path.** Each bundle is parsed
 *    with the same parser the vault sync uses, composed with the same
 *    composer the app uses, committed with `putVaultFile` and indexed with
 *    `upsertSkillIndex`. Nothing writes a row behind the user's back.
 * 3. **Safe to run twice.** A skill that already exists — in the index or
 *    in the vault — is **skipped**. The user's own edits are never
 *    overwritten, and no duplicate is created (the index is unique per
 *    `(user_id, slug)`).
 *
 * The bundles live in `<repo>/skills/<slug>/SKILL.md` — the same layout the
 * vault uses.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import {
  assignStarterSkills,
  seedStarterSkills,
  type StarterSkillBundle,
} from "@/lib/skills/starter";
import { isVaultConfigured } from "@/lib/vault/github";

/** The bundles this script seeds. */
const SKILLS_DIR = join(import.meta.dirname, "..", "..", "..", "skills");

type Options = {
  userId: string | null;
  confirm: boolean;
  dryRun: boolean;
  /** The Bots the starter skills are attached to. */
  assignTo: string[];
};

function parseArgs(argv: string[]): Options {
  const options: Options = {
    userId: null,
    confirm: false,
    dryRun: false,
    assignTo: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--confirm") options.confirm = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--assign-to") {
      const value = argv[index + 1];
      if (!value) throw new Error("--assign-to needs an agent id.");
      options.assignTo.push(value);
      index += 1;
    } else if (arg === "--user") {
      const value = argv[index + 1];
      if (!value) throw new Error("--user needs a user id.");
      options.userId = value;
      index += 1;
    }
  }
  return options;
}

/** Every starter bundle on disk, as `{ slug, path, content }`. */
async function readBundles(): Promise<StarterSkillBundle[]> {
  const entries = await readdir(SKILLS_DIR, { withFileTypes: true });
  const bundles: StarterSkillBundle[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const path = join(SKILLS_DIR, entry.name, "SKILL.md");
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch {
      console.warn(`skipping ${entry.name} — no SKILL.md`);
      continue;
    }
    bundles.push({ slug: entry.name, path: `skills/${entry.name}/SKILL.md`, content });
  }
  return bundles;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const userId = options.userId ?? process.env.CHECK_USER_ID ?? null;

  if (!userId) {
    throw new Error("No user id. Pass --user <user-id> (or set CHECK_USER_ID).");
  }
  if (!options.confirm && !options.dryRun) {
    throw new Error(
      "Refusing to seed without --confirm. Re-run with --dry-run to see what would happen.",
    );
  }

  const bundles = await readBundles();
  if (bundles.length === 0) {
    throw new Error(`No starter bundles found in ${SKILLS_DIR}.`);
  }

  console.log(`${bundles.length} starter skill(s) found in ${SKILLS_DIR}.`);
  console.log(`Vault: ${isVaultConfigured() ? "configured" : "NOT configured (index only)"}`);
  console.log(`Mode: ${options.dryRun ? "dry run" : "seed"}`);
  if (options.assignTo.length > 0) {
    console.log(`Attach to: ${options.assignTo.join(", ")}`);
  }
  console.log("");

  if (options.dryRun) {
    const results = await seedStarterSkills(userId, bundles, {
      // A dry run never writes: the commit and the index are no-ops.
      commit: async () => ({ sha: "" }),
      index: async () => {},
      vaultConfigured: () => false,
    });
    for (const result of results) {
      console.log(
        `- ${result.slug}: would ${result.reason === "seeded" ? "commit and index" : `skip (${result.reason})`}`,
      );
    }
    for (const agentId of options.assignTo) {
      console.log(`- ${agentId}: would attach the starter skills`);
    }
    console.log("");
    console.log("Dry run — nothing was written.");
    return;
  }

  const results = await seedStarterSkills(userId, bundles);
  for (const result of results) {
    console.log(
      result.action === "seeded"
        ? `- ${result.slug}: ${result.vaultCommitted ? "committed to the vault" : "indexed (no vault configured)"}`
        : `- ${result.slug}: skipped — ${result.reason} (not overwritten)`,
    );
  }

  // The attachment is **additive** and idempotent: the Bot keeps the skills
  // it already had.
  for (const agentId of options.assignTo) {
    const assignment = await assignStarterSkills(
      userId,
      agentId,
      results.map((result) => result.slug),
    );
    console.log(
      `- ${agentId}: ${assignment.assigned.length} starter skill(s) attached (the Bot keeps the skills it already had)`,
    );
  }

  const seeded = results.filter((result) => result.action === "seeded").length;
  const skipped = results.length - seeded;
  console.log("");
  console.log(`${seeded} seeded, ${skipped} skipped.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
