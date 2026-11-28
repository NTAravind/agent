import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  canDelegateTo,
  loadSpecialistPool,
  resolveSpecialistPool,
  type PoolAgent,
  type RosterClient,
} from "@/lib/agent/roster";

/**
 * The delegation roster (ADR §5, checklist 3.17).
 *
 * The pool = the rostered Bots. With no roster rows the supervisor keeps the
 * legacy open pool (Q19).
 */

const RESEARCHER: PoolAgent = {
  id: "agent-research",
  name: "Researcher",
  role: "facts",
  model: null,
};
const ANALYST: PoolAgent = {
  id: "agent-analyst",
  name: "Analyst",
  role: "ux",
  model: null,
};
const LEAD: PoolAgent = {
  id: "agent-lead",
  name: "Lead",
  role: null,
  model: null,
  is_supervisor: true,
};

describe("specialist pool", () => {
  it("an empty roster keeps the legacy open pool", () => {
    const pool = resolveSpecialistPool({
      roster: [],
      rosterAgents: [],
      openPoolAgents: [RESEARCHER, ANALYST],
    });
    assert.equal(pool.source, "open");
    assert.deepEqual(
      pool.specialists.map((specialist) => specialist.id),
      ["agent-research", "agent-analyst"],
    );
  });

  it("a roster holds exactly the rostered Bots", () => {
    const pool = resolveSpecialistPool({
      roster: [{ agent_id: "agent-analyst" }],
      rosterAgents: [RESEARCHER, ANALYST],
      openPoolAgents: [RESEARCHER, ANALYST],
    });
    assert.equal(pool.source, "roster");
    assert.deepEqual(
      pool.specialists.map((specialist) => specialist.id),
      ["agent-analyst"],
    );
  });

  it("the roster's order wins", () => {
    const pool = resolveSpecialistPool({
      roster: [{ agent_id: "agent-analyst" }, { agent_id: "agent-research" }],
      rosterAgents: [RESEARCHER, ANALYST],
      openPoolAgents: [],
    });
    assert.deepEqual(
      pool.specialists.map((specialist) => specialist.id),
      ["agent-analyst", "agent-research"],
    );
  });

  it("a roster entry that points at a missing Bot is dropped", () => {
    const pool = resolveSpecialistPool({
      roster: [{ agent_id: "gone" }, { agent_id: "agent-research" }],
      rosterAgents: [RESEARCHER],
      openPoolAgents: [],
    });
    assert.deepEqual(
      pool.specialists.map((specialist) => specialist.id),
      ["agent-research"],
    );
  });

  it("a lead is never a specialist", () => {
    const pool = resolveSpecialistPool({
      roster: [{ agent_id: "agent-lead" }, { agent_id: "agent-research" }],
      rosterAgents: [LEAD, RESEARCHER],
      openPoolAgents: [],
    });
    assert.deepEqual(
      pool.specialists.map((specialist) => specialist.id),
      ["agent-research"],
    );
  });

  it("canDelegateTo answers for the pool only", () => {
    const pool = resolveSpecialistPool({
      roster: [{ agent_id: "agent-research" }],
      rosterAgents: [RESEARCHER],
      openPoolAgents: [RESEARCHER, ANALYST],
    });
    assert.equal(canDelegateTo(pool, "agent-research"), true);
    assert.equal(canDelegateTo(pool, "agent-analyst"), false);
  });
});

// --- The loader (the queries behind the rule) ------------------------------

type TableResult = Record<string, unknown[]>;

function fakeClient(tables: TableResult) {
  const calls: Array<{ table: string; op: string; args: unknown[] }> = [];
  const client = {
    from(table: string) {
      calls.push({ table, op: "from", args: [table] });
      const chain = {
        select(...args: unknown[]) {
          calls.push({ table, op: "select", args });
          return chain;
        },
        eq(...args: unknown[]) {
          calls.push({ table, op: "eq", args });
          return chain;
        },
        in(...args: unknown[]) {
          calls.push({ table, op: "in", args });
          return chain;
        },
        order(...args: unknown[]) {
          calls.push({ table, op: "order", args });
          return chain;
        },
        limit(...args: unknown[]) {
          calls.push({ table, op: "limit", args });
          return chain;
        },
        then(
          onfulfilled?: ((value: { data: unknown[] | null; error: null }) => unknown) | null,
          onrejected?: ((reason: unknown) => unknown) | null,
        ) {
          return Promise.resolve({
            data: tables[table] ?? [],
            error: null,
          }).then(onfulfilled, onrejected);
        },
      };
      return chain;
    },
  } as unknown as RosterClient;
  return { client, calls };
}

describe("pool loader", () => {
  it("asks the roster first and falls back to the open pool", async () => {
    const fake = fakeClient({
      agent_roster: [],
      agents: [RESEARCHER, ANALYST],
    });
    const pool = await loadSpecialistPool("user-1", "agent-lead", {
      client: fake.client,
    });
    assert.equal(pool.source, "open");
    assert.deepEqual(
      pool.specialists.map((specialist) => specialist.id),
      ["agent-research", "agent-analyst"],
    );
    const rosterQuery = fake.calls.find((call) => call.table === "agent_roster");
    assert.ok(rosterQuery);
    const eq = fake.calls.find(
      (call) => call.table === "agent_roster" && call.op === "eq",
    );
    assert.deepEqual(eq?.args, ["owner_agent_id", "agent-lead"]);
  });

  it("a rostered pool contains exactly the rostered Bots", async () => {
    const fake = fakeClient({
      agent_roster: [{ agent_id: "agent-analyst", created_at: "2026-01-01" }],
      agents: [RESEARCHER, ANALYST],
    });
    const pool = await loadSpecialistPool("user-1", "agent-lead", {
      client: fake.client,
    });
    assert.equal(pool.source, "roster");
    assert.deepEqual(
      pool.specialists.map((specialist) => specialist.id),
      ["agent-analyst"],
    );
    // The agents query is narrowed to the roster's ids.
    const inCall = fake.calls.find(
      (call) => call.table === "agents" && call.op === "in",
    );
    assert.deepEqual(inCall?.args, ["id", ["agent-analyst"]]);
  });

  it("a run without an agent gets the open pool", async () => {
    const fake = fakeClient({
      agent_roster: [{ agent_id: "agent-analyst" }],
      agents: [RESEARCHER, ANALYST],
    });
    const pool = await loadSpecialistPool("user-1", null, { client: fake.client });
    assert.equal(pool.source, "open");
    assert.equal(
      fake.calls.some((call) => call.table === "agent_roster"),
      false,
    );
  });
});
