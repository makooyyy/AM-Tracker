/* Shared Firebase -> Supabase client factory.
 * Firebase remains the sole identity provider. Supabase validates the signed
 * Firebase JWT; the local claim checks below are only a fail-fast guard.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AMSupabaseAuth = api;
})(typeof window !== "undefined" ? window : null, function () {
  "use strict";

  function decodePayload(token) {
    if (typeof token !== "string") throw new TypeError("Firebase ID token is missing.");
    var parts = token.split(".");
    if (parts.length !== 3) throw new TypeError("Firebase ID token has an invalid format.");
    var encoded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (encoded.length % 4) encoded += "=";
    var json;
    if (typeof atob === "function") {
      var binary = atob(encoded);
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      json = typeof TextDecoder === "function"
        ? new TextDecoder().decode(bytes)
        : decodeURIComponent(Array.prototype.map.call(bytes, function (b) {
            return "%" + b.toString(16).padStart(2, "0");
          }).join(""));
    } else if (typeof Buffer !== "undefined") {
      json = Buffer.from(encoded, "base64").toString("utf8");
    } else {
      throw new Error("JWT decoding is unavailable in this environment.");
    }
    return JSON.parse(json);
  }

  function validateFirebaseToken(token, uid, projectId, nowMs) {
    if (typeof uid !== "string" || !uid) throw new TypeError("A signed-in Firebase UID is required.");
    if (typeof projectId !== "string" || !projectId) throw new TypeError("Firebase Project ID is required.");
    var claims = decodePayload(token);
    var expectedIssuer = "https://securetoken.google.com/" + projectId;
    var audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    var now = (Number(nowMs) || Date.now()) / 1000;
    if (claims.iss !== expectedIssuer) throw new Error("Firebase token issuer does not match the configured project.");
    if (audience.indexOf(projectId) < 0) throw new Error("Firebase token audience does not match the configured project.");
    if (claims.sub !== uid) throw new Error("Firebase token subject does not match the signed-in user.");
    if (!Number.isFinite(Number(claims.exp)) || Number(claims.exp) <= now) throw new Error("Firebase ID token has expired.");
    if (claims.role != null && claims.role !== "anon" && claims.role !== "authenticated") {
      throw new Error("Firebase token contains an unsupported database role.");
    }
    return claims;
  }

  async function probeReadOnly(client, uid) {
    if (typeof uid !== "string" || !uid) throw new TypeError("A signed-in Firebase UID is required.");
    if (!client || typeof client.from !== "function") throw new TypeError("A Supabase client is required.");
    var result = await client.from("sync_items")
      .select("kind,item_id,deleted,updated_at")
      .eq("user_id", uid)
      .limit(1);
    if (result && result.error) {
      var error = result.error;
      var code = String(error.code || "");
      var status = Number(error.status || error.statusCode || 0);
      var category = code === "42P01" || code === "PGRST205"
        ? "schema"
        : code === "42501" || code === "PGRST301" || status === 401 || status === 403
          ? "authorization" : "connection";
      var message = category === "schema"
        ? "Таблица sync_items или нужные столбцы не найдены. Проверь SQL-миграцию."
        : category === "authorization"
          ? "Supabase отклонил чтение. Проверь Firebase Third-Party Auth и политики RLS."
          : "Не удалось выполнить проверку Supabase. Проверь проект и сетевое соединение.";
      var failure = new Error(message);
      failure.code = code || "SUPABASE_READ_FAILED";
      failure.category = category;
      throw failure;
    }
    return Object.freeze({
      ok: true,
      table: "sync_items",
      uidMatched: true,
      readable: true,
      visibleRows: result && Array.isArray(result.data) ? result.data.length : 0,
      rowVisibilityConfirmed: !!(result && Array.isArray(result.data) && result.data.length)
    });
  }

  async function probeWriteReadDelete(client, uid) {
    if (typeof uid !== "string" || !uid) throw new TypeError("A signed-in Firebase UID is required.");
    if (!client || typeof client.from !== "function") throw new TypeError("A Supabase client is required.");
    var suffix = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    var itemId = "am-diagnostic-" + suffix;
    var row = { user_id: uid, kind: "sync_meta", item_id: itemId,
      payload: { purpose: "temporary-connectivity-check", version: 1 }, deleted: false };
    var inserted = false, verified = false, deleted = false;
    try {
      var write = await client.from("sync_items").insert(row);
      if (write && write.error) throw write.error;
      inserted = true;
      var read = await client.from("sync_items").select("user_id,kind,item_id,payload")
        .eq("user_id", uid).eq("kind", "sync_meta").eq("item_id", itemId).limit(1);
      if (read && read.error) throw read.error;
      verified = !!(read && Array.isArray(read.data) && read.data.length === 1 &&
        read.data[0].user_id === uid && read.data[0].item_id === itemId &&
        read.data[0].payload && read.data[0].payload.purpose === "temporary-connectivity-check");
      if (!verified) throw new Error("Supabase не вернул временную тестовую запись для текущего UID.");
    } finally {
      if (inserted) {
        var removal = await client.from("sync_items").delete()
          .eq("user_id", uid).eq("kind", "sync_meta").eq("item_id", itemId);
        if (removal && removal.error) throw new Error("Тестовая запись создана, но её автоматическое удаление не подтвердилось. Повтори проверку удаления в Supabase.");
        var confirmation = await client.from("sync_items").select("item_id")
          .eq("user_id", uid).eq("kind", "sync_meta").eq("item_id", itemId).limit(1);
        if (confirmation && confirmation.error) throw new Error("Запись удалена, но проверить её отсутствие не удалось.");
        deleted = !(confirmation && Array.isArray(confirmation.data) && confirmation.data.length);
        if (!deleted) throw new Error("Тестовая запись всё ещё видна после удаления. Не включай синхронизацию.");
      }
    }
    return Object.freeze({ ok: true, inserted: inserted, readable: verified, deleted: deleted });
  }

  function createClient(options) {
    options = options || {};
    var auth = options.firebaseAuth;
    var createSupabaseClient = options.createSupabaseClient;
    var config = options.supabaseConfig || {};
    var firebaseConfig = options.firebaseConfig || {};
    if (!auth || !("currentUser" in auth)) throw new TypeError("Firebase Auth instance is required.");
    if (typeof createSupabaseClient !== "function") throw new TypeError("Supabase createClient function is required.");
    if (!config.url || !config.publishableKey) throw new TypeError("Supabase public configuration is incomplete.");
    if (!firebaseConfig.projectId) throw new TypeError("Firebase Project ID is required.");

    async function getAccessToken() {
      var user = auth.currentUser;
      if (!user) return null;
      if (typeof user.getIdToken !== "function") throw new TypeError("Firebase user cannot issue an ID token.");
      var token = await user.getIdToken(false);
      validateFirebaseToken(token, user.uid, firebaseConfig.projectId);
      return token;
    }

    var client = createSupabaseClient(config.url, config.publishableKey, {
      accessToken: getAccessToken
    });
    return Object.freeze({ client: client, getAccessToken: getAccessToken });
  }

  return Object.freeze({
    createClient: createClient,
    probeReadOnly: probeReadOnly,
    probeWriteReadDelete: probeWriteReadDelete,
    decodePayload: decodePayload,
    validateFirebaseToken: validateFirebaseToken
  });
});
