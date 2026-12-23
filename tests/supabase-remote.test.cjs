"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Remote = require("../supabase-remote.js");

function fakeClient(seed) {
  const state = { rows: (seed || []).slice(), calls: [] };
  const client = {
    from(table) {
      const call = { table, filters: [], orders: [], range: null, operation: "select", values: null };
      state.calls.push(call);
      const query = {
        select(columns) { call.columns = columns; return query; },
        eq(key, value) { call.filters.push(["eq", key, value]); return query; },
        in(key, value) { call.filters.push(["in", key, value]); return query; },
        gt(key, value) { call.filters.push(["gt", key, value]); return query; },
        order(key, value) { call.orders.push([key, value]); return query; },
        range(from, to) { call.range = [from, to]; return query; },
        upsert(values, options) {
          call.operation = "upsert"; call.values = values; call.options = options;
          values.forEach((value) => {
            const index = state.rows.findIndex((row) =>
              row.user_id === value.user_id && row.kind === value.kind && row.item_id === value.item_id
            );
            const row = { ...value, updated_at: "2026-12-23T10:00:00.000Z" };
            if (index >= 0) state.rows[index] = row; else state.rows.push(row);
          });
          return Promise.resolve({ data: null, error: null });
        },
        delete() { call.operation = "delete"; return query; },
        then(resolve, reject) {
          if (call.operation === "delete") {
            const uid = call.filters.find((f) => f[0] === "eq" && f[1] === "user_id")?.[2];
            state.rows = state.rows.filter((row) => row.user_id !== uid);
            return Promise.resolve({ data: null, error: null }).then(resolve, reject);
          }
          if (call.operation === "upsert") return Promise.resolve({ data: null, error: null }).then(resolve, reject);
          let rows = state.rows.filter((row) => {
            const uid = call.filters.find((f) => f[0] === "eq" && f[1] === "user_id")?.[2];
            const kinds = call.filters.find((f) => f[0] === "in" && f[1] === "kind")?.[2];
            const after = call.filters.find((f) => f[0] === "gt" && f[1] === "updated_at")?.[2];
            return row.user_id === uid && kinds.includes(row.kind) && (!after || row.updated_at > after);
          });
          rows = rows.sort((a, b) => a.updated_at.localeCompare(b.updated_at) ||
            a.kind.localeCompare(b.kind) || a.item_id.localeCompare(b.item_id));
          if (call.range) rows = rows.slice(call.range[0], call.range[1] + 1);
          return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
        }
      };
      return query;
    }
  };
  return { client, state };
}

test("maps Tracker internal kinds to the Supabase schema and back", () => {
  const cases = [
    [{ key: "t:abc", kind: "t", id: "abc", json: "{\"id\":\"abc\"}", updatedAt: 123, epoch: 4 }, "title", "t"],
    [{ key: "awards", kind: "awards", id: "", json: "{}", updatedAt: 123, epoch: 0 }, "awards", "awards"],
    [{ key: "progress", kind: "progress", id: "", json: "{}", updatedAt: 123, epoch: 2 }, "progress", "progress"],
    [{ key: "profile", kind: "profile", id: "", json: "{}", updatedAt: 123, epoch: 0 }, "profile", "profile"],
    [{ key: "log:2026-12", kind: "log", id: "2026-12", json: "[]", updatedAt: 123, epoch: 3 }, "activity_log", "log"]
  ];
  for (const [doc, remoteKind, localKind] of cases) {
    const encoded = Remote.encodeDocument(doc);
    assert.equal(encoded.kind, remoteKind);
    const decoded = Remote.decodeDocument({
      kind: remoteKind, item_id: encoded.item_id, payload: encoded.payload,
      deleted: false, updated_at: "2026-12-23T10:00:00.000Z"
    });
    assert.equal(decoded.kind, localKind);
    assert.equal(decoded.json, doc.json);
    assert.equal(decoded.updatedAt, doc.updatedAt);
    assert.equal(decoded.epoch, doc.epoch);
  }
});

test("rejects unsupported kinds and missing Firebase UID", () => {
  assert.throws(() => Remote.create({}, ""), /Firebase UID/);
  assert.throws(() => Remote.encodeDocument({ kind: "reader_title", id: "x" }), /Unsupported/);
});

test("push upserts only the selected user's rows and confirms keys after success", async () => {
  const { client, state } = fakeClient();
  const remote = Remote.create(client, "firebase-uid-1");
  const confirmed = [];
  await remote.push([
    { key: "t:one", kind: "t", id: "one", json: "{\"id\":\"one\"}", deleted: false, updatedAt: 10, epoch: 2 }
  ], (keys) => confirmed.push(...keys));
  assert.deepEqual(confirmed, ["t:one"]);
  assert.equal(state.calls[0].table, "sync_items");
  assert.deepEqual(state.calls[0].options, { onConflict: "user_id,kind,item_id" });
  assert.equal(state.rows[0].user_id, "firebase-uid-1");
  assert.equal(state.rows[0].kind, "title");
  assert.equal(state.rows[0].payload.epoch, 2);
});

