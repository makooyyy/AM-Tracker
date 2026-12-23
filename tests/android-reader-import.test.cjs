const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/amtracker/app/MainActivity.kt'), 'utf8');
const site = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/amtracker/app/SiteActivity.kt'), 'utf8');

test('Android source import prefers exact source URLs and skips ambiguous aliases', () => {
  assert.ok(main.includes('var exact=x.url?a.filter(function(y){return y.url===x.url;}):[]'));
  assert.ok(main.includes('if(exact.length>1||(!exact.length&&matches.length>1))return;'));
  assert.ok(main.includes("var K='am-reader:library:v1'"));
});

test('Android source activity records chapter progress and returns it to Tracker', () => {
  assert.ok(site.includes('remember(name, chapter, false)'));
  assert.ok(main.includes('data?.getStringExtra("title")?.let { saveFromSite(it) }'));
  assert.ok(main.includes('var chapter=Math.max(Number(t.chapter)||0,x.chapter)'));
});
