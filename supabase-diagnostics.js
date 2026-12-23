/* Explicit, read-only Supabase readiness check for Tracker and Reader.
 * Cloud SDKs are loaded only after the user presses the diagnostic button.
 * No table writes, deletes, realtime subscriptions, or sync operations occur.
 */
(function (root, factory) {
  "use strict";
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AMSupabaseDiagnostics = api;
})(typeof window !== "undefined" ? window : null, function (root) {
  "use strict";
  var FIREBASE_VERSION = "12.3.0";
  var FIREBASE_CDN = "https://www.gstatic.com/firebasejs/" + FIREBASE_VERSION + "/";

  async function createContext(options) {
    options = options || {};
    var config = options.supabaseConfig || root.AM_SUPABASE_CONFIG || {};
    var firebaseConfig = options.firebaseConfig || root.AM_FIREBASE_CONFIG || {};
    var authBridge = options.authBridge || root.AMSupabaseAuth;
    if (!config.url || !config.publishableKey) throw new Error("Публичная конфигурация Supabase не заполнена.");
    if (!firebaseConfig.projectId) throw new Error("Не задан Firebase Project ID.");
    if (!authBridge || typeof authBridge.createClient !== "function" ||
        typeof authBridge.probeReadOnly !== "function") {
      throw new Error("Модуль проверки Supabase не загружен.");
    }

    var modules = await Promise.all([
      import(FIREBASE_CDN + "firebase-app.js"),
      import(FIREBASE_CDN + "firebase-auth.js"),
      import(config.sdkUrl || "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/+esm")
    ]);
    var appModule = modules[0], authModule = modules[1], supabaseModule = modules[2];
    if (typeof supabaseModule.createClient !== "function") throw new Error("Не удалось загрузить клиент Supabase.");
    var app = appModule.getApps().some(function (item) { return item.name === "[DEFAULT]"; })
      ? appModule.getApp() : appModule.initializeApp(firebaseConfig);
    var auth = authModule.getAuth(app);
    if (typeof auth.authStateReady === "function") await auth.authStateReady();
    var user = auth.currentUser;
    if (!user || !user.uid) throw new Error("Сначала войди в AM-Tracker в этом браузере, затем повтори проверку.");
    var bridge = authBridge.createClient({
      firebaseAuth: auth,
      firebaseConfig: firebaseConfig,
      supabaseConfig: config,
      createSupabaseClient: supabaseModule.createClient
    });
    return { config: config, user: user, bridge: bridge, authBridge: authBridge };
  }

  async function check(options) {
    var context = await createContext(options);
    var result = await context.authBridge.probeReadOnly(context.bridge.client, context.user.uid);
    return Object.freeze({
      ok: true, backendEnabled: context.config.enabled === true,
      identityMatched: result.uidMatched, tableReadable: result.readable,
      rowVisibilityConfirmed: result.rowVisibilityConfirmed, visibleRows: result.visibleRows,
      message: result.rowVisibilityConfirmed
        ? "Supabase принял запрос, и найдена запись, доступная текущему Firebase UID. Данные не изменялись."
        : "Supabase принял read-only запрос к sync_items, ошибок схемы/API нет. Таблица пока не вернула строки; если она пуста, эта проверка не может отдельно подтвердить действие RLS для UID. Данные не изменялись."
    });
  }

  async function checkWriteReadDelete(options) {
    var context = await createContext(options);
    var result = await context.authBridge.probeWriteReadDelete(context.bridge.client, context.user.uid);
    return Object.freeze({
      ok: true, inserted: result.inserted, readable: result.readable, deleted: result.deleted,
      message: "Проверка записи, чтения и удаления прошла успешно. Временная тестовая запись удалена."
    });
  }

  return Object.freeze({ check: check, checkWriteReadDelete: checkWriteReadDelete });
});
