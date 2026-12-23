const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const reader = fs.readFileSync(path.join(root, 'reader/app.js'), 'utf8');
const tracker = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'reader/index.html'), 'utf8');
const theme = fs.readFileSync(path.join(root, 'reader/theme.css'), 'utf8');

test('Reader exposes its Tracker connection control', () => {
  assert.match(html, /id="connect-tracker-button"/);
  assert.match(html, /id="tracker-connect-status"/);
  assert.doesNotMatch(theme, /#connect-tracker-button[^}]*display\s*:\s*none/);
  assert.doesNotMatch(theme, /#tracker-connect-status[^}]*display\s*:\s*none/);
  assert.match(theme, /#connect-tracker-button\s*\{\s*display\s*:\s*flex/);
  assert.match(theme, /#tracker-connect-status\s*\{\s*display\s*:\s*block/);
});

test('Reader and Tracker share the bidirectional progress channel', () => {
  assert.match(reader, /new BroadcastChannel\("am-tracker-reader-v1"\)/);
  assert.match(reader, /trackerRequest\("get-library"\)/);
  assert.match(reader, /trackerRequest\("update-progress"/);
  assert.match(reader, /replace\(/);
  assert.match(tracker, /msg.type === "get-library"/);
  assert.match(tracker, /msg.type === "update-progress"/);
  assert.match(tracker, /type: "progress-changed"/);
});
