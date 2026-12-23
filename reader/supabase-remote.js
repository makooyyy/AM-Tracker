/* AM - Reader Supabase store.
 * Isolated from the UI until Firebase token claims and offline reconciliation
 * are ready. Reader records stay separate from full Tracker title documents.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AMReaderSupabaseRemote = api;
})(typeof window !== "undefined" ? window : null, function () {
  "use strict";

  var TABLE = "sync_items";
  var PAGE_SIZE = 500;
  var KINDS = Object.freeze(["reader_title", "reader_notification"]);

  function assertUid(uid) {
    if (typeof uid !== "string" || !uid.trim()) throw new TypeError("A Firebase UID is required.");
    return uid;
  }

  function assertKind(kind) {
    if (KINDS.indexOf(kind) < 0) throw new TypeError("Unsupported Reader sync kind.");
    return kind;
  }

  function stable(value) {
    if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
    if (value && typeof value === "object") {
      return "{" + Object.keys(value).sort().map(function (key) {
        return JSON.stringify(key) + ":" + stable(value[key]);
      }).join(",") + "}";
    }
    return JSON.stringify(value === undefined ? null : value);
  }

  function decode(row) {
    if (!row || KINDS.indexOf(row.kind) < 0) return null;
    var payload = row.payload && typeof row.payload === "object" ? row.payload : {};
    var serverTime = row.updated_at ? new Date(row.updated_at).getTime() : 0;
    return {
      id: String(row.item_id == null ? "" : row.item_id),
      kind: row.kind,
      data: payload.data && typeof payload.data === "object" ? payload.data : null,
      updatedAt: Number(payload.updatedAt) || 0,
      deleted: !!row.deleted,
      serverUpdatedAt: Number.isFinite(serverTime) ? serverTime : 0
    };
  }

  function encode(kind, record, uid) {
    assertUid(uid);
    assertKind(kind);
    if (!record || record.id === undefined || record.id === null || String(record.id) === "") {
      throw new TypeError("A Reader record ID is required.");
    }
    return {
      user_id: uid,
      kind: kind,
      item_id: String(record.id),
      payload: {
        data: record.data && typeof record.data === "object" ? record.data : {},
        updatedAt: Number(record.updatedAt) || 0
      },
      deleted: !!record.deleted
    };
  }

  function mergeRecords(local, remote) {
    var byId = Object.create(null);
    function consider(record, source) {
      if (!record || record.id == null || String(record.id) === "") return;
      var id = String(record.id), current = byId[id];
      var candidate = {
        id: id,
        data: record.data && typeof record.data === "object" ? record.data : {},
        updatedAt: Number(record.updatedAt) || 0,
        deleted: !!record.deleted,
        source: source
      };
      if (!current || candidate.updatedAt > current.updatedAt ||
          (candidate.updatedAt === current.updatedAt && candidate.deleted && !current.deleted) ||
          (candidate.updatedAt === current.updatedAt && candidate.deleted === current.deleted &&
            stable(candidate.data) > stable(current.data))) {
        byId[id] = candidate;
      }
    }
    (Array.isArray(local) ? local : []).forEach(function (record) { consider(record, "local"); });
    (Array.isArray(remote) ? remote : []).forEach(function (record) { consider(record, "remote"); });
    return Object.keys(byId).sort().map(function (id) {
      var record = byId[id];
      return { id: record.id, data: record.data, updatedAt: record.updatedAt, deleted: record.deleted };
    });
  }

  function create(client, uid) {
    assertUid(uid);
    if (!client || typeof client.from !== "function") throw new TypeError("A Supabase client is required.");

    async function pull(kind, sinceMs) {
      assertKind(kind);
      var since = Number(sinceMs) > 0 ? new Date(Math.max(0, Number(sinceMs))).toISOString() : null;
      var records = [], offset = 0, maxSrv = 0;
      while (true) {
        var query = client.from(TABLE).select("kind,item_id,payload,deleted,updated_at")
          .eq("user_id", uid)
          .eq("kind", kind)
          .order("updated_at", { ascending: true })
          .order("item_id", { ascending: true })
          .range(offset, offset + PAGE_SIZE - 1);
        if (since) query = query.gt("updated_at", since);
        var result = await query;
        if (result && result.error) throw result.error;
        var page = result && Array.isArray(result.data) ? result.data : [];
        page.forEach(function (row) {
          var record = decode(row);
          if (!record) return;
          records.push(record);
          if (record.serverUpdatedAt > maxSrv) maxSrv = record.serverUpdatedAt;
        });
        if (page.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
      }
      return { records: records, maxSrv: maxSrv };
    }

    async function push(kind, records, onConfirmed) {
      assertKind(kind);
      var list = Array.isArray(records) ? records : [];
      for (var i = 0; i < list.length; i += PAGE_SIZE) {
        var chunk = list.slice(i, i + PAGE_SIZE);
        var rows = chunk.map(function (record) { return encode(kind, record, uid); });
        var result = await client.from(TABLE).upsert(rows, {
          onConflict: "user_id,kind,item_id"
        });
        if (result && result.error) throw result.error;
        if (typeof onConfirmed === "function") onConfirmed(chunk.map(function (record) { return String(record.id); }));
      }
    }

    function subscribe(onChange) {
      if (typeof client.channel !== "function") throw new TypeError("Realtime is not available on this Supabase client.");
      var channel = client.channel("am-reader-sync-" + uid)
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: TABLE,
          filter: "user_id=eq." + uid
        }, function (event) {
          var row = event && event.new && Object.keys(event.new).length ? event.new : event && event.old;
          if (!row || KINDS.indexOf(row.kind) < 0) return;
          if (typeof onChange === "function") onChange({ kind: row.kind, id: String(row.item_id), event: event });
        });
      channel.subscribe();
      return channel;
    }

    return Object.freeze({
      pull: pull,
      push: push,
      subscribe: subscribe,
      close: function (channel) {
        if (!channel || typeof client.removeChannel !== "function") return Promise.resolve();
        return client.removeChannel(channel);
      }
    });
  }

  return Object.freeze({
    create: create,
    encode: encode,
    decode: decode,
    mergeRecords: mergeRecords,
    kinds: KINDS.slice(),
    pageSize: PAGE_SIZE
  });
});
