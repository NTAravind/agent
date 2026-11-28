import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DELEGATION_CAPS } from "@/lib/policy/caps";
import { fanOutWaves, sizeFanOut } from "@/lib/policy/sizing";

/**
 * The fan-out sizing table (ADR §4, checklist 3.14).
 *
 * The expected numbers are written out literally — they are the decisions,
 * not a re-run of the formula:
 *
 * - N×S ≤ 25 → per-item children (one child per item per stage).
 * - otherwise → batched: `B_max = floor(25/S)`, `b = ceil(N/B_max)`,
 *   `B = ceil(N/b)` children per stage.
 *
 * The total never exceeds 25 and no wave exceeds 4 children.
 */

type Expected = {
  perItem: boolean;
  itemsPerChild: number;
  childrenPerStage: number;
  totalChildren: number;
  wavesPerStage: number;
};

const table: Array<{ items: number; stages: number; expected: Expected }> = [
  { items: 1, stages: 1, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 1, totalChildren: 1, wavesPerStage: 1 } },
  { items: 1, stages: 2, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 1, totalChildren: 2, wavesPerStage: 1 } },
  { items: 1, stages: 3, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 1, totalChildren: 3, wavesPerStage: 1 } },

  { items: 4, stages: 1, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 4, totalChildren: 4, wavesPerStage: 1 } },
  { items: 4, stages: 2, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 4, totalChildren: 8, wavesPerStage: 1 } },
  { items: 4, stages: 3, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 4, totalChildren: 12, wavesPerStage: 1 } },

  { items: 5, stages: 1, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 5, totalChildren: 5, wavesPerStage: 2 } },
  { items: 5, stages: 2, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 5, totalChildren: 10, wavesPerStage: 2 } },
  { items: 5, stages: 3, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 5, totalChildren: 15, wavesPerStage: 2 } },

  { items: 20, stages: 1, expected: { perItem: true, itemsPerChild: 1, childrenPerStage: 20, totalChildren: 20, wavesPerStage: 5 } },
  { items: 20, stages: 2, expected: { perItem: false, itemsPerChild: 2, childrenPerStage: 10, totalChildren: 20, wavesPerStage: 3 } },
  { items: 20, stages: 3, expected: { perItem: false, itemsPerChild: 3, childrenPerStage: 7, totalChildren: 21, wavesPerStage: 2 } },

  { items: 40, stages: 1, expected: { perItem: false, itemsPerChild: 2, childrenPerStage: 20, totalChildren: 20, wavesPerStage: 5 } },
  { items: 40, stages: 2, expected: { perItem: false, itemsPerChild: 4, childrenPerStage: 10, totalChildren: 20, wavesPerStage: 3 } },
  { items: 40, stages: 3, expected: { perItem: false, itemsPerChild: 5, childrenPerStage: 8, totalChildren: 24, wavesPerStage: 2 } },
];

describe("fan-out sizing", () => {
  for (const row of table) {
    it(`N=${row.items}, S=${row.stages} → ${row.expected.totalChildren} children in ${row.expected.wavesPerStage} wave(s) per stage`, () => {
      const sizing = sizeFanOut(row.items, row.stages);
      assert.equal(sizing.perItem, row.expected.perItem);
      assert.equal(sizing.itemsPerChild, row.expected.itemsPerChild);
      assert.equal(sizing.childrenPerStage, row.expected.childrenPerStage);
      assert.equal(sizing.totalChildren, row.expected.totalChildren);
      assert.equal(sizing.wavesPerStage, row.expected.wavesPerStage);
    });
  }

  it("never exceeds the total children budget", () => {
    for (const row of table) {
      const sizing = sizeFanOut(row.items, row.stages);
      assert.ok(
        sizing.totalChildren <= DELEGATION_CAPS.maxChildrenPerTask,
        `N=${row.items}, S=${row.stages} produced ${sizing.totalChildren} children`,
      );
    }
  });

  it("never puts more than four briefs in one delegate call", () => {
    for (const row of table) {
      const sizing = sizeFanOut(row.items, row.stages);
      for (const wave of fanOutWaves(sizing.childrenPerStage)) {
        assert.ok(wave.length <= DELEGATION_CAPS.maxParallelChildren);
      }
    }
  });

  it("every item is covered by exactly one child per stage", () => {
    for (const row of table) {
      const sizing = sizeFanOut(row.items, row.stages);
      assert.equal(
        sizing.childrenPerStage * sizing.itemsPerChild >= row.items,
        true,
        `N=${row.items}, S=${row.stages} does not cover every item`,
      );
      assert.equal(
        sizing.itemsPerChild * (sizing.childrenPerStage - 1) < row.items,
        true,
        `N=${row.items}, S=${row.stages} adds a child too many`,
      );
    }
  });

  it("the waves of a stage cover its children exactly once", () => {
    const sizing = sizeFanOut(20, 2);
    const waves = fanOutWaves(sizing.childrenPerStage);
    assert.equal(waves.length, sizing.wavesPerStage);
    assert.deepEqual(
      waves.flat(),
      Array.from({ length: sizing.childrenPerStage }, (_, index) => index),
    );
    assert.deepEqual(waves.map((wave) => wave.length), [4, 4, 2]);
  });

  it("a per-item fan-out keeps one child per item", () => {
    const sizing = sizeFanOut(4, 1);
    assert.equal(sizing.perItem, true);
    assert.equal(sizing.itemsPerChild, 1);
    assert.deepEqual(fanOutWaves(sizing.childrenPerStage), [[0, 1, 2, 3]]);
  });

  it("rejects nonsense input", () => {
    assert.throws(() => sizeFanOut(0, 1), /positive integer/);
    assert.throws(() => sizeFanOut(1, 0), /positive integer/);
    assert.throws(() => sizeFanOut(1.5, 1), /positive integer/);
    assert.throws(() => fanOutWaves(-1), /non-negative integer/);
    assert.throws(() => fanOutWaves(4, 0), /positive integer/);
  });
});
