import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

import { declarations } from "@/lib/agent/tools";
import { narrowToolSet } from "@/lib/skills/load";
import {
  assignStarterSkills,
  seedStarterSkills,
  isMissingVaultFile,
  STARTER_SKILL_SLUGS,
  type StarterSkillBundle,
} from "@/lib/skills/starter";
import { composeSkillFile, parseSkillFile } from "@/lib/skills/sync";

/**
 * Phase 4, step 3 — the starter skills and the extended frontmatter.
 *
 * Two things are proved here:
 *
 * 1. **The frontmatter extension is additive.** A skill file written before
 *    Phase 4 (`name`, `description`, `tools`) parses exactly as it did, and
 *    the four new fields (`version`, `optional_tools`, `input_schema`,
 *    `output_format`) are descriptive only — **only `tools` narrows**.
 * 2. **The six starter skills are real.** They live in the vault's own
 *    layout, they parse, they name tools the server actually has, and a
 *    skill whose tool is unavailable says what it could not do instead of
 *    inventing findings.
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..", "..");
const SKILLS_DIR = join(REPO_ROOT, "skills");

async function readBundle(slug: string): Promise<StarterSkillBundle> {
  const content = await readFile(join(SKILLS_DIR, slug, "SKILL.md"), "utf8");
  return { slug, path: `skills/${slug}/SKILL.md`, content };
}

/** The body with its line breaks collapsed — the assertions read sentences. */
function flat(text: string): string {
  return text.replace(/\s+/g, " ");
}

describe("the extended frontmatter", () => {
  it("keeps parsing an old skill file exactly as before", () => {
    const old = `---
name: Research Brief
description: Write structured research briefs with citations.
tools:
  - web_search
  - fetch_page
---

Always cite sources.`;

    const parsed = parseSkillFile("skills/research-brief/SKILL.md", old);
    assert.ok(parsed);
    assert.equal(parsed.name, "Research Brief");
    assert.deepEqual(parsed.tools, ["web_search", "fetch_page"]);
    // The four new fields are simply empty on an old file.
    assert.equal(parsed.version, "");
    assert.deepEqual(parsed.optionalTools, []);
    assert.equal(parsed.inputSchema, "");
    assert.equal(parsed.outputFormat, "");
    assert.equal(parsed.body, "Always cite sources.");
  });

  it("reads the four new fields", () => {
    const file = `---
name: Website UX Audit
description: Audit a website's pages from the page text.
version: 1.0.0
tools:
  - fetch_page
optional_tools:
  - web_search
input_schema: One or more page URLs to audit.
output_format: A markdown audit, one section per page.
---

Body.`;

    const parsed = parseSkillFile("skills/website-ux-audit/SKILL.md", file);
    assert.ok(parsed);
    assert.equal(parsed.version, "1.0.0");
    assert.deepEqual(parsed.optionalTools, ["web_search"]);
    assert.equal(parsed.inputSchema, "One or more page URLs to audit.");
    assert.equal(parsed.outputFormat, "A markdown audit, one section per page.");
  });

  it("round-trips the four fields through compose → parse", () => {
    const original = parseSkillFile(
      "skills/seo-analysis/SKILL.md",
      `---
name: SEO Analysis
description: Analyse a page for on-page SEO.
version: 2.1.0
tools:
  - fetch_page
  - web_search
optional_tools:
  - search_notes
input_schema: The page URL and the target keyword.
output_format: A markdown audit with evidence.
---

Body.`,
    );
    assert.ok(original);

    const roundTrip = parseSkillFile(
      "skills/seo-analysis/SKILL.md",
      composeSkillFile(original),
    );
    assert.ok(roundTrip);
    assert.equal(roundTrip.version, original.version);
    assert.deepEqual(roundTrip.optionalTools, original.optionalTools);
    assert.equal(roundTrip.inputSchema, original.inputSchema);
    assert.equal(roundTrip.outputFormat, original.outputFormat);
    assert.deepEqual(roundTrip.tools, original.tools);
  });

  it("never lets optional_tools widen the tool set", () => {
    // `optional_tools` is descriptive: it says what the skill can make do
    // with, it never grants a tool the agent does not have.
    const narrowed = narrowToolSet(null, ["web_search", "fetch_page"], [
      "web_search",
      "fetch_page",
    ]);
    assert.deepEqual(narrowed, ["web_search", "fetch_page"]);

    // The narrowing itself is unchanged: only `tools` takes part in it.
    assert.deepEqual(narrowToolSet(null, ["web_search", "fetch_page"], []), null);
    assert.deepEqual(
      narrowToolSet(["fetch_page"], ["web_search", "fetch_page"], ["web_search"]),
      [],
      "a skill may narrow away every tool",
    );
  });
});

