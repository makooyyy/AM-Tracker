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
  assert.ok(html.includes('id="connect-tracker-button"'));
  assert.ok(html.includes('id="tracker-connect-status"'));
  assert.ok(!theme.includes('#connect-tracker-button,#tracker-connect-status{display:none'));
  assert.ok(theme.includes('#connect-tracker-button{display:flex'));
  assert.ok(theme.includes('#tracker-connect-status{display:block'));
});

test('Reader and Tracker share the bidirectional progress channel', () => {
  assert.ok(reader.includes('new BroadcastChannel("am-tracker-reader-v1")'));
  assert.ok(reader.includes('trackerRequest("get-library")'));
  assert.ok(reader.includes('trackerRequest("update-progress",'));
  assert.ok(tracker.includes('msg.type === "get-library"'));
  assert.ok(tracker.includes('msg.type === "update-progress"'));
  assert.ok(tracker.includes('type: "progress-changed"'));
});


test('Reader provides a persistent notification center and optional browser notifications', () => {
  assert.ok(html.includes('id="notification-toggle"'));
  assert.ok(html.includes('id="notification-panel"'));
  assert.ok(html.includes('id="notification-list"'));
  assert.ok(reader.includes('function loadNotifications()'));
  assert.ok(reader.includes('function notify(title,message,type)'));
  assert.ok(reader.includes('Notification.requestPermission()'));
  assert.ok(reader.includes('Добавлено в библиотеку'));
  assert.ok(reader.includes('Ошибка синхронизации'));
  assert.ok(theme.includes('.notification-panel'));
});


test('Tracker bridge has a localStorage fallback and waits until Tracker data is ready', () => {
  assert.ok(tracker.includes('READER_BRIDGE_REQUEST_KEY'));
  assert.ok(tracker.includes('window.addEventListener("storage"'));
  assert.ok(tracker.includes('markReaderBridgeReady();'));
  assert.ok(tracker.includes('READER_BRIDGE_PROGRESS_KEY'));
  assert.ok(reader.includes('TRACKER_BRIDGE_REQUEST_KEY'));
  assert.ok(reader.includes('TRACKER_BRIDGE_RESPONSE_KEY'));
  assert.ok(reader.includes('TRACKER_BRIDGE_PROGRESS_KEY'));
  assert.ok(reader.includes('12000'));
});


test('Reader v2 backup includes library and notifications, and keeps v1 compatibility', () => {
  assert.match(reader, /format:"am-reader-backup",\s*version:2/);
  assert.match(reader, /notifications:notifications/);
  assert.match(reader, /browserNotificationsEnabled:browserNotificationsEnabled/);
  assert.match(reader, /data\.version!==1&&data\.version!==2/);
  assert.match(reader, /if\(data\.version>=2\)/);
  assert.match(reader, /data\.notifications\.filter/);
  assert.match(reader, /localStorage\.setItem\(NOTIFICATION_KEY,JSON\.stringify\(incomingNotifications\)\)/);
});

test('Reader backup import validates before replacement and rolls back failed local writes', () => {
  assert.ok(reader.indexOf('var incoming=data.titles.filter(validTitle)') < reader.indexOf('if(!confirm(countMessage))return;'));
  assert.ok(reader.includes('catch(storageError)'));
  assert.ok(reader.includes('oldTitles===null'));
  assert.ok(reader.includes('oldNotifications===null'));
  assert.ok(reader.includes('Notification.permission==="granted"'));
});


test('Reader import maps statuses and skips ambiguous Tracker title matches', () => {
  assert.ok(tracker.includes('function findManhwasByTitle(title)'));
  assert.ok(tracker.includes("paused: 'dropped'"));
  assert.match(tracker, /if \(matches\.length > 1\) return;/);
  assert.ok(tracker.includes('var readerStatus = readerToTrackerStatus[t.status]'));
  assert.ok(tracker.includes('var m = t.trackerId ? findManhwa(String(t.trackerId)) : null'));
});
