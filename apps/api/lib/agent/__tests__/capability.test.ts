import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCapabilityCard,
  capabilityCardSection,
  checkCapability,
  CORE_TOOLS,
  loadCapabilityCards,
  summarizeTools,
  type CapabilityCard,
} from "@/lib/agent/capability";
import { buildDelegationPlan } from "@/lib/agent/delegation";
import { ProposedBriefSchema, type ProposedBrief } from "@/lib/agent/brief";
import type { SpecialistPool } from "@/lib/agent/roster";
import { buildDelegatePrompt } from "@/lib/agent/supervisor";
import { CHILD_FORBIDDEN_TOOLS } from "@/lib/policy/tools";

/**
 * The capability cards and the capability refusal (checklist 4.3/4.4).
 *
 * Two things are proved here:
 *
 * 1. **The card is all the lead may know** — the name, the role, the
 *    skills and a short tool summary. No `system_prompt`, no memory, no Bot
 *    outside the pool.
 * 2. **The two refusals are distinct** — a Bot outside the roster is an
 *    **access** refusal, a Bot that lacks the brief's skill or tool is a
 *    **capability** refusal.
 */

const RESEARCHER: CapabilityCard = buildCapabilityCard({
  agentId: "agent-research",
  name: "Researcher",
  role: "facts",
  skills: [
    {
      slug: "seo-analysis",
      name: "SEO Analysis",
      description: "Analyse a page for on-page SEO.",
    },
  ],
  remoteTools: ["mcp_composio_gmail_read_mail"],
});

const ANALYST: CapabilityCard = buildCapabilityCard({
  agentId: "agent-analyst",
  name: "Analyst",
  role: "ux",
  skills: [],
});

const OUTREACH: CapabilityCard = buildCapabilityCard({
  agentId: "agent-outreach",
  name: "Outreach",
  role: "email",
  skills: [],
  remoteTools: ["mcp_composio_gmail_send_email"],
});

function pool(...ids: string[]): SpecialistPool {
  const all = [
    { id: "agent-research", name: "Researcher", role: "facts" },
    { id: "agent-analyst", name: "Analyst", role: "ux" },
    { id: "agent-outreach", name: "Outreach", role: "email" },
  ];
  return {
    source: "roster",
    specialists: all.filter((agent) => ids.includes(agent.id)),
  };
}

function proposal(overrides: Partial<ProposedBrief> = {}): ProposedBrief {
  return ProposedBriefSchema.parse({
    agentId: "agent-research",
    objective: "Research the market",
    ...overrides,
  });
}

const STAGES = [{ name: "Research", dependsOnStages: [] }];

describe("the capability card", () => {
  it("carries the name, the role, the skills and a short tool summary", () => {
    assert.equal(RESEARCHER.name, "Researcher");
    assert.equal(RESEARCHER.role, "facts");
    assert.deepEqual(RESEARCHER.skills.map((skill) => skill.slug), ["seo-analysis"]);
    // The summary names the core tools and the Bot's own remote tools.
    assert.match(RESEARCHER.toolSummary, /web_search/);
    assert.match(RESEARCHER.toolSummary, /mcp_composio_gmail_read_mail/);
    // The task/schedule tools are the same for every Bot — they are counted.
    assert.match(RESEARCHER.toolSummary, /\+\d+ task\/schedule tools/);
  });

  it("never offers a tool a child may not call", () => {
    // `start_background_run` is forbidden for a delegated child, so a card
    // must not offer it — and a brief that asks for it is refused.
    for (const tool of CHILD_FORBIDDEN_TOOLS) {
      assert.equal(RESEARCHER.tools.includes(tool), false);
    }
  });

  it("keeps the core tools on every card", () => {
    for (const tool of CORE_TOOLS) {
      assert.equal(RESEARCHER.tools.includes(tool), true);
      assert.equal(ANALYST.tools.includes(tool), true);
    }
  });

  it("summarizes a tool list without repeating it", () => {
    assert.equal(summarizeTools([]), "no tools");
    // The core tools keep the card's order; the rest is counted.
    assert.equal(
      summarizeTools(["fetch_page", "web_search", "web_search"]),
      "web_search, fetch_page",
    );
  });
});

describe("the delegate prompt", () => {
  const prompt = buildDelegatePrompt({
    goal: "Grow the business",
    cards: [RESEARCHER, OUTREACH],
  });

  it("shows a capability card per Bot of the pool", () => {
    assert.match(prompt, /agent-research — Researcher \(facts\)/);
    assert.match(prompt, /Skills: seo-analysis — Analyse a page for on-page SEO\./);
    assert.match(prompt, /Tools: /);
    assert.match(prompt, /agent-outreach — Outreach \(email\)/);
  });

  it("never names a Bot outside the pool", () => {
    // The analyst is not on a card, so the lead never sees it.
    assert.equal(prompt.includes("agent-analyst"), false);
    assert.equal(prompt.includes("Analyst"), false);
  });

  it("carries no system prompt and no memory", () => {
    // The cards are built from a fixed column list that has no
    // `system_prompt`, and a card never reads a memory. (The memory
    // *tools* are named — a tool name is not a memory.)
    assert.equal(/system[_ ]prompt/i.test(prompt), false);
    assert.equal(/private memory|memory_refs|Memories:/i.test(prompt), false);
  });

  it("tells the lead that a brief may not ask for what a Bot lacks", () => {
    assert.match(prompt, /is refused/);
  });
});