describe("the six starter skills", () => {
  it("are exactly the six the spec names", async () => {
    const entries = await readdir(SKILLS_DIR, { withFileTypes: true });
    const slugs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(slugs, [...STARTER_SKILL_SLUGS].sort());
    assert.deepEqual(
      [...STARTER_SKILL_SLUGS].sort(),
      [
        "code-review",
        "competitor-research",
        "ecommerce-prospect-research",
        "personalized-outreach",
        "seo-analysis",
        "website-ux-audit",
      ],
    );
  });

  it("each parse as a skill with a name and a description", async () => {
    for (const slug of STARTER_SKILL_SLUGS) {
      const bundle = await readBundle(slug);
      const parsed = parseSkillFile(bundle.path, bundle.content);
      assert.ok(parsed, `${slug} does not parse`);
      assert.ok(parsed.name.length > 0, `${slug} has no name`);
      assert.ok(parsed.description.length > 0, `${slug} has no description`);
      assert.ok(parsed.body.length > 100, `${slug} has no procedure`);
      assert.ok(parsed.version.length > 0, `${slug} has no version`);
      assert.ok(parsed.inputSchema.length > 0, `${slug} has no input schema`);
      assert.ok(parsed.outputFormat.length > 0, `${slug} has no output format`);
    }
  });

  it("only name tools the server actually has", async () => {
    const known = new Set(Object.keys(declarations));
    for (const slug of STARTER_SKILL_SLUGS) {
      const bundle = await readBundle(slug);
      const parsed = parseSkillFile(bundle.path, bundle.content);
      assert.ok(parsed);
      for (const tool of [...parsed.tools, ...parsed.optionalTools]) {
        assert.ok(known.has(tool), `${slug} names an unknown tool: ${tool}`);
      }
    }
  });

  it("the UX audit states the degradation instead of inventing findings", async () => {
    const bundle = await readBundle("website-ux-audit");
    const parsed = parseSkillFile(bundle.path, bundle.content);
    assert.ok(parsed);
    // Without a browser backend the audit can only work from the page text.
    assert.deepEqual(parsed.tools, ["fetch_page"]);
    assert.match(flat(parsed.body), /no browser backend/i);
    assert.match(flat(parsed.body), /mobile rendering/i);
    assert.match(
      flat(parsed.body),
      /never invent a visual, mobile or interaction finding/i,
    );
  });

  it("the code review states that it cannot run the tests", async () => {
    const bundle = await readBundle("code-review");
    const parsed = parseSkillFile(bundle.path, bundle.content);
    assert.ok(parsed);
    assert.match(flat(parsed.body), /no repository checkout/i);
    assert.match(flat(parsed.body), /running the tests/i);
  });

  it("the outreach skill never claims it sent anything", async () => {
    const bundle = await readBundle("personalized-outreach");
    const parsed = parseSkillFile(bundle.path, bundle.content);
    assert.ok(parsed);
    assert.match(flat(parsed.body), /no send tool/i);
    assert.match(flat(parsed.body), /must never write that a message was sent/i);
  });
});

