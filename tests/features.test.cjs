"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const F = require("../features.js");

test("chapter ratings accept 1..10 and round to tenths", () => {
  assert.equal(F.chapterRating(8.76), 8.8);
  assert.equal(F.chapterRating(1), 1);
  for (const value of [0, 10.1, NaN, Infinity, "8"]) assert.equal(F.chapterRating(value), null);
});

test("journal sanitizes invalid records and caps text length", () => {
  const entries = F.journal([
    { id: "ok", ts: 100, chapter: 12, text: "note", rating: 8.76, spoiler: 1 },
    { id: "bad-ts", ts: NaN, chapter: 1, text: "bad" },
    { id: "bad-chapter", ts: 101, chapter: -1, text: "bad" },
    { id: "empty", ts: 102, chapter: 2, text: "" },
    { id: "long", ts: 103, chapter: 3, text: "x".repeat(2500) }
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].rating, 8.8);
  assert.equal(entries[0].spoiler, true);
  assert.equal(entries[1].text.length, 2000);
});

test("chapter score history keeps the earliest rating per chapter", () => {
  const history = [
    { id: "later", ts: 200, chapter: 4, rating: 9, text: "" },
    { id: "first", ts: 100, chapter: 4, rating: 7.5, text: "" },
    { id: "other", ts: 150, chapter: 2, rating: 8, text: "" }
  ];
  assert.deepEqual(F.chapterScores(history).map(x => [x.chapter, x.rating]), [[2, 8], [4, 7.5]]);
  assert.equal(F.hasChapterRating(history, 4), true);
  assert.equal(F.hasChapterRating(history, 99), false);
});

test("reading progress falls back to the highest journal chapter and rejects unsafe URLs", () => {
  const result = F.readingProgress({ journal: [
    { id: "a", ts: 1, chapter: 8, text: "x" },
    { id: "b", ts: 2, chapter: 21, text: "x" }
  ], reading: { chapter: -1, url: "javascript:alert(1)", updatedAt: -2 } });
  assert.equal(result.chapter, 21);
  assert.equal(result.url, "");
  assert.equal(result.updatedAt, -2);
  assert.equal(F.readingUrl("https://example.com/read"), "https://example.com/read");
  assert.equal(F.readingUrl("https://user:pass@example.com/"), "");
});

test("catalog import parser handles entries and maps statuses", () => {
  const xml = '<myanimelist><manga><manga_title><![CDATA[Title A]]></manga_title><my_read_chapters>12</my_read_chapters><my_score>8</my_score><my_status>Completed</my_status></manga></myanimelist>';
  const parsed = F.parseMalXml(xml);
  assert.equal(parsed.error, "");
  assert.equal(parsed.entries.length, 1);
  assert.deepEqual(
    { title: parsed.entries[0].title, progress: parsed.entries[0].progress, score: parsed.entries[0].score, status: parsed.entries[0].status },
    { title: "Title A", progress: 12, score: 8, status: "done" }
  );
  assert.equal(F.parseMalXml("not xml").error, "format");
});

test("catalog duplicate detection catches IDs, normalized names and duplicates in import", () => {
  const result = F.splitKnownEntries([
    { title: "Existing title", anilistId: 10 },
    { title: "New title", anilistId: 11 },
    { title: "NEW-TITLE", anilistId: 12 }
  ], [{ title: "Existing Title", anilistId: 10, altTitles: {} }]);
  assert.equal(result.known.length, 2);
  assert.equal(result.fresh.length, 1);
  assert.equal(result.fresh[0].title, "New title");
});

test("journey cleanup filters invalid feedback, goals and duels", () => {
  const result = F.cleanJourney({
    feedback: [
      { id: 1, action: "like", ts: 100, genres: ["Fantasy"] },
      { id: 1, action: "hide", ts: 200, genres: ["Mystery"] },
      { id: 2, action: "unknown", ts: 300 }
    ],
    goals: [{ id: "not-a-goal", started: 100 }],
    duels: [
      { a: "a", b: "b", winner: "a" },
      { a: "x", b: "x", winner: "x" }
    ]
  });
  assert.equal(result.feedback.length, 1);
  assert.equal(result.feedback[0].action, "hide");
  assert.equal(result.goals.length, 0);
  assert.equal(result.duels.length, 1);
});

test("shop ownership is limited by earned currency and excludes unknown items", () => {
  const owned = F.cleanShop({ "theme-dusk": 1, "not-a-real-item": 1 }, 150);
  assert.deepEqual(Object.keys(owned), ["theme-dusk"]);
  assert.equal(F.coinBalance(200, owned), 50);
});

test("reading recommendations exclude plan and dropped titles", () => {
  const result = F.recentReading([
    { id: "plan", status: "plan", rated: false },
    { id: "drop", status: "dropped", rated: true },
    { id: "read", status: "reading", rated: false, journal: [{ id: "j", ts: 100, chapter: 1, text: "note" }] }
  ]);
  assert.deepEqual(result.map(x => x.id), ["read"]);
});