describe("the capability check", () => {
  it("accepts a brief the Bot can do", () => {
    const result = checkCapability(RESEARCHER, {
      skills: ["seo-analysis"],
      tools: ["web_search", "mcp_composio_gmail_read_mail"],
    });
    assert.equal(result.ok, true);
  });

  it("refuses a brief that needs a skill the Bot does not have", () => {
    const result = checkCapability(ANALYST, { skills: ["seo-analysis"] });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.deepEqual(result.missingSkills, ["seo-analysis"]);
    assert.deepEqual(result.missingTools, []);
    assert.match(result.message, /does not have the skill\(s\) seo-analysis/);
    assert.match(result.message, /capability/);
  });

  it("refuses a brief that needs a tool the Bot does not have", () => {
    const result = checkCapability(ANALYST, {
      tools: ["mcp_composio_gmail_send_email"],
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.deepEqual(result.missingTools, ["mcp_composio_gmail_send_email"]);
    assert.match(result.message, /does not have the tool\(s\)/);
  });

  it("refuses a brief that names a tool no child may call", () => {
    const result = checkCapability(RESEARCHER, {
      tools: ["start_background_run"],
    });
    assert.equal(result.ok, false);
  });
});

describe("the two refusals", () => {
  it("an access refusal is a Bot outside the roster", () => {
    const result = buildDelegationPlan({
      proposals: [proposal({ agentId: "agent-outsider" })],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      cards: [RESEARCHER, ANALYST],
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.equal(result.refusals.length, 1);
    assert.equal(result.refusals[0].reason, "not_in_pool");
    assert.match(result.refusals[0].message, /access/);
  });

  it("a capability refusal is a Bot that lacks the brief's skill", () => {
    const result = buildDelegationPlan({
      proposals: [proposal({ agentId: "agent-analyst", skills: ["seo-analysis"] })],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      cards: [RESEARCHER, ANALYST],
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.equal(result.refusals.length, 1);
    assert.equal(result.refusals[0].reason, "capability");
    assert.equal(result.refusals[0].agentId, "agent-analyst");
    assert.match(result.refusals[0].message, /capability/);
    // The refused brief never became a child. (The plan may still pad the
    // pool with a generic brief for the second specialist — that one asks
    // for no skill and no tool, so it is not a capability refusal.)
    const analyst = result.plan.children.find(
      (child) => child.agentId === "agent-analyst",
    );
    assert.deepEqual(analyst?.brief.skills, []);
  });

  it("a capability refusal is a Bot that lacks the brief's tool", () => {
    const result = buildDelegationPlan({
      proposals: [
        proposal({
          agentId: "agent-analyst",
          allowedTools: ["mcp_composio_gmail_send_email"],
        }),
      ],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      cards: [RESEARCHER, ANALYST],
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.equal(result.refusals.length, 1);
    assert.equal(result.refusals[0].reason, "capability");
  });

  it("a brief the Bot can do is not refused", () => {
    const result = buildDelegationPlan({
      proposals: [
        proposal({
          agentId: "agent-research",
          skills: ["seo-analysis"],
          allowedTools: ["web_search"],
        }),
      ],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      cards: [RESEARCHER, ANALYST],
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.deepEqual(result.refusals, []);
    assert.equal(result.plan.children[0].agentId, "agent-research");
  });
});

describe("the card loader", () => {
  it("builds one card per specialist of the pool", async () => {
    const cards = await loadCapabilityCards(
      "user-1",
      [{ id: "agent-research", name: "Researcher", role: "facts" }],
      {
        listSkills: async () => [
          { slug: "seo-analysis", name: "SEO Analysis", description: "Analyse a page." },
        ],
        listRemoteTools: async () => ["mcp_composio_gmail_read_mail"],
      },
    );

    assert.equal(cards.length, 1);
    assert.equal(cards[0].agentId, "agent-research");
    assert.deepEqual(cards[0].skills.map((skill) => skill.slug), ["seo-analysis"]);
    assert.match(cards[0].toolSummary, /mcp_composio_gmail_read_mail/);
  });

  it("keeps a Bot whose capability could not be read", async () => {
    // A transient read failure must never remove a Bot from the pool.
    const cards = await loadCapabilityCards(
      "user-1",
      [{ id: "agent-research", name: "Researcher", role: null }],
      {
        listSkills: async () => {
          throw new Error("the database is briefly unavailable");
        },
        listRemoteTools: async () => {
          throw new Error("the database is briefly unavailable");
        },
      },
    );

    assert.equal(cards.length, 1);
    assert.deepEqual(cards[0].skills, []);
  });
});