describe("the seeding", () => {
  it("seeds a skill that the user does not have yet", async () => {
    const bundle = await readBundle("seo-analysis");
    const committed: string[] = [];
    const indexed: string[] = [];

    const results = await seedStarterSkills("user-1", [bundle], {
      isIndexed: async () => false,
      isInVault: async () => false,
      vaultConfigured: () => true,
      commit: async (path) => {
        committed.push(path);
        return { sha: "sha-1" };
      },
      index: async (_userId, parsed, _path, _sha) => {
        indexed.push(parsed.slug);
      },
    });

    assert.equal(results[0]?.action, "seeded");
    assert.equal(results[0]?.vaultCommitted, true);
    assert.deepEqual(committed, ["skills/seo-analysis/SKILL.md"]);
    assert.deepEqual(indexed, ["seo-analysis"]);
  });

  it("never overwrites a skill the user already has", async () => {
    const bundle = await readBundle("seo-analysis");
    let committed = 0;
    let indexed = 0;

    const results = await seedStarterSkills("user-1", [bundle], {
      isIndexed: async () => true,
      isInVault: async () => true,
      vaultConfigured: () => true,
      commit: async () => {
        committed += 1;
        return { sha: "sha-1" };
      },
      index: async () => {
        indexed += 1;
      },
    });

    assert.equal(results[0]?.action, "skipped");
    assert.equal(results[0]?.reason, "already-indexed");
    assert.equal(committed, 0, "the user's file was not overwritten");
    assert.equal(indexed, 0, "no duplicate row");
  });

  it("never overwrites a file that is in the vault but not in the index", async () => {
    const bundle = await readBundle("seo-analysis");
    let committed = 0;

    const results = await seedStarterSkills("user-1", [bundle], {
      isIndexed: async () => false,
      isInVault: async () => true,
      vaultConfigured: () => true,
      commit: async () => {
        committed += 1;
        return { sha: "sha-1" };
      },
      index: async () => {},
    });

    assert.equal(results[0]?.action, "skipped");
    assert.equal(results[0]?.reason, "already-in-the-vault");
    assert.equal(committed, 0);
  });

  it("is safe to run twice — the second run changes nothing", async () => {
    const bundle = await readBundle("seo-analysis");
    const indexed = new Set<string>();
    const committed: string[] = [];

    const deps = {
      isIndexed: async (_userId: string, slug: string) => indexed.has(slug),
      isInVault: async () => false,
      vaultConfigured: () => true,
      commit: async (path: string) => {
        committed.push(path);
        return { sha: "sha-1" };
      },
      index: async (_userId: string, parsed: { slug: string }) => {
        indexed.add(parsed.slug);
      },
    };

    const first = await seedStarterSkills("user-1", [bundle], deps);
    const second = await seedStarterSkills("user-1", [bundle], deps);

    assert.equal(first[0]?.action, "seeded");
    assert.equal(second[0]?.action, "skipped");
    assert.equal(second[0]?.reason, "already-indexed");
    assert.equal(committed.length, 1, "the file was committed once");
    assert.equal(indexed.size, 1, "there is one skill, not two");
  });

  it("refuses an invalid bundle instead of skipping it silently", async () => {
    await assert.rejects(
      () =>
        seedStarterSkills("user-1", [
          { slug: "broken", path: "skills/broken/SKILL.md", content: "no frontmatter" },
        ]),
      /invalid frontmatter/,
    );
  });

  it("treats only a 404 as a missing file", () => {
    assert.equal(
      isMissingVaultFile(new Error("GitHub API 404 for /repos/o/r/contents/x")),
      true,
    );
    assert.equal(isMissingVaultFile(new Error("GitHub API 401 for /repos/o/r")), false);
    assert.equal(isMissingVaultFile(new Error("network down")), false);
  });
});

describe("attaching the starter skills to a Bot", () => {
  it("attaches the skills additively", async () => {
    const assigned: Array<{ agentId: string; skillIds: string[] }> = [];
    const result = await assignStarterSkills(
      "user-1",
      "agent-1",
      ["seo-analysis", "code-review"],
      {
        skillIds: async (_userId, slugs) => slugs.map((slug) => `id-${slug}`),
        assign: async (_userId, agentId, skillIds) => {
          assigned.push({ agentId, skillIds });
        },
      },
    );

    assert.deepEqual(result.assigned, ["seo-analysis", "code-review"]);
    assert.equal(assigned.length, 1);
    assert.equal(assigned[0].agentId, "agent-1");
    // The Bot keeps the skills it already had — the assignment only adds.
    assert.deepEqual(assigned[0].skillIds, ["id-seo-analysis", "id-code-review"]);
  });

  it("attaches each skill once", async () => {
    const assigned: string[][] = [];
    await assignStarterSkills("user-1", "agent-1", ["seo-analysis", "seo-analysis"], {
      skillIds: async (_userId, slugs) => slugs.map((slug) => `id-${slug}`),
      assign: async (_userId, _agentId, skillIds) => {
        assigned.push(skillIds);
      },
    });

    assert.deepEqual(assigned[0], ["id-seo-analysis"]);
  });

  it("does nothing when no skill is named", async () => {
    let called = 0;
    await assignStarterSkills("user-1", "agent-1", [], {
      skillIds: async () => {
        called += 1;
        return [];
      },
      assign: async () => {
        called += 1;
      },
    });
    assert.equal(called, 0);
  });
});
