"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const F = require("../features.js");

test("catalog indexes library titles once and keeps the first matching book", () => {
  let reads = 0;
  const library = Array.from({length: 1500}, (_, i) => ({
    anilistId: String(i).padStart(5, "0"),
    get title() { reads++; return "Тайтл " + i; },
    altTitles: {english: "Book " + i}
  }));
  const match = F.mediaMatcher(library, true);
  for (let i = 0; i < 100; i++) {
    assert.equal(match({id: 3000 + i, title: {english: "Another " + i}}), undefined);
  }
  assert.equal(match({id: 117}), library[117]);
  assert.equal(match({id: 117, synonyms: ["BOOK-27"]}), library[27]);
  assert.equal(match({id: 117, title: {native: "ТАЙТЛ-120"}}), library[117]);
  assert.equal(reads, library.length);
});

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


test("startup defers changelog, optional artwork and Supabase-unused Firestore code", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = path.resolve(__dirname, "..");
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const html = read("index.html");
  const app = read("app.js");
  const sync = read("sync.js");
  const sw = read("service-worker.js");

  assert.doesNotMatch(html, /<script[^>]+changelog\.js/i);
  assert.match(app, /function ensureChangelogLoaded\(\)/);
  assert.match(app, /CURRENT_CHANGELOG_VERSION/);
  assert.match(app, /function cloneStorageValue\(value\)/);
  assert.match(app, /goalsProcessedRevision === goalsRevision/);
  assert.match(app, /img\.decoding = "async"/);
  assert.match(sync, /useSupabase \? Promise\.resolve\(null\) : import\(CDN_BASE \+ "firebase-firestore\.js"\)/);
  assert.match(sync, /function noteChange\(\) \{ localChangesPending = true; \}/);
  assert.match(sync, /if \(localChangesPending\) \{\s*detect\(\);\s*localChangesPending = false;/);
  const install = /self\.addEventListener\("install"[\s\S]*?self\.addEventListener\("activate"/.exec(sw);
  assert.ok(install, "service-worker install handler is present");
  assert.match(install[0], /CORE_ASSETS\.map/);
  assert.doesNotMatch(install[0], /OPTIONAL_ASSETS/);
  assert.match(sw, /type === "CACHE_OPTIONAL_ASSETS"/);
  assert.match(sw, /OPTIONAL_ASSETS\.slice\(index, index \+ 6\)/);
  assert.match(app, /type:'CACHE_OPTIONAL_ASSETS'/);
});


test("library search toggle refreshes only the original controls and keeps title cards mounted", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const refreshStart = app.indexOf("function refreshLibrarySearchChrome()");
  const toggleStart = app.indexOf("function toggleLibrarySearch()");
  const panelStart = app.indexOf("function attachFastLibrarySearchPanel(");
  const bindStart = app.indexOf("function bindLibrarySearch(");
  const handlersStart = app.indexOf("function attachHandlers(");
  assert.ok(refreshStart >= 0 && toggleStart > refreshStart && panelStart > toggleStart && handlersStart > panelStart);
  const refresh = app.slice(refreshStart, toggleStart);
  const toggle = app.slice(toggleStart, panelStart);
  const panel = app.slice(panelStart, handlersStart);
  const bind = app.slice(bindStart, refreshStart);
  assert.match(refresh, /current\.replaceWith\(next\)/);
  assert.match(refresh, /currentControls\.replaceWith\(nextControls\)/);
  assert.match(refresh, /libraryFiltersHtml\(\)/);
  assert.doesNotMatch(refresh, /app\.innerHTML/);
  assert.match(toggle, /refreshLibrarySearchChrome\(\)/);
  assert.match(panel, /bindLibrarySearch\(searchInput\)/);
  assert.match(bind, /card\.hidden=!visible\.has\(id\)/);
  assert.doesNotMatch(bind, /card\.remove\(\)/);
  assert.match(app, /function sortedManhwas\(skipSearch\)/);
  const libraryStart = app.indexOf("function renderLibrary()");
  const libraryEnd = app.indexOf("/* ---------- view: detail", libraryStart);
  const library = app.slice(libraryStart, libraryEnd);
  assert.doesNotMatch(library, /renderedList/);
  assert.match(library, /if \(list\.length > 0 \|\| state\.showSearch\)/);
  assert.match(bind, /var baseList=sortedManhwas\(true\)/);
});


test("library search toggle changes state exactly once", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const start = app.indexOf('var toggleSearchBtn = document.getElementById("toggle-search")');
  const end = app.indexOf("var searchClose", start);
  assert.ok(start >= 0 && end > start);
  const handler = app.slice(start, end);
  assert.match(handler, /addEventListener\("click", toggleLibrarySearch\)/);
  assert.doesNotMatch(handler, /state\.showSearch\s*=\s*!state\.showSearch/);
});


