"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Sync = require("../reader/supabase-sync.js");
const Remote = require("../reader/supabase-remote.js");

function memoryStorage() {
  const values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); }
  };
}

function fakeRemote() {
  const records = { reader_title: [], reader_notification: [] };
  const calls = [];
  return {
    records,
    calls,
    async pull(kind) {
      calls.push(["pull", kind]);
      return { records: records[kind].slice(), maxSrv: 0 };
    },
    async push(kind, incoming) {
      calls.push(["push", kind, incoming.map((item) => ({ ...item }))]);
      records[kind] = Remote.mergeRecords(records[kind], incoming);
    }
  };
}

test("Reader cloud controller reconciles local and remote data without mixing categories", async () => {
  const storage = memoryStorage();
  const remote = fakeRemote();
  remote.records.reader_title.push({ id: "remote-title", data: { name: "Cloud title" }, updatedAt: 20 });
  let local = {
    reader_title: [{ id: "local-title", data: { name: "Local title" }, updatedAt: 30 }],
    reader_notification: []
  };
  const applied = [];
  const controller = Sync.create({
    uid: "firebase-uid",
    remote,
    storage,
    mergeRecords: Remote.mergeRecords,
    getRecords: (kind) => local[kind],
    applyRecords: (kind, records) => { local[kind] = records; applied.push([kind, records]); }
  });
  await controller.syncNow();
  assert.deepEqual(local.reader_title.map((item) => item.id).sort(), ["local-title", "remote-title"]);
  assert.equal(remote.records.reader_title.length, 2);
  assert.equal(remote.records.reader_notification.length, 0);
  assert.ok(applied.some(([kind]) => kind === "reader_title"));
  assert.equal(controller.getStatus().phase, "idle");
});

test("Reader cloud controller preserves deletion tombstones across syncs", async () => {
  const storage = memoryStorage();
  const remote = fakeRemote();
  let local = { reader_title: [{ id: "remove-me", data: { name: "Temporary" }, updatedAt: 10 }], reader_notification: [] };
  const controller = Sync.create({
    uid: "firebase-uid",
    remote,
    storage,
    mergeRecords: Remote.mergeRecords,
    getRecords: (kind) => local[kind],
    applyRecords: (kind, records) => { local[kind] = records; }
  });
  await controller.syncNow();
  assert.equal(remote.records.reader_title[0].deleted, false);
  local.reader_title = [];
  await controller.syncNow();
  assert.equal(remote.records.reader_title[0].deleted, true);
  assert.deepEqual(local.reader_title, []);
  const metadata = JSON.parse(storage.getItem(Sync.metaKey));
  assert.deepEqual(metadata.known.reader_title, []);
});

test("Reader cloud controller fails closed when switching to another Firebase UID with local data", async () => {
  const storage = memoryStorage();
  storage.setItem(Sync.metaKey, JSON.stringify({
    v: 1, uid: "previous-user", known: { reader_title: [], reader_notification: [] }, lastSync: 1
  }));
  const remote = fakeRemote();
  const local = { reader_title: [{ id: "private-local", data: { name: "Keep local" }, updatedAt: 10 }], reader_notification: [] };
  const controller = Sync.create({
    uid: "new-user",
    remote,
    storage,
    mergeRecords: Remote.mergeRecords,
    getRecords: (kind) => local[kind],
    applyRecords: () => {}
  });
  // The production attach path enforces the UID boundary before setting a remote.
  assert.equal(controller.getStatus().phase, "disabled");
  assert.equal(JSON.parse(storage.getItem(Sync.metaKey)).uid, "previous-user");
  assert.equal(local.reader_title[0].id, "private-local");
});
