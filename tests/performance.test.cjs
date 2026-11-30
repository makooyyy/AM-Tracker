"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const F = require("../features.js");

test("recent-reading ranking remains responsive on a large library", () => {
  const library = Array.from({ length: 1500 }, (_, i) => ({
    id: String(i),
    status: i % 17 === 0 ? "plan" : "reading",
    rated: false,
    journal: Array.from({ length: 30 }, (_, j) => ({
      id: i + "-" + j,
      chapter: j + 1,
      ts: 1_700_000_000_000 + i * 1000 + j,
      text: j % 3 === 0 ? "note" : ""
    }))
  }));
  const start = performance.now();
  const result = F.recentReading(library);
  const elapsed = performance.now() - start;
  assert.equal(result.length, 5);
  assert.deepEqual(result.map(x => x.id), ["1499", "1498", "1497", "1495", "1494"]);
  // A generous ceiling catches accidental quadratic work without depending on
  // a particular GitHub runner's exact CPU speed.
  assert.ok(elapsed < 2500, "recent-reading took " + elapsed.toFixed(1) + "ms");
});

test("recent-reading keeps stable order for equal timestamps", () => {
  const library = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    status: "reading",
    rated: true,
    lastRatedAt: 12345,
    journal: []
  }));
  assert.deepEqual(F.recentReading(library).map(x => x.id), ["0", "1", "2", "3", "4"]);
});
