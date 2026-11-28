import assert from "node:assert/strict";
import { test } from "node:test";

import { effectiveTools, briefCeiling, type ToolAllowance } from "../tools";

// --- Table-driven intersection cases (checklist 3.1) -----------------------

const table: Array<{
  name: string;
  child: ToolAllowance;
  ceiling: ToolAllowance;
  brief: ToolAllowance;
  expected: string[] | null;
}> = [
  {
    name: "all three sources unconstrained → no restriction",
    child: null,
    ceiling: null,
    brief: null,
    expected: null,
  },
  {
    name: "undefined is treated like unconstrained",
    child: undefined,
    ceiling: undefined,
    brief: undefined,
    expected: null,
  },
  {
    name: "only child permissions constrain",
    child: ["b", "a"],
    ceiling: null,
    brief: null,
    expected: ["a", "b"],
  },
  {
    name: "only the parent ceiling constrains",
    child: null,
    ceiling: ["fetch_page", "web_search"],
    brief: null,
    expected: ["fetch_page", "web_search"],
  },
  {
    name: "only the brief constrains",
    child: null,
    ceiling: null,
    brief: ["read_note"],
    expected: ["read_note"],
  },
  {
    name: "child ∩ ceiling",
    child: ["a", "b", "c"],
    ceiling: ["b", "c", "d"],
    brief: null,
    expected: ["b", "c"],
  },
  {
    name: "child ∩ brief",
    child: ["a", "b"],
    ceiling: null,
    brief: ["b", "c"],
    expected: ["b"],
  },
  {
    name: "ceiling ∩ brief",
    child: null,
    ceiling: ["a", "b"],
    brief: ["b", "c"],
    expected: ["b"],
  },
  {
    name: "three-way intersection",
    child: ["a", "b", "c", "d"],
    ceiling: ["b", "c", "d", "e"],
    brief: ["c", "d", "e", "f"],
    expected: ["c", "d"],
  },
  {
    name: "a brief wider than the ceiling cannot widen it",
    child: ["a", "b", "c"],
    ceiling: ["a", "b"],
    brief: ["a", "b", "c", "d"],
    expected: ["a", "b"],
  },
  {
    name: "a brief narrower than the ceiling narrows further",
    child: ["a", "b", "c"],
    ceiling: ["a", "b", "c"],
    brief: ["b"],
    expected: ["b"],
  },
  {
    name: "a child narrower than the ceiling keeps the child's limit",
    child: ["a"],
    ceiling: ["a", "b", "c"],
    brief: ["a", "b", "c"],
    expected: ["a"],
  },
  {
    name: "an empty brief means nothing is allowed",
    child: ["a", "b"],
    ceiling: ["a", "b"],
    brief: [],
    expected: [],
  },
  {
    name: "an empty ceiling means nothing is allowed",
    child: ["a", "b"],
    ceiling: [],
    brief: ["a", "b"],
    expected: [],
  },
  {
    name: "disjoint sources allow nothing",
    child: ["a"],
    ceiling: ["b"],
    brief: ["c"],
    expected: [],
  },
  {
    name: "duplicates are removed",
    child: ["b", "a", "b"],
    ceiling: ["a", "a", "b"],
    brief: ["b", "a", "b"],
    expected: ["a", "b"],
  },
  {
    name: "output order is deterministic regardless of input order",
    child: ["c", "b", "a"],
    ceiling: ["a", "c", "b"],
    brief: ["b", "a", "c"],
    expected: ["a", "b", "c"],
  },
];

for (const row of table) {
  test(`effectiveTools: ${row.name}`, () => {
    assert.deepEqual(
      effectiveTools(row.child, row.ceiling, row.brief),
      row.expected,
    );
  });
}

// --- The non-widening property (output ⊆ each constrained input) -----------

test("the result is a subset of every constrained input (never widens)", () => {
  for (const row of table) {
    const result = effectiveTools(row.child, row.ceiling, row.brief);
    if (result === null) continue;
    const inputs = [row.child, row.ceiling, row.brief].filter(
      (input): input is readonly string[] => input != null,
    );
    for (const input of inputs) {
      const allowed = new Set(input);
      for (const tool of result) {
        assert.ok(
          allowed.has(tool),
          `"${tool}" leaked past a constraining input in case: ${row.name}`,
        );
      }
    }
  }
});

test("a tool present in only one source never survives the intersection", () => {
  const onlyInBrief = effectiveTools(["a"], ["a"], ["a", "z"]);
  assert.deepEqual(onlyInBrief, ["a"]);
  const onlyInChild = effectiveTools(["a", "z"], ["a"], ["a"]);
  assert.deepEqual(onlyInChild, ["a"]);
  const onlyInCeiling = effectiveTools(["a"], ["a", "z"], ["a"]);
  assert.deepEqual(onlyInCeiling, ["a"]);
});

test("an unconstrained source does not disturb a constrained one", () => {
  assert.deepEqual(effectiveTools(null, null, ["x", "y"]), ["x", "y"]);
  assert.deepEqual(effectiveTools(["x"], undefined, null), ["x"]);
});

// --- The stored brief ceiling ----------------------------------------------

test("briefCeiling: an empty or missing list means no restriction", () => {
  assert.equal(briefCeiling([]), null);
  assert.equal(briefCeiling(null), null);
  assert.equal(briefCeiling(undefined), null);
});

test("briefCeiling: a non-empty list is the ceiling", () => {
  assert.deepEqual(briefCeiling(["web_search", "fetch_page"]), [
    "web_search",
    "fetch_page",
  ]);
});
