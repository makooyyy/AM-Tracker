"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
const supabase = fs.readFileSync(path.join(root, "supabase-config.js"), "utf8");
const firebase = fs.readFileSync(path.join(root, "firebase-config.js"), "utf8");
const schema = fs.readFileSync(path.join(root, "supabase/schema.sql"), "utf8");

test("version 9 backups include user content, portable settings and recoverable drafts", () => {
  for (const field of [
    "manhwas: state.manhwas", "awardWinners: state.awardWinners",
    "awardCandidates: state.awardCandidates", "activityLog: state.activityLog",
    "totalXp: state.totalXp", "unlockedAchievements: state.unlockedAchievements",
    "winter: state.winter", "profile: state.profile", "shop: state.shop",
    "shopCart: state.shopCart", "uiSettings: uiSettings",
    "ratingDrafts: state.ratingDrafts", "recentOpened: state.recentOpened",
    "notificationState:", "chapterDrafts: chapterDrafts"
  ]) assert.ok(app.includes(field), "backup is missing " + field);
  assert.match(app, /version: 9/);
  assert.match(app, /await loadRatingDrafts\(\)/);
  assert.match(app, /loadChapterDrafts\(\)/);
  assert.match(app, /uiSettings=uiBackup/);
});

test("older wrapped backups without award fields do not erase existing award history", () => {
  assert.match(app, /hasAwards = Object\.prototype\.hasOwnProperty\.call\(parsed,'awardWinners'\)/);
  assert.match(app, /if \(hasAwards\) \{\s*state\.awardWinners = normalizeWinners\(awardWinners\)/);
});

test("backup import sanitizes UI settings, notification maps and chapter-watch IDs", () => {
  assert.match(app, /function sanitizeUiSettings\(raw\)/);
  assert.match(app, /\['auto','glow','classic','halloween','winter'\]\.includes\(raw\.appearance\)/);
  assert.match(app, /function cleanNoticeMap\(map\)/);
  assert.match(app, /if\(\/\^\\d\+\$\//);
  assert.match(app, /file\.size>25\*1024\*1024/);
});

test("browser config contains no Supabase secret or service-role key", () => {
  assert.match(supabase, /sb_publishable_/);
  const supabaseCode = supabase.replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(supabaseCode, /sb_secret_[A-Za-z0-9]+|service_role/i);
  assert.doesNotMatch(firebase, /private_key|client_email|-----BEGIN PRIVATE KEY-----/);
});

test("Supabase table is protected by forced row-level security and UID-bound policies", () => {
  assert.match(schema, /enable row level security/i);
  assert.match(schema, /force row level security/i);
  assert.match(schema, /auth\.jwt\(\)->>'iss'/);
  assert.match(schema, /auth\.jwt\(\)->>'aud'/);
  assert.match(schema, /auth\.jwt\(\)->>'sub'\) = user_id/);
  assert.match(schema, /with check \([\s\S]*auth\.jwt\(\)->>'sub'\) = user_id/);
});
