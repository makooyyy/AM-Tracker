/* AM Tracker Supabase remote adapter.
 * This module is deliberately not wired into production yet. Firebase remains
 * the active backend until auth claims, schema migration and data migration are
 * verified. The adapter implements the existing sync.js remote contract.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AMSupabaseRemote = api;
})(typeof window !== "undefined" ? window : null, function () {
  "use strict";

  var TABLE = "sync_items";
  var PAGE_SIZE = 500;
  var TO_REMOTE = Object.freeze({
    t: "title",
    awards: "awards",
    progress: "progress",
    profile: "profile",
    log: "activity_log"
  });
  var FROM_REMOTE = Object.freeze({
    title: "t",
    awards: "awards",
    progress: "progress",
    profile: "profile",
    activity_log: "log"
  });

  function assertUid(uid) {
    if (typeof uid !== "string" || !uid.trim()) throw new TypeError("A Firebase UID is required.");
    return uid;
  }

  function toItemId(doc) {
    if (doc.kind === "t" || doc.kind === "log") return String(doc.id);
    return "";
  }

  function encodeDocument(doc) {
    if (!doc || !TO_REMOTE[doc.kind]) throw new TypeError("Unsupported Tracker sync kind.");
    if (doc.id === undefined || doc.id === null) throw new TypeError("A sync document ID is required.");
    var payload = {
      json: typeof doc.json === "string" ? doc.json : "",
      epoch: Number(doc.epoch) || 0,
      updatedAt: Number(doc.updatedAt) || 0
    };
    return {
      kind: TO_REMOTE[doc.kind],
      item_id: toItemId(doc),
      payload: payload,
      deleted: !!doc.deleted
    };
  }

  function decodeDocument(row) {
    if (!row || !FROM_REMOTE[row.kind]) return null;
    var payload = row.payload && typeof row.payload === "object" ? row.payload : {};
    var id = row.item_id == null ? "" : String(row.item_id);
    var kind = FROM_REMOTE[row.kind];
    var key = kind === "t" ? "t:" + encodeURIComponent(id) :
      kind === "log" ? "log:" + id : kind;
    var srv = row.updated_at ? new Date(row.updated_at).getTime() : 0;
    return {
      key: key,
      kind: kind,
      id: id,
      json: typeof payload.json === "string" ? payload.json : "",
      deleted: !!row.deleted,
      updatedAt: Number(payload.updatedAt) || 0,
      epoch: Number(payload.epoch) || 0,
      srv: Number.isFinite(srv) ? srv : 0
    };
  }

  function createSupabaseRemote(client, uid) {
    assertUid(uid);
    if (!client || typeof client.from !== "function") throw new TypeError("A Supabase client is required.");

    return {
      pull: async function (sinceMs) {
        var since = Number(sinceMs) > 0 ? new Date(Math.max(0, Number(sinceMs))).toISOString() : null;
        var rows = [], offset = 0, maxSrv = 0;
        while (true) {
          var query = client.from(TABLE).select("kind,item_id,payload,deleted,updated_at")
            .eq("user_id", uid)
            .in("kind", Object.keys(FROM_REMOTE))
            .order("updated_at", { ascending: true })
            .order("kind", { ascending: true })
            .order("item_id", { ascending: true })
            .range(offset, offset + PAGE_SIZE - 1);
          if (since) query = query.gt("updated_at", since);
          var result = await query;
          if (result && result.error) throw result.error;
          var page = result && Array.isArray(result.data) ? result.data : [];
          page.forEach(function (row) {
            var doc = decodeDocument(row);
            if (!doc) return;
            rows.push(doc);
            if (doc.srv > maxSrv) maxSrv = doc.srv;
          });
          if (page.length < PAGE_SIZE) break;
          offset += PAGE_SIZE;
        }
        return { docs: rows, maxSrv: maxSrv };
      },

      push: async function (docs, onConfirmed) {
        var list = Array.isArray(docs) ? docs : [];
        for (var i = 0; i < list.length; i += PAGE_SIZE) {
          var chunk = list.slice(i, i + PAGE_SIZE);
          var rows = chunk.map(function (doc) {
            var encoded = encodeDocument(doc);
            return {
              user_id: uid,
              kind: encoded.kind,
              item_id: encoded.item_id,
              payload: encoded.payload,
              deleted: encoded.deleted
            };
          });
          var result = await client.from(TABLE).upsert(rows, {
            onConflict: "user_id,kind,item_id"
          });
          if (result && result.error) throw result.error;
          if (typeof onConfirmed === "function") onConfirmed(chunk.map(function (doc) { return doc.key; }));
        }
      },

      deleteAll: async function () {
        var result = await client.from(TABLE).delete().eq("user_id", uid);
        if (result && result.error) throw result.error;
      }
    };
  }

  return Object.freeze({
    create: createSupabaseRemote,
    encodeDocument: encodeDocument,
    decodeDocument: decodeDocument,
    table: TABLE,
    pageSize: PAGE_SIZE
  });
});