test("library sorting and filters reuse mounted cards when possible", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const start = app.indexOf("function refreshLibraryResults()");
  const end = app.indexOf("function toggleLibrarySearch()", start);
  const fastStart = app.indexOf("function attachFastLibrarySearchPanel(");
  const fastEnd = app.indexOf("function attachHandlers(", fastStart);
  assert.ok(start >= 0 && end > start && fastStart > end && fastEnd > fastStart);
  const refresh = app.slice(start, end);
  const fast = app.slice(fastStart, fastEnd);
  assert.match(refresh, /cards\.forEach\(function\(card,id\)\{card\.hidden=!visible\.has\(id\);\}\)/);
  assert.match(refresh, /if\(list\.some\(function\(m\)\{return !cards\.has\(m\.id\);\}\)\)return false/);
  assert.match(refresh, /refreshLibrarySearchChrome\(\)/);
  assert.match(app, /var headerList=sortedManhwas\(\)/);
  assert.match(fast, /if\(!refreshLibraryResults\(\)\)render\(\)/);
  assert.match(fast, /sortPicker\.ontoggle/);
});


test("library partial filter refresh keeps collection controls and active chips in sync", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const start = app.indexOf("function refreshLibraryResults()");
  const end = app.indexOf("function toggleLibrarySearch()", start);
  const refresh = app.slice(start, end);
  assert.match(refresh, /mt-collection-filter-hint/);
  assert.match(refresh, /data-shelf/);
  assert.match(app, /if\(nextFilter\)attachLibraryExtras\(nextFilter\)/);
  assert.match(app, /if\(!refreshLibraryResults\(\)\)render\(\)/);
});


test("library search hidden cards stay hidden despite author display rules", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.match(app, /card\.hidden=!visible\.has\(id\)/);
  assert.match(css, /#library-titles\s*>\s*\[hidden\]\s*\{\s*display:\s*none\s*!important\s*;?\s*\}/);
});


test("library cover URLs are escaped before use in CSS background images", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const start = app.indexOf("function renderLibrary");
  const end = app.indexOf("/* ---------- view: detail ---------- */", start);
  const library = app.slice(start, end);
  assert.match(library, /background-image:url\("/);
  assert.ok(library.includes("String(m.coverUrl).replace("));
  assert.ok(library.includes('replace(/"/g'));
  assert.ok(library.includes("replace(/[\\n\\r\\f]/g"));
});


test("new app versions show a bottom update action and activate only after saves finish", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = path.resolve(__dirname, "..");
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const app = read("app.js");
  const css = read("styles.css");
  const sw = read("service-worker.js");
  const changelog = read("changelog.js");

  assert.match(app, /id="apply-update"[^>]*>Обновить сейчас/);
  assert.match(app, /updateRequested=true;updateMessage='Устанавливаю обновление/);
  assert.match(app, /waitingWorker\.postMessage\(\{type:'SKIP_WAITING'\}\)/);
  assert.match(app, /controllerchange',function\(\)\{if\(updateRequested\)window\.location\.reload\(\);\}/);
  assert.match(app, /Object\.keys\(failedWrites\)\.length\|\|chapterDraftSaveFailed\|\|pendingStorageWrites/);
  assert.match(css, /#update-notice\s*\{[^}]*position:\s*fixed/);
  assert.match(css, /\.mt-shell-tabs #update-notice\s*\{[^}]*bottom:/);
  assert.match(sw, /CACHE_PREFIX \+ "277"/);
  assert.match(app, /CURRENT_CHANGELOG_VERSION = "154"/);
  assert.match(changelog, /\{version:"154",type:"feature"/);
});
