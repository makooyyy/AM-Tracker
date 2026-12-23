"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Remote = require("../reader/supabase-remote.js");

function fakeClient(seed) {
  const state = { rows: (seed || []).slice(), calls: [], handlers: [], removed: [] };
  const client = {
    from(table) {
      const call = { table, filters: [], range: null, operation: "select", values: null };
      state.calls.push(call);
      const query = {
        select(columns) { call.columns = columns; return query; },
        eq(key, value) { call.filters.push(["eq", key, value]); return query; },
        gt(key, value) { call.filters.push(["gt", key, value]); return query; },
        order(key, value) { (call.orders || (call.orders = [])).push([key, value]); return query; },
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
        then(resolve, reject) {
          const uid = call.filters.find((f) => f[0] === "eq" && f[1] === "user_id")?.[2];
          const kind = call.filters.find((f) => f[0] === "eq" && f[1] === "kind")?.[2];
          const after = call.filters.find((f) => f[0] === "gt" && f[1] === "updated_at")?.[2];
          let rows = state.rows.filter((row) =>
            row.user_id === uid && row.kind === kind && (!after || row.updated_at > after)
          ).sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.item_id.localeCompare(b.item_id));
          if (call.range) rows = rows.slice(call.range[0], call.range[1] + 1);
          return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
        }
      };
      return query;
    },
    channel(name) {
      const channel = {
        name,
        on(type, filter, callback) { state.handlers.push({ type, filter, callback }); return channel; },
        subscribe() { channel.subscribed = true; return channel; }
      };
      return channel;
    },
    removeChannel(channel) { state.removed.push(channel); return Promise.resolve("ok"); }
  };
  return { client, state };
}

test("Reader records are isolated into Reader-only categories", () => {
  const row = Remote.encode("reader_title", {
    id: "reader-1", data: { name: "Example", chapter: 12 }, updatedAt: 50
  }, "firebase-uid");
  assert.equal(row.user_id, "firebase-uid");
  assert.equal(row.kind, "reader_title");
  assert.equal(row.item_id, "reader-1");
  assert.equal(row.payload.data.chapter, 12);
  assert.throws(() => Remote.encode("title", { id: "x", data: {} }, "uid"), /Unsupported/);
  assert.throws(() => Remote.encode("reader_title", { id: "x" }, ""), /Firebase UID/);
});

test("pull returns only the selected user's requested Reader kind", async () => {
  const { client, state } = fakeClient([
    { user_id: "uid-a", kind: "reader_title", item_id: "a", payload: { data: { name: "A" }, updatedAt: 7 }, deleted: false, updated_at: "2026-12-23T10:00:00.000Z" },
    { user_id: "uid-b", kind: "reader_title", item_id: "b", payload: { data: { name: "B" }, updatedAt: 8 }, deleted: false, updated_at: "2026-12-23T10:01:00.000Z" },
    { user_id: "uid-a", kind: "reader_notification", item_id: "n", payload: { data: { title: "Notice" }, updatedAt: 9 }, deleted: false, updated_at: "2026-12-23T10:02:00.000Z" }
  ]);
  const result = await Remote.create(client, "uid-a").pull("reader_title", 0);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].id, "a");
  assert.equal(result.records[0].data.name, "A");
  assert.equal(result.maxSrv, Date.parse("2026-12-23T10:00:00.000Z"));
  assert.deepEqual(state.calls[0].filters, [["eq", "user_id", "uid-a"], ["eq", "kind", "reader_title"]]);
});

test("push upserts records and confirms IDs only after success", async () => {
  const { client, state } = fakeClient();
  const confirmed = [];
  await Remote.create(client, "uid").push("reader_notification", [
    { id: "n-1", data: { title: "Saved" }, updatedAt: 123, deleted: false }
  ], (ids) => confirmed.push(...ids));
  assert.deepEqual(confirmed, ["n-1"]);
  assert.equal(state.rows[0].kind, "reader_notification");
  assert.equal(state.rows[0].user_id, "uid");
  assert.deepEqual(state.calls[0].options, { onConflict: "user_id,kind,item_id" });
});

test("merge prefers newer records and makes tombstones win exact ties", () => {
  const merged = Remote.mergeRecords([
    { id: "same", data: { value: "old" }, updatedAt: 10 },
    { id: "deleted", data: {}, updatedAt: 20, deleted: false }
  ], [
    { id: "same", data: { value: "new" }, updatedAt: 11 },
    { id: "deleted", data: {}, updatedAt: 20, deleted: true },
    { id: "remote-only", data: { value: 1 }, updatedAt: 5 }
  ]);
  assert.deepEqual(merged.find((x) => x.id === "same").data, { value: "new" });
  assert.equal(merged.find((x) => x.id === "deleted").deleted, true);
  assert.equal(merged.length, 3);
});

test("Realtime listens only to the current UID and ignores Tracker-only rows", async () => {
  const { client, state } = fakeClient();
  const events = [];
  const remote = Remote.create(client, "uid");
  const channel = remote.subscribe((event) => events.push(event));
  assert.equal(channel.subscribed, true);
  assert.equal(state.handlers[0].filter.filter, "user_id=eq.uid");
  state.handlers[0].callback({ new: { kind: "title", item_id: "tracker" }, old: {} });
  state.handlers[0].callback({ new: { kind: "reader_title", item_id: "reader" }, old: {} });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "reader_title");
  await remote.close(channel);
  assert.deepEqual(state.removed, [channel]);
});


test("pull paginates Reader history without dropping older records", async () => {
  const rows = Array.from({ length: Remote.pageSize + 1 }, (_, index) => ({
    user_id: "uid", kind: "reader_notification", item_id: String(index).padStart(4, "0"),
    payload: { data: { title: "N" + index }, updatedAt: index }, deleted: false,
    updated_at: new Date(1760000000000 + index * 1000).toISOString()
  }));
  const { client, state } = fakeClient(rows);
  const result = await Remote.create(client, "uid").pull("reader_notification", 0);
  assert.equal(result.records.length, Remote.pageSize + 1);
  assert.equal(state.calls.length, 2);
});
