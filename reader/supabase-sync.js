/* Optional AM - Reader cloud sync. Local storage remains authoritative unless
 * AM_SUPABASE_CONFIG.enabled is explicitly set to true.
 */
(function (root, factory) {
  "use strict";
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AMReaderSupabaseSync = api;
})(typeof window !== "undefined" ? window : null, function (root) {
  "use strict";

  var META_KEY = "am-reader:supabase-sync-meta:v1";
  var FIREBASE_VERSION = "12.3.0";
  var FIREBASE_CDN = "https://www.gstatic.com/firebasejs/" + FIREBASE_VERSION + "/";

  function stable(value) {
    if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
    if (value && typeof value === "object") {
      return "{" + Object.keys(value).sort().map(function (key) {
        return JSON.stringify(key) + ":" + stable(value[key]);
      }).join(",") + "}";
    }
    return JSON.stringify(value === undefined ? null : value);
  }

  function canSwitchAccount(previousUid, nextUid, hasLocalData) {
    return !previousUid || previousUid === nextUid || !hasLocalData;
  }

  function create(options) {
    options = options || {};
    var remote = options.remote || null;
    var getRecords = options.getRecords || function () { return []; };
    var applyRecords = options.applyRecords || function () {};
    var storage = options.storage || (typeof localStorage !== "undefined" ? localStorage : null);
    var onStatus = options.onStatus || function () {};
    var uid = options.uid || "";
    var timer = null, channel = null, running = null, started = false;
    var status = { enabled: false, signedIn: false, phase: "disabled", error: "", lastSync: 0 };
    var meta = uid ? (loadMeta() || { v: 1, uid: uid, known: { reader_title: [], reader_notification: [] }, lastSync: 0 }) : null;

    function emit(patch) {
      Object.keys(patch || {}).forEach(function (key) { status[key] = patch[key]; });
      try { onStatus(Object.assign({}, status)); } catch (e) {}
    }
    function loadMeta() {
      try {
        var parsed = JSON.parse(storage && storage.getItem(META_KEY) || "null");
        return parsed && parsed.v === 1 ? parsed : null;
      } catch (e) { return null; }
    }
    function saveMeta() {
      if (storage) storage.setItem(META_KEY, JSON.stringify(meta));
    }
    function currentRecords(kind) {
      return (getRecords(kind) || []).filter(function (record) {
        return record && record.id != null && String(record.id) !== "";
      }).map(function (record) {
        var data = record.data && typeof record.data === "object" ? record.data : {};
        return {
          id: String(record.id),
          data: data,
          updatedAt: Math.max(0, Number(record.updatedAt) || Number(data.updatedAt) || Number(data.createdAt) || 0),
          deleted: false
        };
      });
    }
    function reconcile(kind, remoteRecords) {
      var local = currentRecords(kind);
      var known = meta.known[kind] || [];
      var localIds = Object.create(null);
      local.forEach(function (record) { localIds[record.id] = true; });
      var tombstones = known.filter(function (id) { return !localIds[id]; }).map(function (id) {
        return { id: id, data: {}, updatedAt: Date.now(), deleted: true };
      });
      var merge = options.mergeRecords || (root.AMReaderSupabaseRemote && root.AMReaderSupabaseRemote.mergeRecords);
      if (typeof merge !== "function") throw new Error("Правило объединения записей Reader недоступно.");
      var remoteList = Array.isArray(remoteRecords) ? remoteRecords : [];
      var merged = merge(local.concat(tombstones), remoteList);
      var active = merged.filter(function (record) { return !record.deleted; });
      meta.known[kind] = active.map(function (record) { return record.id; }).sort();
      applyRecords(kind, active);
      var remoteById = Object.create(null);
      remoteList.forEach(function (record) { if (record && record.id != null) remoteById[String(record.id)] = record; });
      return {
        all: merged,
        pending: merged.filter(function (record) {
          var existing = remoteById[String(record.id)];
          if (!existing) return true;
          return stable({
            data: record.data || {}, updatedAt: Number(record.updatedAt) || 0, deleted: !!record.deleted
          }) !== stable({
            data: existing.data || {}, updatedAt: Number(existing.updatedAt) || 0, deleted: !!existing.deleted
          });
        })
      };
    }
    async function syncNow() {
      if (!remote || !uid) throw new Error("Облачное хранилище Reader ещё не подключено.");
      if (running) return running;
      emit({ phase: "syncing", error: "" });
      running = (async function () {
        var titlePull = await remote.pull("reader_title", 0);
        var notificationPull = await remote.pull("reader_notification", 0);
        var titles = reconcile("reader_title", titlePull.records);
        var notifications = reconcile("reader_notification", notificationPull.records);
        if (titles.pending.length) await remote.push("reader_title", titles.pending);
        if (notifications.pending.length) await remote.push("reader_notification", notifications.pending);
        meta.lastSync = Date.now();
        saveMeta();
        emit({ phase: "idle", error: "", lastSync: meta.lastSync });
      })().catch(function (error) {
        emit({ phase: "error", error: error && error.message ? error.message : "Не удалось синхронизировать AM - Reader." });
        throw error;
      }).finally(function () { running = null; });
      return running;
    }
    function schedule(delay) {
      if (!remote) return;
      clearTimeout(timer);
      timer = setTimeout(function () { syncNow().catch(function () {}); }, delay || 1800);
    }
    function attachUser(user, modules, config) {
      if (!user || !user.uid) {
        uid = "";
        remote = null;
        if (channel) { channel.unsubscribe(); channel = null; }
        emit({ signedIn: false, phase: "auth-required", error: "Сначала войди в AM-Tracker в этом браузере." });
        return Promise.resolve();
      }
      if (uid === user.uid && remote) return Promise.resolve();
      if (channel) { channel.unsubscribe(); channel = null; }
      uid = user.uid;
      meta = loadMeta();
      var hasLocal = currentRecords("reader_title").length || currentRecords("reader_notification").length;
      if (meta && !canSwitchAccount(meta.uid, uid, hasLocal)) {
        remote = null;
        emit({ signedIn: true, phase: "error", error: "В Reader обнаружен другой Firebase-аккаунт. Локальные данные сохранены; облачная синхронизация остановлена для защиты от смешивания профилей." });
        return Promise.resolve();
      }
      if (!meta || meta.uid !== uid) meta = { v: 1, uid: uid, known: { reader_title: [], reader_notification: [] }, lastSync: 0 };
      var bridge = root.AMSupabaseAuth.createClient({
        firebaseAuth: modules.auth,
        firebaseConfig: root.AM_FIREBASE_CONFIG || {},
        supabaseConfig: config,
        createSupabaseClient: modules.createSupabaseClient
      });
      remote = root.AMReaderSupabaseRemote.create(bridge.client, uid);
      meta.uid = uid;
      saveMeta();
      emit({ signedIn: true, phase: "idle", error: "" });
      return syncNow().then(function () {
        if (remote && typeof remote.subscribe === "function") {
          channel = remote.subscribe(function () { schedule(900); });
        }
      });
    }
    async function start() {
      if (started) return;
      started = true;
      var config = root.AM_SUPABASE_CONFIG || {};
      if (config.enabled !== true) {
        emit({ enabled: false, signedIn: false, phase: "disabled", error: "" });
        return;
      }
      emit({ enabled: true, phase: "connecting", error: "" });
      if (!root.AMSupabaseAuth || !root.AMReaderSupabaseRemote || !root.AM_FIREBASE_CONFIG) {
        emit({ phase: "error", error: "Не загружены модули Firebase или Supabase." });
        return;
      }
      try {
        var firebaseModules = await Promise.all([
          import(FIREBASE_CDN + "firebase-app.js"),
          import(FIREBASE_CDN + "firebase-auth.js"),
          import(config.sdkUrl || "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/+esm")
        ]);
        var appModule = firebaseModules[0], authModule = firebaseModules[1], supabaseModule = firebaseModules[2];
        if (typeof supabaseModule.createClient !== "function") throw new Error("Не удалось загрузить клиент Supabase.");
        var app = appModule.getApps().some(function (item) { return item.name === "[DEFAULT]"; })
          ? appModule.getApp() : appModule.initializeApp(root.AM_FIREBASE_CONFIG);
        var auth;
        try {
          auth = authModule.initializeAuth(app, {
            persistence: [authModule.indexedDBLocalPersistence, authModule.browserLocalPersistence],
            popupRedirectResolver: authModule.browserPopupRedirectResolver
          });
        } catch (error) {
          if (!String(error && error.code || "").includes("already-initialized") && !String(error && error.code || "").includes("already-exists")) throw error;
          auth = authModule.getAuth(app);
        }
        var modules = { auth: auth, createSupabaseClient: supabaseModule.createClient };
        authModule.onAuthStateChanged(auth, function (user) {
          attachUser(user, modules, config).catch(function (error) {
            emit({ phase: "error", error: error && error.message ? error.message : "Ошибка подключения Reader." });
          });
        });
        root.addEventListener("online", function () { if (remote) syncNow().catch(function () {}); });
        root.document.addEventListener("visibilitychange", function () {
          if (root.document.visibilityState === "visible" && remote) syncNow().catch(function () {});
        });
        setInterval(function () {
          if (remote && root.document.visibilityState === "visible") syncNow().catch(function () {});
        }, 120000);
      } catch (error) {
        emit({ phase: "error", error: error && error.message ? error.message : "Не удалось запустить облачную синхронизацию Reader." });
      }
    }
    return Object.freeze({
      start: start,
      syncNow: syncNow,
      notifyLocalChange: function () { schedule(1800); },
      getStatus: function () { return Object.assign({}, status); }
    });
  }

  return Object.freeze({ create: create, canSwitchAccount: canSwitchAccount, metaKey: META_KEY, stable: stable });
});