test("pull filters by UID and Tracker kinds, then returns a server timestamp watermark", async () => {
  const seed = [{
    user_id: "firebase-uid-1", kind: "title", item_id: "one",
    payload: { json: "{\"id\":\"one\"}", updatedAt: 77, epoch: 1 },
    deleted: false, updated_at: "2026-12-23T10:00:00.000Z"
  }, {
    user_id: "other-user", kind: "title", item_id: "private",
    payload: { json: "{}", updatedAt: 1, epoch: 0 },
    deleted: false, updated_at: "2026-12-23T10:01:00.000Z"
  }, {
    user_id: "firebase-uid-1", kind: "reader_title", item_id: "reader",
    payload: {}, deleted: false, updated_at: "2026-12-23T10:02:00.000Z"
  }];
  const { client, state } = fakeClient(seed);
  const remote = Remote.create(client, "firebase-uid-1");
  const result = await remote.pull(0);
  assert.equal(result.docs.length, 1);
  assert.equal(result.docs[0].key, "t:one");
  assert.equal(result.docs[0].updatedAt, 77);
  assert.equal(result.maxSrv, Date.parse("2026-12-23T10:00:00.000Z"));
  assert.deepEqual(state.calls[0].filters.find((f) => f[0] === "eq"), ["eq", "user_id", "firebase-uid-1"]);
  assert.ok(state.calls[0].filters.some((f) => f[0] === "in" && f[1] === "kind"));
});

test("pull paginates instead of silently truncating large libraries", async () => {
  const rows = Array.from({ length: Remote.pageSize + 1 }, (_, index) => ({
    user_id: "uid", kind: "title", item_id: String(index).padStart(4, "0"),
    payload: { json: "{}", updatedAt: index, epoch: 0 }, deleted: false,
    updated_at: new Date(1760000000000 + index * 1000).toISOString()
  }));
  const { client, state } = fakeClient(rows);
  const result = await Remote.create(client, "uid").pull(0);
  assert.equal(result.docs.length, Remote.pageSize + 1);
  assert.equal(state.calls.length, 2);
});

test("deleteAll is scoped to the current Firebase UID", async () => {
  const { client, state } = fakeClient([
    { user_id: "uid-a", kind: "title", item_id: "a" },
    { user_id: "uid-b", kind: "title", item_id: "b" }
  ]);
  await Remote.create(client, "uid-a").deleteAll();
  assert.deepEqual(state.rows.map((row) => row.user_id), ["uid-b"]);
});


test("two devices using one Firebase UID receive the same complete Tracker cloud snapshot", async () => {
  const { client, state } = fakeClient();
  const firstDevice = Remote.create(client, "same-firebase-uid");
  const secondDevice = Remote.create(client, "same-firebase-uid");
  const snapshot = [
    { key: "t:book-1", kind: "t", id: "book-1", json: JSON.stringify({ id: "book-1", title: "Test", journal: [{ chapter: 12, text: "note" }] }), updatedAt: 100, epoch: 2 },
    { key: "awards", kind: "awards", id: "", json: JSON.stringify({ w: { "2026-12": { best: "book-1" } }, c: {}, e: {} }), updatedAt: 101, epoch: 2 },
    { key: "progress", kind: "progress", id: "", json: JSON.stringify({ x: 250, a: { reader: 10 }, shop: { "theme-dusk": 11 }, w: { coins: 30 } }), updatedAt: 102, epoch: 2 },
    { key: "profile", kind: "profile", id: "", json: JSON.stringify({ n: "Reader", b: "Bio", a: null, journey: { goals: [{ id: "g1" }] }, outfits: [{ id: "night" }] }), updatedAt: 103, epoch: 2 },
    { key: "log:2026-12", kind: "log", id: "2026-12", json: JSON.stringify([{ ts: 1766500000000, type: "rated", manhwaId: "book-1" }]), updatedAt: 104, epoch: 2 }
  ];
  await firstDevice.push(snapshot);
  const pulled = await secondDevice.pull(0);
  assert.equal(pulled.docs.length, 5);
  assert.deepEqual(pulled.docs.map(doc => doc.key).sort(), snapshot.map(doc => doc.key).sort());
  for (const original of snapshot) {
    const restored = pulled.docs.find(doc => doc.key === original.key);
    assert.equal(restored.kind, original.kind);
    assert.equal(restored.json, original.json);
    assert.equal(restored.epoch, original.epoch);
  }
  assert.ok(state.rows.every(row => row.user_id === "same-firebase-uid"));
});

test("a second account cannot see the first account's cloud snapshot", async () => {
  const { client } = fakeClient();
  await Remote.create(client, "account-a").push([
    { key: "t:private", kind: "t", id: "private", json: JSON.stringify({ title: "Private" }), updatedAt: 1, epoch: 0 }
  ]);
  const other = await Remote.create(client, "account-b").pull(0);
  assert.deepEqual(other.docs, []);
});
