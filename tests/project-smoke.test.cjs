"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");

test("all local app entry assets referenced by HTML exist", () => {
  const html = read("index.html");
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1]);
  for (const ref of refs) {
    if (/^(?:https?:|#|data:|\/\/)/i.test(ref)) continue;
    const clean = ref.split(/[?#]/)[0];
    assert.ok(fs.existsSync(path.join(root, clean)), "Missing local HTML asset: " + clean);
  }
});

test("service worker core assets exist in the repository", () => {
  const sw = read("service-worker.js");
  const block = /var CORE_ASSETS = \[([\s\S]*?)\];/.exec(sw);
  assert.ok(block, "CORE_ASSETS declaration is missing");
  const assets = [...block[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
  assert.ok(assets.length > 0, "CORE_ASSETS is empty");
  for (const asset of assets) {
    if (asset === "./") continue;
    assert.ok(fs.existsSync(path.join(root, asset.replace(/^\.\//, ""))), "Missing service-worker core asset: " + asset);
  }
});

test("manifest is valid and all declared icons exist", () => {
  const manifest = JSON.parse(read("manifest.json"));
  assert.equal(manifest.name, "AM - Tracker");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.join(root, icon.src)), "Missing manifest icon: " + icon.src);
  }
});

test("all JavaScript source files pass the Node parser", () => {
  const files = fs.readdirSync(root).filter(file => file.endsWith(".js"));
  assert.ok(files.includes("app.js") && files.includes("features.js") && files.includes("sync.js"));
  for (const file of files) {
    const { spawnSync } = require("node:child_process");
    const result = spawnSync(process.execPath, ["--check", path.join(root, file)], { encoding: "utf8" });
    assert.equal(result.status, 0, file + ": " + result.stderr);
  }
});

test("changelog numbers are consecutive and the restored summaries cover three updates each", () => {
  const { runInNewContext } = require("node:vm");
  const context = { window: {} };
  runInNewContext(read("changelog.js"), context);
  const entries = Array.from(context.window.AM_CHANGELOG);
  const winterEntries = entries.filter(entry => Number(entry.version) >= 124);
  assert.ok(winterEntries.length >= 11);
  assert.deepEqual(winterEntries.map(entry => Number(entry.version)),
    Array.from({ length: winterEntries.length }, (_, index) => 123 + winterEntries.length - index));
  assert.ok(winterEntries.every(entry => entry.items.length === 3));
  assert.equal(entries[winterEntries.length].version, "123");
});
