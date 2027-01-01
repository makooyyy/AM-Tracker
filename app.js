/*
 * AM Tracker — the whole app in one file (no build step). Sections, in order:
 *   constants          storage keys, ranks, achievements, tag lists
 *   helpers            scoring formula, awards logic, title CRUD, AniList search
 *   backup import      validation of imported / cloud-synced data
 *   persistence        load/save (IndexedDB, localStorage fallback), activity log
 *   svg pieces         radar chart and small icons
 *   view: library      title list, search, filters, awards tab
 *   view: detail       a single title: rating, tags, notes, rating switcher
 *   view: profile      rank, achievements, activity, settings
 *   profile & account  nickname/avatar editor, sign-in and sync status
 *   render + handlers  render() redraws #app; attachHandlers() wires the buttons
 *   bridge for sync.js window.AMApp — the interface sync.js uses to read/write data
 *   boot               load data, start sync, register the service worker
 */
(function (Date) {
  "use strict";

  var testProfile=window.AMTestProfile;
  Date=testProfile?testProfile.Date:globalThis.Date;
  function appLocalStorage(){return testProfile?testProfile.storage:window.localStorage;}

  var STORAGE_KEY = "manhwa-tracker:data:v1";
  var AWARDS_STORAGE_KEY = "manhwa-tracker:awards:v1";
  var AWARD_CANDIDATES_STORAGE_KEY = "manhwa-tracker:award-candidates:v1";
  var AWARD_EDIT_USED_STORAGE_KEY = "manhwa-tracker:award-edit-used:v1";
  var ACTIVITY_LOG_STORAGE_KEY = "manhwa-tracker:activity-log:v1";
  var ACTIVITY_LOG_MAX = 3000;
  var applyingRemote = false; // true while cloud changes are being written into state (must not trigger a sync)
  var SYNC_META_KEY = "manhwa-tracker:sync:v1";
  var SHOP_STORAGE_KEY = "manhwa-tracker:shop:v1";
  var SHOP_CART_STORAGE_KEY = "manhwa-tracker:shop-cart:v1";
  var XP_STORAGE_KEY = "manhwa-tracker:xp:v1";
  var ACHIEVEMENTS_STORAGE_KEY = "manhwa-tracker:achievements:v1";
  var WINTER_STORAGE_KEY = "manhwa-tracker:winter-2026:v1";
  var RATING_DRAFTS_KEY = "manhwa-tracker:rating-drafts:v1";
  var RECENT_OPENED_KEY = "manhwa-tracker:recent-opened:v1";
  var Features = window.AMFeatures;
  var CHANGELOG_SEEN_KEY = "manhwa-tracker:changelog-seen:v1";

  // Storage backend: IndexedDB (no practical size cap, unlike localStorage's
  // ~5-10MB ceiling) with a one-time migration from the old localStorage data,
  // and a full fallback to localStorage if IndexedDB isn't available at all.
  var IDB_NAME = testProfile ? "manhwa-tracker-test-db" : "manhwa-tracker-db";
  var IDB_STORE = "kv";
  var IDB_MIGRATED_KEY = "manhwa-tracker:idb-migrated:v1";
  var idbAvailable = true;
  var idbConnPromise = null;

  function openIdb() {
    if (idbConnPromise) return idbConnPromise;
    idbConnPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error("indexeddb unsupported")); return; }
      var req;
      try {
        req = window.indexedDB.open(IDB_NAME, 1);
      } catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("indexeddb open failed")); };
      req.onblocked = function () { reject(new Error("indexeddb blocked")); };
    });
    return idbConnPromise;
  }

  function idbGet(key) {
    return openIdb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx;
        try { tx = db.transaction(IDB_STORE, "readonly"); } catch (e) { reject(e); return; }
        var req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  function idbSet(key, value) {
    return openIdb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx;
        try { tx = db.transaction(IDB_STORE, "readwrite"); } catch (e) { reject(e); return; }
        tx.objectStore(IDB_STORE).put(value, key);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error || new Error("indexeddb write aborted")); };
      });
    });
  }

  function localSetPromise(key, value) {
    return new Promise(function (resolve, reject) {
      try {
        appLocalStorage().setItem(key, JSON.stringify(value));
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  }

  // Picks the active backend (IndexedDB, or localStorage if IDB isn't usable
  // in this browser) — every save*() function below goes through this.
  var storageWrites = {};
  var pendingStorageWrites = 0;
  var storageVersions = {};
  var failedWrites = {};
  var retryingStorage = false;

  // Snapshot and serialize writes per key. A slow older write must never
  // overwrite a newer value, including after a failed write is retried.
  function cloneStorageValue(value) {
    // Native structured cloning avoids the stringify/parse round trip on
    // supported browsers; JSON remains the compatibility fallback.
    if (typeof structuredClone === "function") {
      try { return structuredClone(value); } catch (e) {}
    }
    return JSON.parse(JSON.stringify(value));
  }

  function persistKey(key, value) {
    var snapshot = cloneStorageValue(value);
    pendingStorageWrites++;
    patchDataStatus();
    var version = (storageVersions[key] || 0) + 1;
    storageVersions[key] = version;
    var write = (storageWrites[key] || Promise.resolve()).catch(function () {}).then(function () {
      return idbAvailable ? idbSet(key, snapshot) : localSetPromise(key, snapshot);
    }).then(function () {
      if (storageVersions[key] === version) delete failedWrites[key];
      patchStorageNotice();
    }, function (err) {
      if (storageVersions[key] === version) failedWrites[key] = snapshot;
      patchStorageNotice();
      throw err;
    });
    write = write.finally(function () { pendingStorageWrites--; patchDataStatus(); });
    storageWrites[key] = write;
    return write;
  }

  function storageNoticeHtml() {
    if (!Object.keys(failedWrites).length) return "";
    return '<div class="mt-error" role="alert">Не удалось сохранить часть данных на устройстве. ' +
      'Не закрывай приложение до успешной повторной попытки.' +
      '<button class="mt-ghost-btn" id="retry-storage-btn"' + (retryingStorage ? ' disabled' : '') + '>' +
      (retryingStorage ? 'Сохраняю…' : 'Повторить сохранение') + '</button></div>';
  }

  function patchStorageNotice() {
    patchDataStatus();
    var el = document.getElementById("storage-notice");
    if (!el) return;
    el.innerHTML = storageNoticeHtml();
    var btn = document.getElementById("retry-storage-btn");
    if (btn) btn.onclick = retryFailedWrites;
  }

  function retryFailedWrites() {
    if (retryingStorage) return Promise.resolve();
    retryingStorage = true;
    var keys = Object.keys(failedWrites);
    patchStorageNotice();
    return Promise.all(keys.map(function (key) {
      // Wait for a newer in-flight write before choosing what to retry.
      return (storageWrites[key] || Promise.resolve()).catch(function () {}).then(function () {
        if (Object.prototype.hasOwnProperty.call(failedWrites, key)) {
          return persistKey(key, failedWrites[key]).catch(function () {});
        }
      });
    })).then(function () { retryingStorage = false; patchStorageNotice(); });
  }

  function persistChangelogSeen(version) {
    persistKey(CHANGELOG_SEEN_KEY, version).catch(function () {});
  }

  var DEFAULT_CRITERIA = ["Рисовка", "Сюжет", "Персонажи", "Темп/Ритм", "Атмосфера"];

  // XP awarded per meaningful action — mirrors the activity-log event types.
  // "add"/"rated"/"award" are also used to seed a one-time XP baseline from
  // the library's existing history (see seedXpFromCurrentState), so a
  // long-time user doesn't start at rank zero after this update.
  var XP_VALUES = { add: 5, rated: 25, rated_review: 45, status: 3, award: 15, delete: 0 };

  // Rank tiers, lowest first. Each needs a strictly higher minXp than the last.
  var RANKS = [
    { name: "Новичок", minXp: 0, gradient: ["#6E6C6E", "#A8A6A8"], icon: "🌱" },
    { name: "Любитель", minXp: 200, gradient: ["#7A9B8A", "#9FBFAE"], icon: "📖" },
    { name: "Читатель", minXp: 500, gradient: ["#5C8AA0", "#7FB4CC"], icon: "📚" },
    { name: "Знаток", minXp: 1000, gradient: ["#6478A8", "#8CA0D0"], icon: "🔎" },
    { name: "Ценитель", minXp: 2000, gradient: ["#8C7FA0", "#B0A0C4"], icon: "🎭" },
    { name: "Эксперт", minXp: 3500, gradient: ["#A87C8C", "#D9838F"], icon: "⭐" },
    { name: "Мастер", minXp: 5500, gradient: ["#C9BFA8", "#D9C9A0"], icon: "🎖️" },
    { name: "Виртуоз", minXp: 8500, gradient: ["#E7E3DC", "#C9BFA8"], icon: "💎" },
    { name: "Легенда", minXp: 13000, gradient: ["#E7E3DC", "#C9BFA8", "#8CA0D0"], icon: "👑" }
  ];

  function rankIndexForXp(xp) {
    var idx = 0;
    for (var i = 0; i < RANKS.length; i++) {
      if (xp >= RANKS[i].minXp) idx = i; else break;
    }
    return idx;
  }

  // One-time baseline so existing history counts toward XP immediately,
  // instead of everyone starting at 0 the moment this feature ships.
  function seedXpFromCurrentState() {
    var ratedCount = 0;
    state.manhwas.forEach(function (m) { if (m.rated) ratedCount++; });
    var awardCount = 0;
    Object.keys(state.awardWinners).forEach(function (monthKey) {
      awardCount += Object.keys(state.awardWinners[monthKey]).length;
    });
    return state.manhwas.length * XP_VALUES.add + ratedCount * XP_VALUES.rated + awardCount * XP_VALUES.award;
  }

  /* ---------- constants: ranks, achievements, tables, changelog ---------- */
  function ratedTitlesCount() {
    var n = 0;
    state.manhwas.forEach(function (m) { if (m.rated) n++; });
    return n;
  }
  function droppedTitlesCount() {
    var n = 0;
    state.manhwas.forEach(function (m) { if (m.status === "dropped") n++; });
    return n;
  }
  function reviewCount() {
    return state.activityLog.filter(function (e) { return e.type === "rated_review" || e.type === "rerated_review"; }).length;
  }
  function totalAwardWinsCount() {
    var n = 0;
    Object.keys(state.awardWinners).forEach(function (mk) { n += Object.keys(state.awardWinners[mk]).length; });
    return n;
  }
  function categoryEverWon(categoryKey) {
    return Object.keys(state.awardWinners).some(function (mk) { return !!state.awardWinners[mk][categoryKey]; });
  }
  function anyMonthFullyDecided() {
    return Object.keys(state.awardWinners).some(function (mk) {
      var avail = availableCategoriesForMonth(mk);
      if (!avail.length) return false;
      return avail.every(function (ck) { return !!state.awardWinners[mk][ck]; });
    });
  }
  function rockBottomEver() {
    return state.activityLog.some(function (e) {
      return (e.type === "rated" || e.type === "rated_review" || e.type === "rerated" || e.type === "rerated_review") &&
        e.extra && e.extra.score === 1;
    });
  }
  // Longest-ever run of consecutive calendar days with at least one logged
  // action — checked against the full log, so an achievement stays earned
  // even if the streak later breaks.
  function longestStreakDays() {
    var days = {};
    state.activityLog.forEach(function (e) {
      var d = new Date(e.ts);
      days[d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate())] = true;
    });
    var keys = Object.keys(days).sort();
    var longest = 0, current = 0, prevTime = null;
    keys.forEach(function (k) {
      var t = new Date(k + "T00:00:00").getTime();
      current = (prevTime !== null && t - prevTime === 86400000) ? current + 1 : 1;
      if (current > longest) longest = current;
      prevTime = t;
    });
    return longest;
  }
  function countByStatus(statusId) {
    var n = 0;
    state.manhwas.forEach(function (m) { if (m.status === statusId) n++; });
    return n;
  }
  function distinctGenresCount() {
    var set = {};
    state.manhwas.forEach(function (m) { (m.genres || []).forEach(function (g) { set[g] = true; }); });
    return Object.keys(set).length;
  }
  function hasCustomCriterion() {
    return state.manhwas.some(function (m) {
      return m.criteria.some(function (c) { return DEFAULT_CRITERIA.indexOf(c.name) === -1; });
    });
  }
  function hasAllThreeTypes() {
    var set = {};
    state.manhwas.forEach(function (m) { set[m.type || "manhwa"] = true; });
    return TYPES.every(function (t) { return set[t.id]; });
  }
  function perfectScoreEver() {
    return state.manhwas.some(function (m) { return ratedScore(m) === 100; });
  }
  function allAwardCategoriesEverWon() {
    return AWARD_CATEGORY_KEYS.every(function (ck) { return categoryEverWon(ck); });
  }
  function monthsFullyDecidedCount() {
    var n = 0;
    Object.keys(state.awardWinners).forEach(function (mk) {
      var avail = availableCategoriesForMonth(mk);
      if (avail.length && avail.every(function (ck) { return !!state.awardWinners[mk][ck]; })) n++;
    });
    return n;
  }
  function anyYearHasChampion() {
    var years = {};
    Object.keys(state.awardWinners).forEach(function (mk) { years[mk.split("-")[0]] = true; });
    return Object.keys(years).some(function (y) { return championsForYear(parseInt(y, 10)).length > 0; });
  }
  function activityInHourRange(startHour, endHour) {
    return state.activityLog.some(function (e) {
      var h = new Date(e.ts).getHours();
      return h >= startHour && h < endHour;
    });
  }
  function maxActionsInOneDay() {
    var days = {};
    state.activityLog.forEach(function (e) {
      var d = new Date(e.ts);
      var key = d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
      days[key] = (days[key] || 0) + 1;
    });
    var max = 0;
    Object.keys(days).forEach(function (k) { if (days[k] > max) max = days[k]; });
    return max;
  }

  var ACHIEVEMENT_CATEGORIES = [
    "Библиотека", "Жанры и типы", "Оценки", "Рецензии", "Премии", "Статусы", "Активность", "Ранг"
  ];

  var ACHIEVEMENTS = [
    // Библиотека
    { id: "first_add", category: "Библиотека", name: "Первый шаг", desc: "Добавь свой первый тайтл", icon: "🎬", xp: 10,
      check: function () { return state.manhwas.length >= 1; } },
    { id: "collect_10", category: "Библиотека", name: "Начало пути", desc: "10 тайтлов в библиотеке", icon: "🌱", xp: 15,
      check: function () { return state.manhwas.length >= 10; } },
    { id: "collect_50", category: "Библиотека", name: "Коллекционер", desc: "50 тайтлов в библиотеке", icon: "📚", xp: 30,
      check: function () { return state.manhwas.length >= 50; } },
    { id: "collect_100", category: "Библиотека", name: "Библиофил", desc: "100 тайтлов в библиотеке", icon: "🏛️", xp: 60,
      check: function () { return state.manhwas.length >= 100; } },
    { id: "collect_150", category: "Библиотека", name: "Книжный червь", desc: "150 тайтлов в библиотеке", icon: "🐛", xp: 90,
      check: function () { return state.manhwas.length >= 150; } },
    { id: "collect_250", category: "Библиотека", name: "Легендарная полка", desc: "250 тайтлов в библиотеке", icon: "🗿", xp: 120,
      check: function () { return state.manhwas.length >= 250; } },
    { id: "collect_400", category: "Библиотека", name: "Архивариус", desc: "400 тайтлов в библиотеке", icon: "🗄️", xp: 160,
      check: function () { return state.manhwas.length >= 400; } },
    { id: "collect_600", category: "Библиотека", name: "Хранитель библиотеки", desc: "600 тайтлов в библиотеке", icon: "🏰", xp: 220,
      check: function () { return state.manhwas.length >= 600; } },
    { id: "collect_1000", category: "Библиотека", name: "Бесконечная полка", desc: "1000 тайтлов в библиотеке", icon: "♾️", xp: 300,
      check: function () { return state.manhwas.length >= 1000; } },

    // Жанры и типы
    { id: "genres_5", category: "Жанры и типы", name: "Разносторонний вкус", desc: "5 разных жанров в библиотеке", icon: "🎭", xp: 20,
      check: function () { return distinctGenresCount() >= 5; } },
    { id: "genres_10", category: "Жанры и типы", name: "Знаток жанров", desc: "10 разных жанров в библиотеке", icon: "🌈", xp: 40,
      check: function () { return distinctGenresCount() >= 10; } },
    { id: "genres_20", category: "Жанры и типы", name: "Энциклопедист", desc: "20 разных жанров в библиотеке", icon: "📖", xp: 90,
      check: function () { return distinctGenresCount() >= 20; } },
    { id: "all_types", category: "Жанры и типы", name: "Три стихии", desc: "В библиотеке есть манхва, манга и маньхуа", icon: "⚡", xp: 30,
      check: function () { return hasAllThreeTypes(); } },
    { id: "custom_criterion", category: "Жанры и типы", name: "Свой стиль", desc: "Добавь свой критерий оценки на любом тайтле", icon: "🎨", xp: 20,
      check: function () { return hasCustomCriterion(); } },

    // Оценки
    { id: "first_rated", category: "Оценки", name: "Первая оценка", desc: "Оцени свой первый тайтл", icon: "⭐", xp: 10,
      check: function () { return ratedTitlesCount() >= 1; } },
    { id: "rated_10", category: "Оценки", name: "Втянулся", desc: "Оцени 10 тайтлов", icon: "✨", xp: 15,
      check: function () { return ratedTitlesCount() >= 10; } },
    { id: "rated_50", category: "Оценки", name: "Критик", desc: "Оцени 50 тайтлов", icon: "🧐", xp: 40,
      check: function () { return ratedTitlesCount() >= 50; } },
    { id: "rated_100", category: "Оценки", name: "Мастер оценок", desc: "Оцени 100 тайтлов", icon: "🎓", xp: 80,
      check: function () { return ratedTitlesCount() >= 100; } },
    { id: "rated_150", category: "Оценки", name: "Гуру оценок", desc: "Оцени 150 тайтлов", icon: "🧠", xp: 120,
      check: function () { return ratedTitlesCount() >= 150; } },
    { id: "rated_250", category: "Оценки", name: "Ходячая энциклопедия", desc: "Оцени 250 тайтлов", icon: "📊", xp: 200,
      check: function () { return ratedTitlesCount() >= 250; } },
    { id: "perfect_score", category: "Оценки", name: "Идеал", desc: "Поставь тайтлу 100/100 по всем критериям", icon: "💯", xp: 35,
      check: function () { return perfectScoreEver(); } },
    { id: "rock_bottom", category: "Оценки", name: "Дно", desc: "Поставь тайтлу оценку 1 по всем критериям", icon: "🤮", xp: 25,
      check: function () { return rockBottomEver(); } },

    // Рецензии
    { id: "first_review", category: "Рецензии", name: "Рецензент", desc: "Напиши первую рецензию при оценке", icon: "📝", xp: 20,
      check: function () { return reviewCount() >= 1; } },
    { id: "review_10", category: "Рецензии", name: "Плодовитый автор", desc: "Напиши 10 рецензий", icon: "🖋️", xp: 70,
      check: function () { return reviewCount() >= 10; } },
    { id: "review_25", category: "Рецензии", name: "Литературный критик", desc: "Напиши 25 рецензий", icon: "📰", xp: 130,
      check: function () { return reviewCount() >= 25; } },

    // Премии
    { id: "first_award", category: "Премии", name: "Первая победа", desc: "Выиграй первую номинацию в премии", icon: "🏆", xp: 20,
      check: function () { return totalAwardWinsCount() >= 1; } },
    { id: "award_10", category: "Премии", name: "Хозяин наград", desc: "Выиграй 10 номинаций суммарно", icon: "🏅", xp: 70,
      check: function () { return totalAwardWinsCount() >= 10; } },
    { id: "award_25", category: "Премии", name: "Коллекция кубков", desc: "Выиграй 25 номинаций суммарно", icon: "🥇", xp: 140,
      check: function () { return totalAwardWinsCount() >= 25; } },
    { id: "ceremony_full", category: "Премии", name: "Церемония закрыта", desc: "Реши все номинации хотя бы за один месяц", icon: "🎊", xp: 40,
      check: function () { return anyMonthFullyDecided(); } },
    { id: "ceremony_full_3", category: "Премии", name: "Постоянный организатор", desc: "Полностью реши номинации за 3 разных месяца", icon: "📅", xp: 90,
      check: function () { return monthsFullyDecidedCount() >= 3; } },
    { id: "year_champion", category: "Премии", name: "Тайтл года", desc: "Стань свидетелем «Тайтла года» хотя бы раз", icon: "👑", xp: 60,
      check: function () { return anyYearHasChampion(); } },
    { id: "won_art", category: "Премии", name: "Признанный художник", desc: "Выиграй номинацию «Лучшая рисовка»", icon: "🖌️", xp: 25,
      check: function () { return categoryEverWon("Рисовка"); } },
    { id: "won_plot", category: "Премии", name: "Мастер сюжета", desc: "Выиграй номинацию «Лучший сюжет»", icon: "📖", xp: 25,
      check: function () { return categoryEverWon("Сюжет"); } },
    { id: "won_chars", category: "Премии", name: "Кастинг-директор", desc: "Выиграй номинацию «Лучшие персонажи»", icon: "🎭", xp: 25,
      check: function () { return categoryEverWon("Персонажи"); } },
    { id: "won_pace", category: "Премии", name: "Чувство ритма", desc: "Выиграй номинацию «Лучший темп»", icon: "⏱️", xp: 25,
      check: function () { return categoryEverWon("Темп/Ритм"); } },
    { id: "won_mood", category: "Премии", name: "Атмосферный критик", desc: "Выиграй номинацию «Лучшая атмосфера»", icon: "🌫️", xp: 25,
      check: function () { return categoryEverWon("Атмосфера"); } },
    { id: "cover_given", category: "Премии", name: "Модный критик", desc: "Присуди «Обложка месяца»", icon: "💅", xp: 25,
      check: function () { return categoryEverWon("cover"); } },
    { id: "worst_given", category: "Премии", name: "Антигерой", desc: "Присуди «Худший тайтл месяца»", icon: "🤢", xp: 25,
      check: function () { return categoryEverWon("worst"); } },
    { id: "all_categories", category: "Премии", name: "Полный комплект", desc: "Выиграй все номинации хотя бы по разу", icon: "🌟", xp: 200,
      check: function () { return allAwardCategoriesEverWon(); } },

    // Статусы
    { id: "dropper_10", category: "Статусы", name: "Серийный дроппер", desc: "Дропни 10 тайтлов", icon: "📉", xp: 40,
      check: function () { return droppedTitlesCount() >= 10; } },
    { id: "dropper_25", category: "Статусы", name: "Безжалостный", desc: "Дропни 25 тайтлов", icon: "⚔️", xp: 90,
      check: function () { return droppedTitlesCount() >= 25; } },
    { id: "completed_50", category: "Статусы", name: "Финишер", desc: "Заверши 50 тайтлов", icon: "🏁", xp: 60,
      check: function () { return countByStatus("done") >= 50; } },
    { id: "completed_150", category: "Статусы", name: "Марафонец чтения", desc: "Заверши 150 тайтлов", icon: "🎽", xp: 150,
      check: function () { return countByStatus("done") >= 150; } },
    { id: "planned_20", category: "Статусы", name: "Список мечты", desc: "20 тайтлов в статусе «В планах»", icon: "📋", xp: 20,
      check: function () { return countByStatus("plan") >= 20; } },
    { id: "reading_5", category: "Статусы", name: "Многозадачность", desc: "5 тайтлов одновременно в статусе «Читаю»", icon: "🤹", xp: 20,
      check: function () { return countByStatus("reading") >= 5; } },

    // Активность
    { id: "streak_3", category: "Активность", name: "Серия из 3", desc: "3 дня активности подряд", icon: "🔥", xp: 15,
      check: function () { return longestStreakDays() >= 3; } },
    { id: "streak_7", category: "Активность", name: "Серия из 7", desc: "7 дней активности подряд", icon: "🔥", xp: 40,
      check: function () { return longestStreakDays() >= 7; } },
    { id: "streak_14", category: "Активность", name: "Серия из 14", desc: "14 дней активности подряд", icon: "🔥", xp: 70,
      check: function () { return longestStreakDays() >= 14; } },
    { id: "streak_30", category: "Активность", name: "Железная воля", desc: "30 дней активности подряд", icon: "🔥", xp: 100,
      check: function () { return longestStreakDays() >= 30; } },
    { id: "streak_60", category: "Активность", name: "Одержимость", desc: "60 дней активности подряд", icon: "💫", xp: 180,
      check: function () { return longestStreakDays() >= 60; } },
    { id: "streak_100", category: "Активность", name: "Легенда постоянства", desc: "100 дней активности подряд", icon: "🌠", xp: 300,
      check: function () { return longestStreakDays() >= 100; } },
    { id: "night_owl", category: "Активность", name: "Ночная сова", desc: "Сделай что-нибудь между полуночью и 4 утра", icon: "🦉", xp: 15,
      check: function () { return activityInHourRange(0, 4); } },
    { id: "early_bird", category: "Активность", name: "Ранняя пташка", desc: "Сделай что-нибудь между 4 и 7 утра", icon: "🐦", xp: 15,
      check: function () { return activityInHourRange(4, 7); } },
    { id: "busy_day", category: "Активность", name: "День марафона", desc: "10+ действий за один день", icon: "⚡", xp: 30,
      check: function () { return maxActionsInOneDay() >= 10; } },

    // Ранг
    { id: "rank_legend", category: "Ранг", name: "Легенда", desc: "Достигни ранга «Легенда»", icon: "👑", xp: 0,
      check: function () { return state.totalXp >= 13000; } }
  ];

  // Declarative goals share the same metric for unlocking and visible progress.
  [
    ['collect',25,'Библиотека','Своя полка','Собери 25 тайтлов в библиотеке','📚',20],
    ['collect',200,'Библиотека','Дом историй','Собери 200 тайтлов в библиотеке','🏠',100],
    ['rated',5,'Оценки','В поисках вкуса','Оцени 5 разных тайтлов','🔍',15],
    ['rated',25,'Оценки','Уверенный голос','Оцени 25 разных тайтлов','🎙️',30],
    ['review',3,'Рецензии','Есть что сказать','Запиши 3 оценки с рецензией','💬',15],
    ['review',5,'Рецензии','Автор колонки','Запиши 5 оценок с рецензией','✍️',25],
    ['review',50,'Рецензии','Литературный обозреватель','Запиши 50 оценок с рецензией','📰',180],
    ['completed',1,'Статусы','До последней страницы','Заверши первый тайтл','📕',10],
    ['completed',5,'Статусы','Пять финалов','5 завершённых тайтлов в библиотеке','🏁',15],
    ['completed',10,'Статусы','Закрытая глава','10 завершённых тайтлов в библиотеке','✅',25],
    ['completed',25,'Статусы','Знаток финалов','25 завершённых тайтлов в библиотеке','🎬',40],
    ['completed',100,'Статусы','Сто историй позади','100 завершённых тайтлов в библиотеке','💯',110],
    ['rerated',1,'Оценки','Второй взгляд','Переоцени тайтл, сохранив прошлую оценку','🔄',15],
    ['rerated',5,'Оценки','Мнение меняется','Сохрани 5 переоценок в истории тайтлов','🔁',30],
    ['rerated',15,'Оценки','Диалог с историей','Сохрани 15 переоценок в истории тайтлов','🪞',65],
    ['rerated',30,'Оценки','Взгляд сквозь время','Сохрани 30 переоценок в истории тайтлов','⏳',120],
    ['manhwa',10,'Жанры и типы','Мир манхвы','Собери 10 манхв','🇰🇷',20],
    ['manhwa',50,'Жанры и типы','По следам вебтунов','Собери 50 манхв','🌆',55],
    ['manga',5,'Жанры и типы','Чёрным по белому','Собери 5 манг','🖋️',20],
    ['manga',20,'Жанры и типы','Мастер панелей','Собери 20 манг','🇯🇵',45],
    ['manhua',5,'Жанры и типы','Новый горизонт','Собери 5 маньхуа','🏮',20],
    ['manhua',20,'Жанры и типы','Путь дракона','Собери 20 маньхуа','🐉',45],
    ['covered',10,'Библиотека','Галерея обложек','Добавь обложки к 10 тайтлам','🖼️',20],
    ['covered',50,'Библиотека','Куратор коллекции','Добавь обложки к 50 тайтлам','🎨',60],
    ['annotated',5,'Рецензии','На полях','Оставь непустые заметки у 5 разных тайтлов','🗒️',20],
    ['annotated',20,'Рецензии','Личный дневник','Оставь непустые заметки у 20 разных тайтлов','📓',60],
    ['award',50,'Премии','Золотой фонд','Вручи 50 месячных наград суммарно','🏆',180],
    ['award',100,'Премии','Академия историй','Вручи 100 месячных наград суммарно','🏛️',250],
    ['ceremonies',6,'Премии','Шесть церемоний','Полностью реши номинации за 6 разных месяцев','🎟️',130],
    ['ceremonies',12,'Премии','Двенадцать церемоний','Полностью реши номинации за 12 разных месяцев','🎊',220],
    ['activeDays',10,'Активность','Приятная привычка','10 разных дней с действиями в сохранённой истории','📅',20],
    ['activeDays',30,'Активность','Всегда возвращаюсь','30 разных дней с действиями в сохранённой истории','🧭',65],
    ['activeDays',100,'Активность','Сто дней историй','100 разных дней с действиями в сохранённой истории','🌅',180],
    ['xp',200,'Ранг','Уже любитель','Достигни ранга «Любитель»','📖',0],
    ['xp',500,'Ранг','Настоящий читатель','Достигни ранга «Читатель»','📚',0],
    ['xp',1000,'Ранг','Знание — сила','Достигни ранга «Знаток»','🔎',0],
    ['xp',2000,'Ранг','Тонкий вкус','Достигни ранга «Ценитель»','🎭',0],
    ['xp',3500,'Ранг','Экспертное мнение','Достигни ранга «Эксперт»','⭐',0],
    ['xp',5500,'Ранг','Мастер своего дела','Достигни ранга «Мастер»','🎖️',0],
    ['xp',8500,'Ранг','Искусство читать','Достигни ранга «Виртуоз»','💎',0]
  ].forEach(function (goal) {
    ACHIEVEMENTS.push({ id:'journey_' + goal[0] + '_' + goal[1], metric:goal[0], target:goal[1], category:goal[2],
      name:goal[3], desc:goal[4], icon:goal[5], xp:goal[6], check:function () { return achievementMetrics()[goal[0]] >= goal[1]; } });
  });

  Features.goalOptions.forEach(function(o){
    ACHIEVEMENTS.push({id:'goal_reward_'+o.id,name:o.name,desc:'Выполни выбранную цель: '+o.text,category:'Цели',icon:'🎯',xp:o.reward,check:function(){
      return journeyData().goals.some(function(g){return g.id===o.id&&new Set(g.earned).size>=o.target;});
    }});
  });

  Features.halloweenQuests.forEach(function(q){
    ACHIEVEMENTS.push({id:q.id,name:q.name,desc:q.text,category:'Хэллоуин 2026',icon:q.icon,xp:q.xp,check:function(){return Features.halloweenWindow(Date.now()).active&&Features.halloweenProgress(state.manhwas,state.activityLog,state.unlockedAchievements,Date.now())[q.metric]>=q.target;}});
  });

  Features.winterQuests.forEach(function(q){
    ACHIEVEMENTS.push({id:q.id,name:q.name,desc:q.text,category:'Новый год 2026',icon:q.icon,xp:q.xp,check:function(){return Features.winterWindow(Date.now()).active&&Features.winterProgress(state.manhwas,state.activityLog,state.unlockedAchievements,Date.now())[q.metric]>=q.target;}});
  });

  var achievementStyleRewards = {
    journey_review_50:'badge-editorial-column',
    journey_rerated_30:'frame-two-views',
    completed_150:'theme-last-station',
    streak_100:'frame-everlight',
    journey_ceremonies_12:'theme-ceremony-hall',
    rated_250:'badge-master-index',
    collect_1000:'theme-endless-archive'
  };
  ACHIEVEMENTS.forEach(function(a){if(achievementStyleRewards[a.id])a.reward=achievementStyleRewards[a.id];});

  // Secret seasonal collectible. It is intentionally omitted from the list until found.
  ACHIEVEMENTS.push({id:'golden_winter_tracker',name:'Следопыт Золотой Зимы',desc:'Обнаружь спрятанную золотую снежинку',category:'Секретные находки',icon:'❄️',xp:0,secret:true,check:function(){return !!state.unlockedAchievements.golden_winter_tracker;}});

  // Persists newly-met achievements permanently — once unlocked, never
  // re-checked or revoked even if the underlying stat later drops (e.g. a
  // title gets deleted). Called after every logged action.
  function checkAchievements() {
    var unlocked = [];
    var metrics = achievementMetrics();
    ACHIEVEMENTS.forEach(function (a) {
      if (state.unlockedAchievements[a.id]) return;
      if (a.metric ? metrics[a.metric] >= a.target : a.check()) {
        state.unlockedAchievements[a.id] = Date.now();
        unlocked.push(a);
      }
    });
    if (unlocked.length) {
      var xpGain = 0;
      unlocked.forEach(function (a) {
        xpGain += a.xp || 0;
        var q=Features.winterQuests.find(function(x){return x.id===a.id;});
        if(q){state.winter.coins=(state.winter.coins||0)+q.xp;state.winter.stats=state.winter.stats||{xp:0,coins:0};state.winter.stats.xp=(state.winter.stats.xp||0)+q.xp;state.winter.stats.coins=(state.winter.stats.coins||0)+q.xp;var flakes=({w26_sparkle:10,w26_stories:15,w26_lights:15,w26_crown:20})[q.id]||0;state.winter.flakes=(state.winter.flakes||0)+flakes;state.winter.collected=(state.winter.collected||0)+flakes;recordWinterHistory('reward',q.name,{flakes:flakes,coins:q.xp},Features.shopItem(q.reward).name,'quest:'+q.id);}
        if(String(a.id).indexOf('goal_reward_')===0){state.winter.flakes=(state.winter.flakes||0)+5;state.winter.collected=(state.winter.collected||0)+5;recordWinterHistory('bonus','Награда за выполненную цель',{flakes:5},'', 'goal:'+a.id);}
      });
      saveAchievements();
      if (xpGain) {
        var mult=winterXpMultiplier();
        var actualAchievementXp=Math.round(xpGain*mult);state.totalXp += actualAchievementXp;
        var winterQuestIds=unlocked.filter(function(a){return Features.winterQuests.some(function(q){return q.id===a.id;});}).map(function(a){return a.id;}).sort();
        if(winterQuestIds.length)recordWinterHistory('xp','Опыт за зимние задания',{xp:actualAchievementXp},'','quest-xp:'+winterQuestIds.join(','));
        saveXp();
      }
      saveWinter();
    }
    return unlocked;
  }

  var STATUSES = [
    { id: "reading", label: "Читаю", color: "#7FB4CC" },
    { id: "done", label: "Завершено", color: "#7FBF9B" },
    { id: "dropped", label: "Дропнул", color: "#D9838F" },
    { id: "plan", label: "В планах", color: "#C9BFA8" }
  ];

  var TYPES = [
    { id: "manhwa", label: "Манхва", color: "#D9838F" },
    { id: "manga", label: "Манга", color: "#8CA0D0" },
    { id: "manhua", label: "Маньхуа", color: "#C9A055" }
  ];

  var GENRE_SUGGESTIONS = [
    "Экшн", "Романтика", "Фэнтези", "Драма", "Комедия", "Ужасы",
    "Триллер", "Приключения", "Повседневность", "Школа", "Сверхъестественное",
    "Психология", "Спорт", "Меха", "Гарем", "Трагедия"
  ];

  // AniList's genre list comes back in English — translate the common ones so
  // they read consistently next to the app's Russian genre tags. Anything no
  // in this dict is used as-is rather than dropped.
  var ANILIST_GENRE_RU = {
    "Action": "Экшн",
    "Adventure": "Приключения",
    "Comedy": "Комедия",
    "Drama": "Драма",
    "Ecchi": "Этти",
    "Fantasy": "Фэнтези",
    "Hentai": "Хентай",
    "Horror": "Ужасы",
    "Mahou Shoujo": "Махо-сёдзё",
    "Mecha": "Меха",
    "Music": "Музыка",
    "Mystery": "Мистика",
    "Psychological": "Психология",
    "Romance": "Романтика",
    "Sci-Fi": "Фантастика",
    "Slice of Life": "Повседневность",
    "Sports": "Спорт",
    "Supernatural": "Сверхъестественное",
    "Thriller": "Триллер"
  };
  function translateAniListGenre(g) {
    return ANILIST_GENRE_RU[g] || g;
  }

  // AniList's countryOfOrigin maps neatly onto the app's manhwa/manga/manhua
  // type split. Anything else (rare) is left for the user to pick manually.
  function typeFromCountryOfOrigin(country) {
    if (country === "KR") return "manhwa";
    if (country === "JP") return "manga";
    if (country === "CN" || country === "TW" || country === "HK") return "manhua";
    return null;
  }


  var EMOTION_LABELS = [
    "Пожалел о каждой потраченной минуте",
    "Плохо, раздражало",
    "Средне, не жалею, но и не запомнил",
    "Хорошо, получил удовольствие",
    "Шедевр, буду перечитывать / помню спустя годы"
  ];

  var POSITIVE_TAGS = [
    "Сильный мейн-герой", "Неожиданные повороты", "Прекрасная химия между героями",
    "Уникальный сеттинг", "Отличная комедия", "Красивые боевые сцены",
    "Глубокий лор", "Короткие, но ёмкие главы"
  ];

  var NEGATIVE_TAGS = [
    "Затянуто", "Падение качества арта", "Нелогичные поступки героев",
    "Переизбыток клише", "Слабый финал", "Проблемы с переводом", "Слишком много филлера"
  ];

  var AWARD_LABELS = {
    overall: "Тайтл месяца",
    worst: "Худший тайтл месяца",
    cover: "Обложка месяца",
    "Рисовка": "Лучшая рисовка",
    "Сюжет": "Лучший сюжет",
    "Персонажи": "Лучшие персонажи",
    "Темп/Ритм": "Лучший темп",
    "Атмосфера": "Лучшая атмосфера"
  };

  var MONTH_NAMES_GENITIVE = [
    "января", "февраля", "марта", "апреля", "мая", "июня",
    "июля", "августа", "сентября", "октября", "ноября", "декабря"
  ];

  // The list of releases lives in changelog.js (newest first).
  var CURRENT_CHANGELOG_VERSION = "154";
  var CHANGELOG = window.AM_CHANGELOG || [];
  var changelogLoadPromise = null;

  function ensureChangelogLoaded() {
    if (Array.isArray(window.AM_CHANGELOG)) {
      CHANGELOG = window.AM_CHANGELOG;
      return Promise.resolve();
    }
    if (changelogLoadPromise) return changelogLoadPromise;
    changelogLoadPromise = new Promise(function (resolve) {
      var script = document.createElement("script");
      script.src = "changelog.js";
      script.onload = function () {
        CHANGELOG = Array.isArray(window.AM_CHANGELOG) ? window.AM_CHANGELOG : [];
        resolve();
      };
      script.onerror = function () {
        CHANGELOG = [];
        window.AM_CHANGELOG = [];
        resolve();
      };
      document.head.appendChild(script);
    });
    return changelogLoadPromise;
  }

  var ICON_BELL =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/>' +
    '<path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

  var ICON_SEARCH =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/>' +
    '<line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';

  var ICON_BOOK =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/>' +
    '<path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>';

  var ICON_USER =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>' +
    '<circle cx="12" cy="7" r="4"/></svg>';

  var lastViewKey = null;
  var tabScrollPositions={};

  var state = {
    manhwas: [],
    tab: "library",
    selectedId: null,
    sortMode: "recent",
    filterStatus: "all",
    filterGenre: "all",
    showGenreFilter: false,
    showChangelog: false,
    notifTab: "notifications",
    showSearch: false,
    changelogSeenVersion: null,
    awardWinners: {},
    awardCandidates: {},
    awardEditUsed: {},
    activityLog: [],
    shop: {}, shopOpen: false, shopCart: [], shopCartOpen: false, shopQuery: "", shopCategory: "all", shopRarity: "all", accountSettings: false, shopPreview: null, shopSet: null, shopNotice: "",
    totalXp: 0,
    unlockedAchievements: {},
    winter: {opened:[],flakes:0,coins:0,freezes:0,owned:[],boosts:[],purchases:{},streak:0,lastDay:"",maxStreak:0,collected:0,spent:0,doubleNext:false,milestones:[],history:[],pouchClaimedAt:0},
    achievementSearch: '',
    achievementFilter: 'all',
    achievementCategory: 'Все категории',
    confirmEditWinnersMonth: null,
    awardsView: "month",
    awardsCategory: null,
    awardOptionalWorstMonth: null,
    revealManhwaId: null,
    awardsYear: null,
    searchQuery: "",
    addingManhwa: false,
    pendingType: "manhwa",
    pendingTitleDraft: "",
    pendingCoverDraft: "",
    pendingGenreDraft: "",
    pendingGenresDraft: [],
    pendingAltTitlesDraft: null,
    aniListError: null,
    aniListResults: null,
    aniListPickedIndex: null,
    addingCriterion: false,
    acct: { mode: "signin", email: "", error: "", info: "", confirmDelete: false, open: false },
    profile: { n: "", b: "", a: null },
    profileEdit: false,
    profileDraft: null,
    confirmDeleteId: null,
    confirmWinnerPick: null,
    awardsCandidatesConfirmed: false,
    awardCandidateQuery: "",
    awardCandidateFilter: "all",
    candidatePanelOpen: false,
    statusPickerOpen: false,
    showAllRanks: false,
    unlockedIds: {},
    // Local-only drafts keep the published rating intact until explicitly saved.
    ratingDrafts: {},
    recentOpened: {},
    awardsMonth: null,
    awardPreview: null,
    compareFrom: {},
    journeyUI: {mood:"",genre:"",type:"",duelGenre:"",pick:0,section:"achievements",results:[],previousPair:[]},
    shareCard: null,
    // Which past rating is shown on a title's page (index into m.ratingHistory).
    // No entry = the current rating. Pure UI state, never saved or synced.
    ratingView: {},
    error: null
  };

  /* ---------- helpers: scoring, awards, titles, AniList ---------- */
  function uid() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }

  var htmlEntities = {"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;", "\u00a0":"&nbsp;"};
  function escapeHtml(s) {
    return s == null ? "" : String(s).replace(/[&<>"'\u00a0]/g, function(ch){return htmlEntities[ch];});
  }

  // Scoring formula: plain average of the 5 default criteria (equal weight,
  // Атмосфера included like any other — no more multiplier), scaled ×10 onto
  // a 1–100 scale. With all 5 present, moving one criterion by 1 point moves
  // the final score by exactly 2 (1/5 of the average × 10).
  // Custom (non-default) criteria still don't factor into this — informational only.

  function buildScoreText(m, snap) {
    var criteria = snap ? snap.criteria : m.criteria;
    var avg = snap ? snap.avg : average(m.criteria);
    var lines = [];
    var snapLabel = snap ? ratingChipLabel(snap.ts, false) : null;
    lines.push(displayTitle(m) + (snapLabel ? " (" + snapLabel + ")" : ""));
    lines.push("Итоговая оценка: " + (avg === null || avg === undefined ? "—" : Math.round(avg)) + "/100");
    lines.push("");
    criteria.forEach(function (c) {
      lines.push(c.name + ": " + (c.score === null ? "—" : c.score.toFixed(1)));
    });
    if (m.tags && m.tags.length) {
      lines.push("");
      lines.push("Теги: " + m.tags.join(", "));
    }
    return lines.join("\n");
  }

  function average(criteria) {
    if (!criteria.length || criteria.some(function (c) { return !Number.isFinite(c.score); })) return null;

    // Special case: if literally every criterion is at rock bottom (1), the
    // final score is 1 — not the 10 the usual ×10 scale would give. A title
    // this bad shouldn't get rounded up just because of the scale factor.
    if (criteria.every(function (c) { return c.score === 1; })) return 1;

    var find = function (name) {
      var c = criteria.find(function (cc) { return cc.name === name; });
      return c ? c.score : null;
    };
    var defaults = [find("Рисовка"), find("Сюжет"), find("Персонажи"), find("Темп/Ритм"), find("Атмосфера")]
      .filter(function (v) { return v !== null; });

    if (defaults.length) {
      var sum = 0;
      for (var i = 0; i < defaults.length; i++) sum += defaults[i];
      return (sum / defaults.length) * 10;
    }

    // No default criteria at all (every one of the 5 was removed, only custom
    // ones left) — plain average of whatever's there, same 1–100 scale.
    var total = 0;
    for (var j = 0; j < criteria.length; j++) total += criteria[j].score;
    return (total / criteria.length) * 10;
  }

  function winterScoreTone(value) {
    if (value === null) return "unrated";
    var rounded = Math.round(value);
    return rounded >= 90 ? "gold" : rounded >= 75 ? "mint" : rounded >= 50 ? "amber" : "coral";
  }

  function scoreColor(v) {
    if (v === null || v === undefined) return "#7C7A7C";
    if (v < 50) return "#D9838F";
    if (v < 75) return "#C9A055";
    return "#7FBF9B";
  }

  // Same idea as scoreColor but for a single criterion's raw 1–10 value
  // (used for sliders/bars and criterion-specific award nominees).
  function criterionColor(v) {
    if (v === null || v === undefined) return "#7C7A7C";
    if (v < 5) return "#D9838F";
    if (v < 7.5) return "#C9A055";
    return "#7FBF9B";
  }

  // "legacy" — manhwa added before the emotion-pick system existed, skip straight to normal rating
  // "phase1" — needs the quick emotional pick firs
  // "phase2" — emotion picked (or legacy), full criteria available
  function ratingPhase(m) {
    if (m.emotionRating === undefined) return "legacy";
    if (m.emotionRating === null) return "phase1";
    return "phase2";
  }

  // Legacy manhwa (added before createdAt existed) get their date backfilled from
  // the timestamp encoded in the tail of uid(): random36(8 chars) + Date.now().toString(36)
  function getCreatedAt(m) {
    if (typeof m.createdAt === "number") return m.createdAt;
    if (m.id && m.id.length > 8) {
      var ts = parseInt(m.id.slice(8), 36);
      if (!isNaN(ts) && ts > 1577836800000 && ts < Date.now() + 86400000) return ts;
    }
    return null;
  }

  function monthKeyOf(ts) {
    var d = new Date(ts);
    return d.getFullYear() + "-" + (d.getMonth() + 1 < 10 ? "0" : "") + (d.getMonth() + 1);
  }

  function monthLabel(monthKey) {
    var parts = monthKey.split("-");
    var idx = parseInt(parts[1], 10) - 1;
    return MONTH_NAMES_GENITIVE[idx] + " " + parts[0];
  }

  var MONTH_NAMES_NOMINATIVE = [
    "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
    "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"
  ];

  // Label for a rating-switcher button: "Июль 2026". When two ratings of the
  // same title fall in the same month, the day is added so they stay distinguishable.
  function ratingChipLabel(ts, withDay) {
    if (typeof ts !== "number") return null;
    var d = new Date(ts);
    if (withDay) return d.getDate() + " " + MONTH_NAMES_GENITIVE[d.getMonth()] + " " + d.getFullYear();
    return MONTH_NAMES_NOMINATIVE[d.getMonth()] + " " + d.getFullYear();
  }

  // Index into m.ratingHistory of the past rating currently shown, or null for
  // the current one. Always null while the rating is being edited.
  function viewedHistoryIndex(m) {
    if (m.rated === false || state.unlockedIds[m.id] || state.ratingDrafts[m.id]) return null;
    var hist = m.ratingHistory || [];
    var v = state.ratingView[m.id];
    return (typeof v === "number" && v >= 0 && v < hist.length) ? v : null;
  }

  var AWARD_CATEGORY_KEYS = ["overall", "worst"].concat(DEFAULT_CRITERIA).concat(["cover"]);

  // "overall" and "worst" are both scored on the 0-100 average scale;
  // per-criterion categories use the raw 1-10 criterion score.
  function isOverallScaleCategory(ck) {
    return ck === "overall" || ck === "worst";
  }

  // A title is eligible for the award of the month its CURRENT score was
  // given in — normally when it was first rated, but a re-rate moves it to
  // the new month. Falls back to the add-date for legacy data that predates
  // this timestamp.
  function ratingTs(m) {
    return (typeof m.lastRatedAt === "number") ? m.lastRatedAt : getCreatedAt(m);
  }

  function eligibleForMonth(monthKey) {
    return state.manhwas.map(function (m) {
      return Features.ratingInMonth(m, monthKey, average);
    }).filter(Boolean);
  }

  // Full eligible pool for one category, sorted best-first (used both as the
  // pick-list for choosing candidates and to display their scores).
  function eligiblePoolForCategory(monthKey, categoryKey, eligible) {
    eligible = eligible || eligibleForMonth(monthKey);
    var scored = [];
    eligible.forEach(function (m) {
      if (categoryKey === "cover") {
        if (!m.coverUrl) return;
        var artCriterion = m.criteria.find(function (cc) { return cc.name === "Рисовка"; });
        scored.push({ manhwa: m, score: artCriterion ? artCriterion.score : 0 });
        return;
      }
      if (categoryKey === "overall" || categoryKey === "worst") {
        var avg = average(m.criteria);
        if (avg !== null) scored.push({ manhwa: m, score: avg });
      } else {
        var c = m.criteria.find(function (cc) { return cc.name === categoryKey; });
        if (c) scored.push({ manhwa: m, score: c.score });
      }
    });
    // "Худший тайтл месяца" ranks lowest score first — everything else best-first.
    scored.sort(function (a, b) { return categoryKey === "worst" ? a.score - b.score : b.score - a.score; });
    return scored;
  }

  function getCandidateIds(monthKey, categoryKey) {
    var byMonth = state.awardCandidates[monthKey];
    return (byMonth && byMonth[categoryKey]) || [];
  }

  function toggleCandidate(monthKey, categoryKey, manhwaId) {
    if (!state.awardCandidates[monthKey]) state.awardCandidates[monthKey] = {};
    if (!state.awardCandidates[monthKey][categoryKey]) state.awardCandidates[monthKey][categoryKey] = [];
    var list = state.awardCandidates[monthKey][categoryKey];
    var idx = list.indexOf(manhwaId);
    if (idx === -1) list.push(manhwaId); else list.splice(idx, 1);
    saveAwards();
  }

  // Chosen candidates for a category, resolved to manhwa+score, best-first.
  function candidateEntries(monthKey, categoryKey, pool) {
    var ids = new Set(getCandidateIds(monthKey, categoryKey));
    if (!ids.size) return [];
    return (pool || eligiblePoolForCategory(monthKey, categoryKey)).filter(function (e) {
      return ids.has(e.manhwa.id);
    });
  }

  // Categories worth showing for a month — at least one eligible title exists for them.
  function availableCategoriesForMonth(monthKey, eligible) {
    return AWARD_CATEGORY_KEYS.filter(function (ck) {
      if (ck === "worst" && !getWinner(monthKey, ck) && state.awardOptionalWorstMonth !== monthKey) return false;
      if (getWinner(monthKey, ck)) return true;
      eligible = eligible || eligibleForMonth(monthKey);
      return eligible.some(function(m){
        if(ck==='cover')return !!m.coverUrl;
        if(ck==='overall'||ck==='worst')return average(m.criteria)!==null;
        return m.criteria.some(function(c){return c.name===ck;});
      });
    });
  }

  function lastCompletedMonthKey() {
    var now = new Date();
    var d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return monthKeyOf(d.getTime());
  }

  function getWinner(monthKey, categoryKey) {
    var picks = state.awardWinners[monthKey];
    if (!picks || !picks[categoryKey]) return null;
    var value = picks[categoryKey];
    return isPlainObject(value) ? value : findManhwa(String(value));
  }

  // Preserve the winning rating even if its library entry changes or is deleted.
  function setWinner(monthKey, categoryKey, manhwaId) {
    if (monthKey !== lastCompletedMonthKey() || AWARD_CATEGORY_KEYS.indexOf(categoryKey) < 0) return false;
    var candidate = candidateEntries(monthKey, categoryKey).find(function (c) { return c.manhwa.id === manhwaId; });
    if (!candidate || getWinner(monthKey, categoryKey)) return false;
    if (!state.awardWinners[monthKey]) state.awardWinners[monthKey] = {};
    state.awardWinners[monthKey][categoryKey] = Features.awardSnapshot(candidate.manhwa, monthKey, categoryKey, average, false);
    saveAwards();
    return true;
  }

  function canEditWinners(monthKey) {
    return monthKey === lastCompletedMonthKey() && !state.awardEditUsed[monthKey];
  }

  // One-time-per-month "undo": clears the picked winners (keeps the candidate
  // shortlists intact) and burns the month's single edit token.
  function editWinners(monthKey) {
    if (!canEditWinners(monthKey)) return;
    state.awardEditUsed[monthKey] = true;
    state.awardWinners[monthKey] = {};
    saveAwards();
  }

  function awardsForManhwa(m) {
    var result = [];
    Object.keys(state.awardWinners).forEach(function (monthKey) {
      var picks = state.awardWinners[monthKey];
      Object.keys(picks).forEach(function (categoryKey) {
        if (winnerId(picks[categoryKey]) === m.id) result.push({ monthKey: monthKey, categoryKey: categoryKey });
      });
    });
    return result;
  }

  // "Худший тайтл месяца" is an anti-award — it shouldn't count as a real win
  // for the golden-cover treatment, the year-champion tally, or the trophy icon.
  function positiveAwardsForManhwa(m) {
    return awardsForManhwa(m).filter(function (a) { return a.categoryKey !== "worst"; });
  }

  function awardIcon(categoryKey) {
    return categoryKey === "worst" ? "🗑️" : "🏆";
  }

  function yearsWithData() {
    var years = {};
    Object.keys(state.awardWinners).forEach(function (key) { years[key.slice(0, 4)] = true; });
    state.manhwas.forEach(function (m) {
      var ts = getCreatedAt(m);
      if (ts !== null) years[new Date(ts).getFullYear()] = true;
      if (m.rated) Features.ratings(m, average).forEach(function (r) { if (Number.isFinite(r.ts)) years[new Date(r.ts).getFullYear()] = true; });
    });
    var list = Object.keys(years).map(Number);
    list.sort(function (a, b) { return b - a; });
    return list;
  }

  function titlesForYear(year) {
    return state.manhwas.filter(function (m) {
      var ts = getCreatedAt(m);
      return ts !== null && new Date(ts).getFullYear() === year;
    });
  }

  function championsForYear(year) {
    var counts = {}, snapshots = {};
    Object.keys(state.awardWinners).sort().forEach(function (monthKey) {
      if (parseInt(monthKey.split("-")[0], 10) !== year) return;
      var picks = state.awardWinners[monthKey];
      Object.keys(picks).forEach(function (ck) {
        if (ck === "worst") return; // anti-award doesn't count toward "title of the year"
        var mid = winnerId(picks[ck]);
        snapshots[mid] = getWinner(monthKey, ck);
        counts[mid] = (counts[mid] || 0) + 1;
      });
    });
    var list = Object.keys(counts).map(function (mid) {
      return { manhwa: snapshots[mid] || findManhwa(mid), count: counts[mid] };
    }).filter(function (x) { return x.manhwa; });
    list.sort(function (a, b) { return b.count - a.count; });
    return list;
  }

  function statusById(id) {
    for (var i = 0; i < STATUSES.length; i++) if (STATUSES[i].id === id) return STATUSES[i];
    return STATUSES[0];
  }

  function typeById(id) {
    for (var i = 0; i < TYPES.length; i++) if (TYPES[i].id === id) return TYPES[i];
    return TYPES[0];
  }

  var ANILIST_QUERY =
    "query ($search: String) { Page(page: 1, perPage: 8) { pageInfo { total } media(search: $search, type: MANGA, sort: SEARCH_MATCH) { " +
    "id title { romaji english native } coverImage { large color } genres countryOfOrigin format status averageScore chapters volumes description(asHtml:false) startDate{year} } } }";

  // Public AniList GraphQL endpoint — no API key needed, CORS-enabled for
  // browser use. Fetches a shortlist of matches so the user picks the righ
  // one instead of the app guessing from a single top result.
  // "type: MANGA" already covers manhwa/manhua too — AniList only splits
  // ANIME vs MANGA; manhwa/manhua are told apart by countryOfOrigin, not type.
  async function fetchAniList(query,signal){
    var res=await fetch("https://graphql.anilist.co",{
      method:"POST",signal:signal,
      headers:{"Content-Type":"application/json","Accept":"application/json"},
      body:JSON.stringify({query:ANILIST_QUERY,variables:{search:query}})
    });
    var data=await res.json().catch(function(){return null;});
    if(res.status===429)throw new Error('Слишком много запросов. Повтори поиск чуть позже.');
    if(!res.ok || (data && data.errors && data.errors.length)){
      throw new Error('AniList временно недоступен. Повтори поиск или добавь тайтл вручную.');
    }
    var media=data && data.data && data.data.Page && data.data.Page.media;
    if(!Array.isArray(media))throw new Error('Не удалось получить результаты AniList. Попробуй ещё раз.');
    return media.filter(function(item){return item && item.title && (!item.genres || Array.isArray(item.genres));});
  }

  // Glow colour of a title: the AniList average cover colour, lifted so dull averages still glow;
  // without one, a stable colour derived from the title.
  function glowColor(m) {
    var hex = m && /^#[0-9a-f]{6}$/i.test(m.coverColor || "") ? m.coverColor : "";
    if (!hex) {
      var h = 0, str = String(m && m.title || "");
      for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
      return "hsl(" + (h % 360) + ",62%,64%)";
    }
    var r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn, hue = 0, sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    if (d) { hue = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; hue = Math.round(hue * 60); if (hue < 0) hue += 360; }
    return "hsl(" + hue + "," + Math.round(Math.max(0.6, Math.min(0.85, sat + 0.1)) * 100) + "%," + Math.round(Math.max(0.52, Math.min(0.62, l + 0.08)) * 100) + "%)";
  }
  // The app's voice: one line for every result.
  function scorePhrase(n) {
    return n >= 95 ? "В самое сердце" : n >= 85 ? "Остаётся с тобой" : n >= 75 ? "Хорошо, и точка" : n >= 60 ? "Нормально, но без искры" : n >= 40 ? "Не то, что ждал" : "Мимо";
  }
  function newManhwa(title, type, coverUrl) {
    return {
      id: uid(),
      title: title,
      status: "reading",
      type: type || "manhwa",
      rated: false,
      createdAt: Date.now(),
      completedAt: null,
      notes: "",
      emotionRating: null,
      emotionRatedAt: null,
      tags: [],
      coverUrl: coverUrl || "",
      coverColor: "",
      genres: [],
      altTitles: { en: "", ja: "", ko: "", ru: "" },
      criteria: DEFAULT_CRITERIA.map(function (name) {
        return { id: uid(), name: name, score: null };
      }),
      lastRatedAt: null,
      ratingHistory: []
    };
  }

  function addMissingCriteria(criteria){
    DEFAULT_CRITERIA.forEach(function(name){
      if(!criteria.some(function(c){return c.name===name;}))criteria.push({id:uid(),name:name,score:null});
    });
  }

  function canRemoveCriterion(criteria,criterion){
    return !!criterion&&criteria.length>1&&!DEFAULT_CRITERIA.includes(criterion.name);
  }

  function findManhwa(id) {
    for (var i = 0; i < state.manhwas.length; i++) if (state.manhwas[i].id === id) return state.manhwas[i];
    return null;
  }

  var RATING_FIELDS = ["criteria", "notes", "tags", "genres", "altTitles", "coverUrl", "emotionRating", "emotionRatedAt", "ratingReason"];

  function ratingFingerprint(m) {
    return JSON.stringify(RATING_FIELDS.filter(function (key) { return key !== "ratingReason"; }).map(function (key) { return m[key]; }).concat([m.lastRatedAt, m.ratingHistory || []]));
  }

  function editableManhwa(id) {
    var m = findManhwa(id), draft = state.ratingDrafts[id];
    if (!m || usability.infoEditingId === id || !draft) return m;
    Object.keys(m).forEach(function (key) {
      if (RATING_FIELDS.indexOf(key) === -1) draft.value[key] = m[key];
    });
    return draft.value;
  }

  function beginRerating(id) {
    var m = findManhwa(id);
    if (!m || !m.rated) return;
    state.ratingDrafts[id] = {
      base: ratingFingerprint(m),
      value: JSON.parse(JSON.stringify(m)),
      snapshot: { ts: ratingTs(m), avg: average(m.criteria), criteria: JSON.parse(JSON.stringify(m.criteria)), notes: m.ratingReview || m.notes || "", reason: m.ratingReason || "" }
    };
    addMissingCriteria(state.ratingDrafts[id].value.criteria);
    state.ratingDrafts[id].value.ratingReason = "";
    saveRatingDrafts();
  }

  function saveRatingDrafts() {
    return persistKey(RATING_DRAFTS_KEY, state.ratingDrafts).catch(function () {});
  }

  function loadRatingDrafts() {
    return readKey(RATING_DRAFTS_KEY).then(function (drafts) {
      if (!isPlainObject(drafts)) return;
      Object.keys(drafts).forEach(function (id) {
        var d = drafts[id], m = findManhwa(id);
        if (!m || !isPlainObject(d) || d.base !== ratingFingerprint(m) || !isPlainObject(d.snapshot)) return;
        var value = sanitizeImportedManhwa(d.value, {}, true);
        if (value) {
          addMissingCriteria(value.criteria);
          state.ratingDrafts[id] = { base: d.base, value: value, snapshot: d.snapshot };
        }
      });
    });
  }

  function cancelRerating(id) {
    delete state.ratingDrafts[id];
    delete state.unlockedIds[id];
    saveRatingDrafts();
  }

  function commitRerating(id) {
    var m = findManhwa(id), d = state.ratingDrafts[id];
    if (!m || !d) return null;
    if (d.base !== ratingFingerprint(m)) {
      state.error = "Данные тайтла изменились на другом устройстве. Отмени черновик и начни переоценку заново.";
      return false;
    }
    RATING_FIELDS.forEach(function (key) { m[key] = JSON.parse(JSON.stringify(d.value[key] === undefined ? null : d.value[key])); });
    if (!Array.isArray(m.ratingHistory)) m.ratingHistory = [];
    m.ratingHistory.push(d.snapshot);
    m.lastRatedAt = Date.now();
    delete state.ratingDrafts[id];
    return d.snapshot;
  }

  function ratedScore(m) {
    return m.rated === true ? average(m.criteria) : null;
  }

  function winnerId(value) { return String(isPlainObject(value) ? value.id : value); }

  function normalizeWinners(raw) {
    var out = {};
    if (!isPlainObject(raw)) return out;
    Object.keys(raw).filter(function (key) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(key); }).forEach(function (key) {
      if (!isPlainObject(raw[key])) return;
      out[key] = {};
      AWARD_CATEGORY_KEYS.forEach(function (cat) {
        var v = raw[key][cat];
        if (v === undefined || v === null) return;
        if (isPlainObject(v)) {
          var m = sanitizeImportedManhwa(v, {});
          if (!m) return;
          var snap = Features.awardSnapshot(m, key, cat, average, v.legacy);
          snap.avg = v.avg === null ? null : Math.max(1, Math.min(100, finiteOr(v.avg, average(m.criteria))));
          snap.awardedAt = finiteOr(v.awardedAt, null);
          out[key][cat] = snap;
        } else if (typeof v === "string" || typeof v === "number") {
          var live = findManhwa(String(v));
          var historical = live && Features.ratingInMonth(live, key, average);
          out[key][cat] = Features.awardSnapshot(historical || live || {
            id: String(v), title: "Удалённый тайтл", criteria: []
          }, key, cat, average, true);
        }
      });
    });
    return out;
  }

  function saveRecentOpened() { return persistKey(RECENT_OPENED_KEY, state.recentOpened).catch(function () {}); }
  function loadRecentOpened() {
    return readKey(RECENT_OPENED_KEY).then(function (raw) {
      if (!isPlainObject(raw)) return;
      state.manhwas.forEach(function (m) {
        if (typeof raw[m.id] === "number" && isFinite(raw[m.id]) && raw[m.id] > 0) state.recentOpened[m.id] = raw[m.id];
      });
    });
  }
  function openTitle(id,section) {
    chapterSaveNotice='';
    var m = findManhwa(id);
    if (!m) return;

    if(!state.selectedId) usability.returnScroll=window.scrollY||0;
    usability.detailSection=['journal','info'].includes(section)?section:'rating';
    usability.infoEditingId=null;
    libraryUI.menuOpen=false;
    state.recentOpened[id] = Date.now();
    saveRecentOpened();
    state.selectedId = id;
    state.candidatePanelOpen = false;
    state.statusPickerOpen = false;
    render();
  }

  function deltaText(value) { return value > 0 ? "+" + value : String(value); }
  function deltaClass(value) { return value > 0 ? "up" : value < 0 ? "down" : "same"; }
  function renderComparison(m) {
    var all = Features.ratings(m, average), to = viewedHistoryIndex(m);
    if (to === null) to = all.length - 1;
    if (to < 1) return "";
    var from = state.compareFrom[m.id];
    if (!(from >= 0 && from < to)) from = to - 1;
    var diff = Features.comparison(all[from], all[to]);
    return '<section class="mt-paper mt-comparison"><div class="mt-section-eyebrow">КАК ИЗМЕНИЛОСЬ МНЕНИЕ</div>' +
      '<div class="mt-comparison-score"><span>' + Math.round(all[from].avg) + '</span><span class="mt-comparison-arrow">→</span><strong>' +
      Math.round(all[to].avg) + '</strong><span class="mt-delta ' + deltaClass(diff.delta) + '">' + deltaText(diff.delta) + '</span></div>' +
      '<label class="mt-field-label" for="compare-from">Сравнить выбранную оценку с</label><select class="mt-input" id="compare-from">' +
      all.slice(0, to).map(function (r, i) { return '<option value="' + i + '"' + (i === from ? ' selected' : '') + '>' +
        escapeHtml(ratingChipLabel(r.ts, true) || "Ранее") + ' · ' + Math.round(r.avg) + '/100</option>'; }).join("") + '</select>' +
      '<div class="mt-comparison-rows">' + diff.rows.map(function (r) {
        return '<div class="mt-comparison-row"><span>' + escapeHtml(r.name) + '</span><span>' +
          (r.before === null ? '—' : r.before) + ' → ' + (r.after === null ? '—' : r.after) + '</span><b class="mt-delta ' + deltaClass(r.delta || 0) + '">' +
          (r.delta === null ? (r.before === null ? 'Новый' : 'Убран') : deltaText(r.delta)) + '</b></div>';
      }).join("") + '</div>' + (all[to].reason ? '<p class="mt-comparison-reason">' + escapeHtml(all[to].reason) + '</p>' : '') + '</section>';
  }

  function awardMonthLabel(key) {
    return MONTH_NAMES_NOMINATIVE[Number(key.slice(5))-1] + ' ' + key.slice(0,4);
  }
  function awardMonths() {
    var last = lastCompletedMonthKey(), keys = {};
    keys[last] = true;
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(state.awardsMonth || '') && state.awardsMonth <= last) keys[state.awardsMonth] = true;
    Object.keys(state.awardWinners).concat(Object.keys(state.awardCandidates)).forEach(function (k) { if (k <= last) keys[k] = true; });
    function addMonth(ts){
      if(typeof ts!=='number')return;
      var k=monthKeyOf(ts);
      if(k<=last)keys[k]=true;
    }
    state.manhwas.forEach(function (m) {
      if (!m.rated) return;
      (m.ratingHistory||[]).forEach(function(r){addMonth(r.ts);});
      addMonth(m.lastRatedAt||m.createdAt);
    });
    return Object.keys(keys).sort().reverse();
  }
  function awardPreviewAttrs(w) {
    return 'data-preview-month="' + escapeHtml(w.month || state.awardsMonth || lastCompletedMonthKey()) + '" data-preview-category="' + escapeHtml(w.category || "overall") + '"';
  }
  function renderAwardPreview() {
    var w = state.awardPreview;
    if (!w) return "";
    return '<div class="mt-feature-backdrop"><section class="mt-feature-dialog" role="dialog" aria-modal="true" aria-label="Победитель премии">' +
      '<button class="mt-ghost-btn mt-dialog-close" id="close-award-preview">Закрыть ✕</button>' +
      '<div class="mt-section-eyebrow">' + escapeHtml(awardMonthLabel(w.month)) + ' · ' + escapeHtml(AWARD_LABELS[w.category] || w.category) + '</div>' +
      '<h2>' + escapeHtml(displayTitle(w)) + '</h2>' +
      (w.coverUrl ? '<img class="mt-archive-cover" src="' + escapeHtml(w.coverUrl) + '" alt="Обложка победителя" />' : '') +
      '<div class="mt-archive-score">' + (w.avg === null ? '—' : Math.round(w.avg) + '/100') + '</div>' +
      radarSvg(w.criteria, winterAppearance()?{inTitle:true,size:220,fillColor:'#a5d7ee',dotColor:'#edd39b'}:{}) + '<p class="mt-feature-hint">' + (w.legacy ?
        'Старая награда: снимок восстановлен из доступных данных. Оригинальное оформление могло отличаться.' :
        'Сохранено при вручении награды. Последующие изменения тайтла не меняют этот снимок.') + '</p>' +
      (findManhwa(w.id) ? '<button class="mt-primary-btn" id="open-archive-title">Открыть тайтл в библиотеке</button>' : '') + '</section></div>';
  }

  var shareSequence = 0;
  function closeShareCard() {
    shareSequence++;
    if (state.shareCard && state.shareCard.url) URL.revokeObjectURL(state.shareCard.url);
    state.shareCard = null;
  }
  function openShareCard(m) {
    closeShareCard();
    var token = shareSequence;
    var index = viewedHistoryIndex(m), all = Features.ratings(m, average), r = all[index === null ? all.length - 1 : index];
    state.shareCard = { loading: true };
    render();
    return Features.createShareCard({ title: displayTitle(m), coverUrl: m.coverUrl, criteria: r.criteria,
      avg: r.avg, ts: r.ts, notes: r.notes || "", nick: displayNick() }).then(function (result) {
      if (token !== shareSequence) return;
      state.shareCard = { blob: result.blob, url: URL.createObjectURL(result.blob), missingCover: result.missingCover };
      render();
    }).catch(function () {
      if (token !== shareSequence) return;
      state.shareCard = { error: "Не удалось создать карточку. Попробуй ещё раз." };
      render();
    });
  }
  function renderShareCard() {
    var s = state.shareCard;
    if (!s) return "";
    return '<div class="mt-feature-backdrop"><section class="mt-feature-dialog" role="dialog" aria-modal="true" aria-label="Карточка для публикации">' +
      '<button class="mt-ghost-btn mt-dialog-close" id="close-share-card">Закрыть ✕</button><h2>Поделиться впечатлением</h2>' +
      (s.loading ? '<p role="status">Готовлю карточку…</p>' : s.error ? '<p role="alert">' + escapeHtml(s.error) + '</p>' :
        '<img class="mt-share-preview" src="' + s.url + '" alt="Карточка с оценкой и рецензией" />' +
        (s.missingCover ? '<p class="mt-feature-hint">Обложка недоступна для экспорта. Вместо неё — фирменная заставка AM.</p>' : '') +
        '<a class="mt-primary-btn mt-download-card" download="AM-Tracker-rating.png" href="' + s.url + '">Скачать PNG</a>' +
        (navigator.share && navigator.canShare && typeof File !== 'undefined' && navigator.canShare({ files: [new File([s.blob], 'AM-Tracker-rating.png', { type: 'image/png' })] }) ?
          '<button class="mt-ghost-btn" id="native-share-card">Поделиться…</button>' : '')) + '</section></div>';
  }

  // Preserve awarded snapshots and remove the deleted title from candidate lists.
  function purgeAwardReferences(id) {
    var changed = false;
    // Freeze legacy winners before deleting a title; the archive survives deletion.
    state.awardWinners = normalizeWinners(state.awardWinners);
    changed = true;
    delete state.recentOpened[id];
    saveRecentOpened();
    Object.keys(state.awardCandidates).forEach(function (monthKey) {
      var byCategory = state.awardCandidates[monthKey];
      Object.keys(byCategory).forEach(function (ck) {
        var idx = byCategory[ck].indexOf(id);
        if (idx !== -1) { byCategory[ck].splice(idx, 1); changed = true; }
      });
    });
    if (changed) saveAwards();
  }

  function findManhwaByTitle(title) {
    var norm = title.trim().toLowerCase();
    for (var i = 0; i < state.manhwas.length; i++) {
      if (state.manhwas[i].title.trim().toLowerCase() === norm) return state.manhwas[i];
    }
    return null;
  }

  /* ---------- backup import validation ---------- */

  function isPlainObject(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
  }

  function cleanStringList(v) {
    if (!Array.isArray(v)) return [];
    return v.filter(function (x) { return typeof x === "string" && x.trim() !== ""; });
  }

  function finiteOr(v, fallback) {
    var n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    return typeof n === "number" && isFinite(n) ? n : fallback;
  }

  // Returns a repaired copy of one imported title, or null when it is no
  // usable at all (not an object / no title). Unknown fields are kept as-is;
  // only the fields the UI relies on are forced into a safe shape, so a
  // hand-edited or damaged backup can't crash render().
  function sanitizeImportedManhwa(raw, usedIds, isDraft) {
    if (!isPlainObject(raw)) return null;
    if (typeof raw.title !== "string" || raw.title.trim() === "") return null;

    var m = {};
    // Never let imported object keys alter the prototype of the sanitized record.
    Object.keys(raw).forEach(function (k) {
      if (k === "__proto__" || k === "prototype" || k === "constructor") return;
      m[k] = raw[k];
    });

    var id = (typeof raw.id === "string" || typeof raw.id === "number") ? String(raw.id) : "";
    if (!id || usedIds[id]) id = uid();
    usedIds[id] = true;
    m.id = id;

    if (!STATUSES.some(function (x) { return x.id === m.status; })) m.status = "reading";
    if (!TYPES.some(function (x) { return x.id === m.type; })) m.type = "manhwa";
    // Legacy backups predate the rated flag; match the startup migration.
    m.rated = typeof m.rated === "boolean" ? m.rated : true;

    m.completedAt = finiteOr(m.completedAt, null);
    m.journal = Features.journal(m.journal);
    m.favorite=m.favorite===true;
    m.collectionIds=cleanStringList(m.collectionIds).slice(0,40);
    m.readingRun=Number.isInteger(m.readingRun)&&m.readingRun>0&&m.readingRun<=10000?m.readingRun:1;
    m.readingRuns=(Array.isArray(m.readingRuns)?m.readingRuns:[]).filter(function(r){return r&&Number.isInteger(r.run)&&r.run>0&&r.run<m.readingRun&&Number.isFinite(r.ended);}).slice(-100).map(function(r){return {run:r.run,ended:r.ended,chapter:Number.isFinite(r.chapter)?r.chapter:0,score:Number.isFinite(r.score)?r.score:null};});
    m.reading = Features.readingProgress(m);
    m.notes = typeof m.notes === "string" ? m.notes : "";
    m.ratingReview = typeof m.ratingReview === "string" ? m.ratingReview.slice(0,500) : "";
    m.ratingReason = typeof m.ratingReason === "string" ? m.ratingReason.slice(0, 500) : "";
    var emo = finiteOr(m.emotionRating, null);
    m.emotionRating = emo === null ? null : Math.min(5, Math.max(1, emo));
    m.emotionRatedAt = finiteOr(m.emotionRatedAt, null);
    m.tags = cleanStringList(m.tags);
    m.genres = cleanStringList(m.genres);
    m.coverUrl = typeof m.coverUrl === "string" ? m.coverUrl : "";
    m.coverColor = /^#[0-9a-f]{6}$/i.test(m.coverColor || "") ? m.coverColor.toLowerCase() : "";

    var alt = isPlainObject(m.altTitles) ? m.altTitles : {};
    m.altTitles = {};
    ["en", "ja", "ko", "ru"].forEach(function (k) {
      m.altTitles[k] = typeof alt[k] === "string" ? alt[k] : "";
    });

    var legacyUnrated = m.rated === false && !m.ratingCriteriaStarted;
    if (Array.isArray(m.criteria)) {
      var seen = {};
      m.criteria = m.criteria.filter(function (c) {
        return isPlainObject(c) && typeof c.name === "string" && c.name.trim() !== "";
      }).map(function (c) {
        var cid = (typeof c.id === "string" || typeof c.id === "number") ? String(c.id) : "";
        if (!cid || seen[cid]) cid = uid();
        seen[cid] = true;
        return { id: cid, name: c.name, score: ((m.rated === false || isDraft) && c.score == null || legacyUnrated && c.score === 5) ? null : Math.min(10, Math.max(1, finiteOr(c.score, 5))) };
      });
    } else {
      m.criteria = DEFAULT_CRITERIA.map(function (name) {
        return { id: uid(), name: name, score: m.rated === false || isDraft ? null : 5 };
      });
    }

    if(!m.rated)addMissingCriteria(m.criteria);
    m.lastRatedAt = finiteOr(m.lastRatedAt, null);
    if (Array.isArray(m.ratingHistory)) {
      m.ratingHistory = m.ratingHistory.filter(function (h) {
        return isPlainObject(h) && typeof h.ts === "number" && isFinite(h.ts);
      }).map(function (h) {
        var crit = Array.isArray(h.criteria) ? h.criteria.filter(function (c) {
          return isPlainObject(c) && typeof c.name === "string" && c.name.trim() !== "";
        }).map(function (c) {
          return { id: String(c.id || uid()), name: c.name, score: Math.min(10, Math.max(1, finiteOr(c.score, 5))) };
        }) : [];
        return { ts: h.ts, avg: finiteOr(h.avg, average(crit) || 0), criteria: crit,
          notes: typeof h.notes === "string" ? h.notes : "", reason: typeof h.reason === "string" ? h.reason.slice(0, 500) : "" };
      });
    } else {
      m.ratingHistory = [];
    }
    return m;
  }

  // Sanitises the whole list; `skipped` counts entries that had to be dropped.
  function sanitizeImportedManhwas(list) {
    var usedIds = {};
    var out = [];
    var skipped = 0;
    list.forEach(function (raw) {
      var m = sanitizeImportedManhwa(raw, usedIds);
      if (m) out.push(m); else skipped++;
    });
    return { list: out, skipped: skipped };
  }

  // { "2026-09": { category: value } } — keeps only well-formed months/categories.
  function sanitizeMonthMap(obj, valueOk) {
    var out = {};
    if (!isPlainObject(obj)) return out;
    Object.keys(obj).forEach(function (month) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return;
      var inner = obj[month];
      if (!isPlainObject(inner)) return;
      out[month] = {};
      Object.keys(inner).forEach(function (cat) {
        if (AWARD_CATEGORY_KEYS.indexOf(cat) === -1) return;
        if (valueOk(inner[cat])) out[month][cat] = inner[cat];
      });
    });
    return out;
  }

  function sanitizeImportedActivityLog(list) {
    var out = list.filter(function (e) {
      return isPlainObject(e) && typeof e.ts === "number" && isFinite(new Date(e.ts).getTime()) && typeof e.type === "string";
    });
    if (out.length > ACTIVITY_LOG_MAX) out = out.slice(out.length - ACTIVITY_LOG_MAX);
    return out;
  }

  function sanitizeImportedAchievements(obj) {
    var out = {};
    if (!isPlainObject(obj)) return out;
    ACHIEVEMENTS.forEach(function (a) {
      if (obj[a.id]) out[a.id] = finiteOr(obj[a.id], Date.now());
    });
    return out;
  }
  function sanitizeImportedWinter(obj) {
    var out={opened:[],flakes:0,coins:0,owned:[],boosts:[],purchases:{},streak:0,lastDay:"",maxStreak:0,collected:0,spent:0,doubleNext:false,milestones:[],bank:0,convertedAmount:0,history:[]};
    if(!isPlainObject(obj))return out;
    out.opened=Array.from(new Set((Array.isArray(obj.opened)?obj.opened:[]).map(Number).filter(function(n){return Number.isInteger(n)&&n>=1&&n<=31;})));
    out.flakes=Math.max(0,Math.floor(Number(obj.flakes)||0));out.coins=Math.max(0,Math.floor(Number(obj.coins)||0));out.freezes=Math.max(0,Math.min(3,Math.floor(Number(obj.freezes)||0)));
    if(Array.isArray(obj.freezeGrants)){
      out.freezeBase=Math.max(0,Math.min(3,Math.floor(Number(obj.freezeBase)||0)));
      out.freezeGrants=Array.from(new Set(obj.freezeGrants.filter(function(day){return Number.isInteger(day)&&day>=0&&day<=31;})));
      out.freezeUses=Array.from(new Set((Array.isArray(obj.freezeUses)?obj.freezeUses:[]).filter(function(day){return Number.isInteger(day)&&day>=1&&day<=31;})));
      out.freezes=Math.max(0,Math.min(3,out.freezeBase+out.freezeGrants.length-out.freezeUses.length));
    }
    out.owned=Array.from(new Set((Array.isArray(obj.owned)?obj.owned:[]).filter(function(id){return typeof id==='string'&&!!Features.shopItem(id);})));
    out.boosts=(Array.isArray(obj.boosts)?obj.boosts:[]).filter(function(b){return isPlainObject(b)&&[50,100,200].includes(Number(b.pct))&&Number.isFinite(Number(b.expires));}).map(function(b){return {pct:Number(b.pct),expires:Number(b.expires)};});
    if(isPlainObject(obj.purchases))Object.keys(obj.purchases).slice(0,100).forEach(function(k){out.purchases[k]=Math.max(0,Math.floor(Number(obj.purchases[k])||0));});
    ['streak','maxStreak','collected','spent'].forEach(function(k){out[k]=Math.max(0,Math.floor(Number(obj[k])||0));});
    out.milestones=Array.from(new Set((Array.isArray(obj.milestones)?obj.milestones:[]).map(Number).filter(function(n){return [25,50,75,100].includes(n);}))).sort(function(a,b){return a-b;});
    ['bank','convertedAmount'].forEach(function(k){out[k]=Math.max(0,Math.floor(Number(obj[k])||0));});
    var lastDayMatch=typeof obj.lastDay==='string'?/^2026-12-(0?[1-9]|[12][0-9]|3[01])$/.exec(obj.lastDay):null;
    out.lastDay=lastDayMatch?'2026-12-'+String(Number(lastDayMatch[1])).padStart(2,'0'):'';
    ['doubleNext','doubleUsed','finalGift','converted'].forEach(function(k){out[k]=!!obj[k];});
    if(out.doubleUsed)out.doubleNext=false;
    if(Number.isInteger(obj.pouchDay)&&obj.pouchDay>=1&&obj.pouchDay<=31)out.pouchDay=obj.pouchDay;
    if(Number.isFinite(Number(obj.pouchClaimedAt))&&Number(obj.pouchClaimedAt)>0)out.pouchClaimedAt=Math.floor(Number(obj.pouchClaimedAt));
    var randomDayMatch=typeof obj.randomDay==='string'?/^2026-12-(0?[1-9]|[12][0-9]|3[01])$/.exec(obj.randomDay):null;
    if(randomDayMatch)out.randomDay='2026-12-'+String(Number(randomDayMatch[1])).padStart(2,'0');
    out.randomToday=Math.max(0,Math.min(15,Math.floor(Number(obj.randomToday)||0)));
    if(Number.isFinite(Number(obj.lastSpawn))&&Number(obj.lastSpawn)>0)out.lastSpawn=Math.floor(Number(obj.lastSpawn));
    if(isPlainObject(obj.shopGoal)&&Number.isFinite(obj.shopGoal.at)&&obj.shopGoal.at>0){
      var goal=allWinterShopItems().find(function(it){return it.id===obj.shopGoal.id&&winterShopContents(it).length;});
      out.shopGoal={id:goal?goal.id:'',at:obj.shopGoal.at};
    }
    if(['xp','coins'].includes(obj.conversionChoice))out.conversionChoice=obj.conversionChoice;
    if(out.converted){out.flakes=0;out.freezes=0;}
    if(isPlainObject(obj.stats))out.stats={xp:Math.max(0,Math.floor(Number(obj.stats.xp)||0)),coins:Math.max(0,Math.floor(Number(obj.stats.coins)||0))};
    out.history=(Array.isArray(obj.history)?obj.history:[]).filter(function(e){return isPlainObject(e)&&typeof e.id==='string'&&typeof e.title==='string'&&Number.isFinite(Number(e.ts));}).slice(-500).map(function(e){var flakes=Math.max(-100000,Math.min(100000,Math.floor(Number(e.flakes)||0)));return {id:e.id.slice(0,120),ts:Math.max(0,Math.floor(Number(e.ts)||0)),type:['reward','purchase','bonus','xp','convert'].includes(e.type)?e.type:'reward',title:e.title.slice(0,140),flakes:flakes,earned:Math.max(0,Math.floor(Number.isFinite(Number(e.earned))?Number(e.earned):flakes)),spent:Math.max(0,Math.floor(Number.isFinite(Number(e.spent))?Number(e.spent):-flakes)),xp:Math.max(0,Math.floor(Number(e.xp)||0)),coins:Math.max(-100000,Math.min(100000,Math.floor(Number(e.coins)||0))),item:typeof e.item==='string'?e.item.slice(0,100):''};});
    return out;
  }

  /* ---------- persistence ---------- */
  // Reads the pre-IndexedDB localStorage format — used both as the one-time
  // migration source and as the permanent fallback if IndexedDB never works.
  function loadFromLocalStorageInto(target) {
    try {
      var raw = appLocalStorage().getItem(STORAGE_KEY);
      target.manhwas = raw ? JSON.parse(raw) : [];
    } catch (e) {
      target.manhwas = [];
    }
    try {
      target.changelogSeenVersion = appLocalStorage().getItem(CHANGELOG_SEEN_KEY);
      // Old releases stored this one key as plain text; new writes use JSON.
      if (target.changelogSeenVersion && target.changelogSeenVersion[0] === '"') {
        target.changelogSeenVersion = JSON.parse(target.changelogSeenVersion);
      }
    } catch (e) {
      target.changelogSeenVersion = null;
    }
    try {
      var rawAwards = appLocalStorage().getItem(AWARDS_STORAGE_KEY);
      target.awardWinners = rawAwards ? JSON.parse(rawAwards) : {};
    } catch (e) {
      target.awardWinners = {};
    }
    try {
      var rawCandidates = appLocalStorage().getItem(AWARD_CANDIDATES_STORAGE_KEY);
      target.awardCandidates = rawCandidates ? JSON.parse(rawCandidates) : {};
    } catch (e) {
      target.awardCandidates = {};
    }
    try {
      var rawEditUsed = appLocalStorage().getItem(AWARD_EDIT_USED_STORAGE_KEY);
      target.awardEditUsed = rawEditUsed ? JSON.parse(rawEditUsed) : {};
    } catch (e) {
      target.awardEditUsed = {};
    }
    try {
      var rawLog = appLocalStorage().getItem(ACTIVITY_LOG_STORAGE_KEY);
      target.activityLog = rawLog ? JSON.parse(rawLog) : [];
    } catch (e) {
      target.activityLog = [];
    }
    try {
      var rawXp = appLocalStorage().getItem(XP_STORAGE_KEY);
      target.totalXp = rawXp ? JSON.parse(rawXp) : 0;
    } catch (e) {
      target.totalXp = 0;
    }
    try {
      var rawAchv = appLocalStorage().getItem(ACHIEVEMENTS_STORAGE_KEY);
      target.unlockedAchievements = rawAchv ? JSON.parse(rawAchv) : {};
    } catch (e) { target.unlockedAchievements = {}; }
    try {
      var rawWinter = appLocalStorage().getItem(WINTER_STORAGE_KEY);
      target.winter = rawWinter ? Object.assign({}, target.winter, JSON.parse(rawWinter)) : target.winter;
    } catch (e) { /* keep defaults */ }
  }

  function applyPostLoadMigrations() {
    // Carry the "Динамика" → "Темп/Ритм" rename over into already-saved award
    // picks so old choices for that category keep working under the new key.
    var awardsMigrated = false;
    [state.awardWinners, state.awardCandidates].forEach(function (byMonth) {
      Object.keys(byMonth).forEach(function (monthKey) {
        var byCategory = byMonth[monthKey];
        if (byCategory && byCategory["Динамика"] !== undefined && byCategory["Темп/Ритм"] === undefined) {
          byCategory["Темп/Ритм"] = byCategory["Динамика"];
          delete byCategory["Динамика"];
          awardsMigrated = true;
        }
      });
    });
    var normalizedWinners = normalizeWinners(state.awardWinners);
    if (JSON.stringify(normalizedWinners) !== JSON.stringify(state.awardWinners)) awardsMigrated = true;
    state.awardWinners = normalizedWinners;
    if (awardsMigrated) saveAwards();

    // One-time migration: titles imported with non-standard ids (e.g. bulk backups
    // like "m1", "m2"...) can't have their add-date recovered from the id tail,
    // which silently excluded them from awards forever. Back-date them to the
    // middle of last month so they show up in the awards right away instead of
    // waiting a full month for a "real" date to accumulate.
    var migrated = false;
    var fallbackDate = new Date();
    fallbackDate.setMonth(fallbackDate.getMonth() - 1);
    fallbackDate.setDate(15);
    var fallbackCreatedAt = fallbackDate.getTime();
    state.manhwas.forEach(function (m) {
      if (typeof m.createdAt !== "number" && getCreatedAt(m) === null) {
        m.createdAt = fallbackCreatedAt;
        migrated = true;
      }
      // Same bulk imports never had a "rated" field at all (not even false),
      // which made eligibleForMonth() silently skip them — they display as
      // normal finished titles everywhere else, so treat them as rated here too.
      if (typeof m.rated !== "boolean") {
        m.rated = true;
        migrated = true;
      }
      // Re-rating didn't exist before this feature shipped — back-fill the
      // "when was the current score given" timestamp from the add-date, so
      // award eligibility for already-rated titles doesn't silently shift.
      if (typeof m.lastRatedAt !== "number") {
        m.lastRatedAt = m.rated ? getCreatedAt(m) : null;
        migrated = true;
      }
      if (!Array.isArray(m.ratingHistory)) {
        m.ratingHistory = [];
        migrated = true;
      }
      // "Динамика" was renamed to "Темп/Ритм" — carry the rename over to
      // criteria already saved under the old name so the formula/labels stay in sync.
      (m.criteria || []).forEach(function (c) {
        if (c.name === "Динамика") {
          c.name = "Темп/Ритм";
          migrated = true;
        }
      });
    });
    if (migrated) save();

    // One-time baseline: XP is monotonic and never existed before this
    // feature shipped, so a long-time user would otherwise start at 0
    // despite having a full library already. Runs harmlessly every load
    // until totalXp becomes non-zero (a fresh install seeds to 0 anyway).
    if (!state.totalXp) {
      state.totalXp = seedXpFromCurrentState();
      if (state.totalXp) saveXp();
    }

    // Retroactively unlock anything already true from existing history —
    // same reasoning as the XP seed above. No XP double-dip here: XP for
    // achievements met at seed time is already folded into seedXpFromCurrentState's
    // inputs (rated/add/award counts), so this only awards XP for achievements
    // that AREN'T also double-counted — streaks, reviews, worst/cover awards,
    // drops, rank — which is why rank_legend has 0 xp and the rest are additive extras.
    checkAchievements();
  }

  // Loads app state. Prefers IndexedDB (no practical size cap); the very
  // first time this runs on a device it migrates whatever's in localStorage
  // (or starts empty, on a fresh install) into IndexedDB and marks that done
  // so it only ever happens once. If IndexedDB isn't usable at all in this
  // browser, falls back fully to localStorage — same as before IDB support.
  function load() {
    return openIdb()
      .then(function () {
        return idbGet(IDB_MIGRATED_KEY);
      })
      .then(function (migrated) {
        if (migrated) {
          // Guard each read individually: one key failing to read shouldn'
          // discard the whole IndexedDB dataset and roll back to whatever
          // stale snapshot localStorage had at migration time.
          var safe = function (p) { return p.catch(function () { return undefined; }); };
          return Promise.all([
            safe(idbGet(STORAGE_KEY)), safe(idbGet(CHANGELOG_SEEN_KEY)), safe(idbGet(AWARDS_STORAGE_KEY)),
            safe(idbGet(AWARD_CANDIDATES_STORAGE_KEY)), safe(idbGet(AWARD_EDIT_USED_STORAGE_KEY)), safe(idbGet(ACTIVITY_LOG_STORAGE_KEY)),
            safe(idbGet(XP_STORAGE_KEY)), safe(idbGet(ACHIEVEMENTS_STORAGE_KEY)), safe(idbGet(WINTER_STORAGE_KEY))
          ]).then(function (r) {
            state.manhwas = r[0] || [];
            state.changelogSeenVersion = r[1] || null;
            state.awardWinners = r[2] || {};
            state.awardCandidates = r[3] || {};
            state.awardEditUsed = r[4] || {};
            state.activityLog = r[5] || [];
            state.totalXp = r[6] || 0;
            state.unlockedAchievements = r[7] || {};
            state.winter = Object.assign({}, state.winter, r[8] || {});
          });
        }
        loadFromLocalStorageInto(state);
        return Promise.all([
          idbSet(STORAGE_KEY, state.manhwas),
          idbSet(CHANGELOG_SEEN_KEY, state.changelogSeenVersion),
          idbSet(AWARDS_STORAGE_KEY, state.awardWinners),
          idbSet(AWARD_CANDIDATES_STORAGE_KEY, state.awardCandidates),
          idbSet(AWARD_EDIT_USED_STORAGE_KEY, state.awardEditUsed),
          idbSet(ACTIVITY_LOG_STORAGE_KEY, state.activityLog),
          idbSet(XP_STORAGE_KEY, state.totalXp),
          idbSet(ACHIEVEMENTS_STORAGE_KEY, state.unlockedAchievements),
          idbSet(WINTER_STORAGE_KEY, state.winter),
          idbSet(IDB_MIGRATED_KEY, true)
        ]);
      })
      .catch(function () {
        // IndexedDB unavailable/broken in this browser — fall back fully to
        // localStorage, exactly like the app worked before IndexedDB support.
        idbAvailable = false;
        loadFromLocalStorageInto(state);
      })
      .then(function () {
        applyPostLoadMigrations();
      });
  }

  function save() {
    state.error = null;
    goalsRevision++;
    persistKey(STORAGE_KEY, state.manhwas).catch(function () {});
    saveRatingDrafts();
    checkAchievements();

    updateGoals();
    syncPing();
  }

  function syncPing() {
    if (!applyingRemote && window.AMSync) window.AMSync.notifyLocalChange();
  }

  function saveAwards() {
    persistKey(AWARDS_STORAGE_KEY, state.awardWinners).catch(function () {});
    persistKey(AWARD_CANDIDATES_STORAGE_KEY, state.awardCandidates).catch(function () {});
    persistKey(AWARD_EDIT_USED_STORAGE_KEY, state.awardEditUsed).catch(function () {});
    syncPing();
  }

  function saveActivityLog() {
    persistKey(ACTIVITY_LOG_STORAGE_KEY, state.activityLog).catch(function () {});
    syncPing();
  }

  function saveXp() {
    persistKey(XP_STORAGE_KEY, state.totalXp).catch(function () {});
    syncPing();
  }

  function saveAchievements() {
    goalsRevision++;
    persistKey(ACHIEVEMENTS_STORAGE_KEY, state.unlockedAchievements).catch(function () {});
    syncPing();
  }
  function saveWinter() { persistKey(WINTER_STORAGE_KEY, state.winter).catch(function(){}); syncPing(); }

  // Records one diary entry. Only called for meaningful, user-initiated
  // moments (not every slider tick) — see the call sites. Caps the log so a
  // years-old install doesn't grow localStorage without bound.
  function logActivity(type, manhwaId, title, extra) {
    state.activityLog.push({ xp: XP_VALUES[type] || 0, ts: Date.now(), type: type, manhwaId: manhwaId, title: title, extra: extra || null });
    if (state.activityLog.length > ACTIVITY_LOG_MAX) {
      state.activityLog.splice(0, state.activityLog.length - ACTIVITY_LOG_MAX);
    }
    saveActivityLog();
    var xpGain = XP_VALUES[type] || 0;
    if (xpGain) {
      var mult=winterXpMultiplier();
      var actualXp=Math.round(xpGain*mult);state.totalXp += actualXp;
      if(Features.winterWindow(Date.now()).active){state.winter.stats=state.winter.stats||{xp:0,coins:0};state.winter.stats.xp=(state.winter.stats.xp||0)+actualXp;recordWinterHistory('xp','Опыт за активность',{xp:actualXp});saveWinter();}
      saveXp();
    }
    checkAchievements();
    spawnWinterSnowflake();
  }

  /* ---------- svg pieces ---------- */
  function stampHtml(value, size) {
    size = size || 58;
    var color = scoreColor(value);
    var display = value === null || value === undefined ? "—" : String(Math.round(value));
    return (
      '<div class="mt-stamp" style="width:' + size + "px;height:" + size + "px;" +
      "border:3px solid " + color + ";box-shadow:0 0 0 2.5px " + color + "33;" +
      "background:" + color + '12;">' +
      '<span style="font-size:' + (size * 0.3) + "px;color:" + color + ';">' + display + "</span>" +
      "</div>"
    );
  }

  function radarSvg(criteria, opts) {
    opts = opts || {};
    var size = opts.size || 220;
    var fill = opts.fillColor || "#C9BFA8";
    var dot = opts.dotColor || "#C9BFA8";
    var n = criteria.length;

    if (n < 3) {
      return (
        '<div style="height:' + size * 0.6 + "px;display:flex;align-items:center;justify-content:center;" +
        'color:#9B999B;font-size:13px;text-align:center;padding:0 20px;">' +
        "Нужно хотя бы 3 критерия для диаграммы</div>"
      );
    }

    var center = size / 2;
    var maxR = size / 2 - 26;

    function ringPts(scale) {
      var pts = [];
      for (var i = 0; i < n; i++) {
        var angle = (Math.PI * 2 * i) / n - Math.PI / 2;
        var r = maxR * scale;
        pts.push([center + r * Math.cos(angle), center + r * Math.sin(angle)]);
      }
      return pts;
    }

    function toPolygon(pts) {
      return pts.map(function (p) { return p[0] + "," + p[1]; }).join(" ");
    }

    var valuePoints = criteria.map(function (c, i) {
      var angle = (Math.PI * 2 * i) / n - Math.PI / 2;
      var r = maxR * (c.score / 10);
      return [center + r * Math.cos(angle), center + r * Math.sin(angle)];
    });

    var svg = opts.inTitle ? '<svg viewBox="-40 -8 '+(size+80)+' '+(size+16)+'" role="img" aria-label="Оценки по критериям">' : '<svg width="' + size + '" height="' + size + '" style="overflow:visible' + (opts.showValues ? ';margin-top:16px' : '') + '">';

    [0.25, 0.5, 0.75, 1].forEach(function (s) {
      svg +=
        '<polygon points="' + toPolygon(ringPts(s)) + '" fill="none" stroke="#FFFFFF" ' +
        'stroke-opacity="0.10" stroke-dasharray="3,3" />';
    });

    criteria.forEach(function (c, i) {
      var angle = (Math.PI * 2 * i) / n - Math.PI / 2;
      var x = center + maxR * Math.cos(angle);
      var y = center + maxR * Math.sin(angle);
      svg += '<line x1="' + center + '" y1="' + center + '" x2="' + x + '" y2="' + y +
        '" stroke="#FFFFFF" stroke-opacity="0.10" />';
    });

    // Split each sector along its edge midpoint, keeping the score outline exact.
    if (opts.inTitle) {
      var origin = [center, center];
      svg += '<g class="mt-ice-facets" aria-hidden="true">';
      valuePoints.forEach(function (p,i) {
        var next = valuePoints[(i+1)%n];
        var mid = [(p[0]+next[0])/2, (p[1]+next[1])/2];
        var ridge = [(mid[0]+center)/2, (mid[1]+center)/2];
        svg += '<polygon points="'+toPolygon([origin,p,ridge])+'"/>' +
          '<polygon points="'+toPolygon([p,next,ridge])+'"/>' +
          '<polygon points="'+toPolygon([origin,ridge,next])+'"/>';
      });
      svg += '</g>';
    }

    svg += '<polygon points="' + toPolygon(valuePoints) + '" fill="' + fill +
      '" fill-opacity="0.30" stroke="' + fill + '" stroke-width="2" />';

    valuePoints.forEach(function (p) {
      svg += '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="4" fill="' + dot +
        '" stroke="#17171A" stroke-width="1.2" />';
    });

    criteria.forEach(function (c, i) {
      var angle = (Math.PI * 2 * i) / n - Math.PI / 2;
      var lx = center + (maxR + (opts.inTitle ? 29 : 20)) * Math.cos(angle);
      var ly = center + (maxR + 20) * Math.sin(angle);
      var label = c.name.length > 10 ? c.name.slice(0, 9) + "…" : c.name;
      var dy = opts.showValues ? -7 : 0;
      svg += '<text x="' + lx + '" y="' + (ly + dy) + '" text-anchor="middle" dominant-baseline="middle" ' +
        'font-family="Manrope, sans-serif" font-weight="700" font-size="11" fill="#B8B6B8">' +
        escapeHtml(label) + "</text>";
      if (opts.showValues) {
        svg += '<text x="' + lx + '" y="' + (ly + 8) + '" text-anchor="middle" dominant-baseline="middle" ' +
          'font-family="Manrope, sans-serif" font-weight="800" font-size="13" fill="' + criterionColor(c.score) + '">' +
          Number(c.score).toFixed(1) + "</text>";
      }
    });

    svg += "</svg>";
    return svg;
  }

  // Expands under the status badge on the detail page — pick any status
  // directly instead of cycling through them one tap at a time.
  function renderStatusPicker(m) {
    var rows = STATUSES.map(function (s) {
      var active = s.id === m.status;
      return (
        '<div class="mt-status-option' + (active ? " active" : "") + '" data-set-status="' + s.id +
        '" data-manhwa-id="' + m.id + '">' +
        '<span class="mt-status-option-dot" style="background:' + s.color + '"></span>' +
        '<span class="mt-status-option-label">' + escapeHtml(s.label) + "</span>" +
        (active ? '<span class="mt-status-option-check">✓</span>' : "") +
        "</div>"
      );
    }).join("");
    return '<div class="mt-paper mt-status-picker">' + rows + "</div>";
  }

  function typeBadgeHtml(typeId, extraAttrs) {
    var t = typeById(typeId);
    return (
      '<button class="mt-status-badge" style="border-color:' + t.color + ";color:" + t.color +
      ";background:" + t.color + '18;" ' + (extraAttrs || "") + ">" + t.label + "</button>"
    );
  }

  function renderAniListResults() {
    if (!state.aniListResults.length) {
      return '<div class="mt-anilist-empty">Совпадений нет. Попробуй оригинальное название или добавь тайтл вручную.</div>';
    }
    var typeLabels = { manhwa: "Манхва", manga: "Манга", manhua: "Маньхуа" };
    return (
      '<div class="mt-anilist-results">' +
      state.aniListResults.map(function (media, i) {
        var t = (media.title && (media.title.english || media.title.romaji || media.title.native)) || "?";
        var country = typeFromCountryOfOrigin(media.countryOfOrigin);
        var meta = typeLabels[country] || media.countryOfOrigin || "";
        if (media.genres && media.genres.length) {
          meta += (meta ? " · " : "") + media.genres.slice(0, 3).map(translateAniListGenre).join(", ");
        }
        var picked = state.aniListPickedIndex === i;
        var cover = media.coverImage && media.coverImage.large;
        var coverStyle = cover ? "background-image:url('" + escapeHtml(cover).replace(/'/g, "%27") + "')" : "";
        return (
          '<button type="button" class="mt-anilist-row' + (picked ? " picked" : "") + '" data-anilist-pick="' + i + '">' +
          '<div class="mt-anilist-cover' + (cover ? "" : " mt-anilist-cover-empty") + '" style="' + coverStyle + '"></div>' +
          '<div class="mt-anilist-info">' +
          '<div class="mt-anilist-title">' + escapeHtml(t) + "</div>" +
          '<div class="mt-anilist-meta">' + escapeHtml(meta) + "</div>" +
          "</div>" +
          (picked ? '<span class="mt-anilist-picked-check">✓</span>' : "") +
          "</button>"
        );
      }).join("") +
      "</div>"
    );
  }

  /* ---------- view: library ---------- */
  function matchesQuery(m, q) {
    if(m.catalogInfo&&typeof m.catalogInfo.author==='string'&&m.catalogInfo.author.toLowerCase().includes(q))return true;
    if (m.title.toLowerCase().indexOf(q) !== -1) return true;
    if (m.genres && m.genres.some(function (g) { return g.toLowerCase().indexOf(q) !== -1; })) return true;
    var alt = m.altTitles;
    if (!alt) return false;
    return Object.keys(alt).some(function (k) {
      return (alt[k] || "").toLowerCase().indexOf(q) !== -1;
    });
  }

  function allGenresSorted() {
    var counts = {};
    state.manhwas.forEach(function (m) {
      (m.genres || []).forEach(function (g) {
        counts[g] = (counts[g] || 0) + 1;
      });
    });
    return Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
  }

  // The library grid shows a title's Russian alt name when set, falling back
  // to its primary title — used anywhere the "main list" needs a display name.
  function displayTitle(m) {
    var ru = m.altTitles && m.altTitles.ru;
    return (ru && ru.trim()) ? ru : m.title;
  }

  // Stable decorative cover assignment: the same title always gets the same
  // artwork in a given visual slot, without adding anything to synced data.
  function coverArtPlaceholder(m, extraClass) {
    var seed = String((m && (m.id || m.title)) || (m ? displayTitle(m) : "am-cover"));
    var hash = 2166136261;
    for (var i = 0; i < seed.length; i++) {
      hash ^= seed.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    var variant = (hash >>> 0) % 10;
    var symbols = ["✦", "◇", "☾", "❖", "✧", "⟡", "❋", "✺", "⌁", "❄"];
    return '<span class="mt-cover-art' + (extraClass ? " " + extraClass : "") +
      '" data-cover-variant="' + variant + '" aria-hidden="true"><span class="mt-cover-art-symbol">' +
      symbols[variant] + '</span></span>';
  }

  // Position in the "новые" sort: when the title was added, or — once it has
  // been re-rated with «Оценить заново» — when that re-rate happened.
  function recencyTs(m) {
    var wasRerated = (m.ratingHistory || []).length > 0 && typeof m.lastRatedAt === "number";
    return (wasRerated ? m.lastRatedAt : getCreatedAt(m)) || 0;
  }

  function sortedManhwas(skipSearch) {
    var arr = state.manhwas.slice();
    if(state.sortMode==='favorite')arr=arr.filter(function(m){return m.favorite===true;});
    if (state.filterStatus !== "all") {
      arr = arr.filter(function (m) { return m.status === state.filterStatus; });
    }
    if (state.filterGenre !== "all") {
      arr = arr.filter(function (m) { return (m.genres || []).indexOf(state.filterGenre) !== -1; });
    }
    if (!skipSearch && state.searchQuery.trim()) {
      var q = state.searchQuery.trim().toLowerCase();
      arr = arr.filter(function (m) { return matchesQuery(m, q); });
    }
    if(state.sortMode==='progress')return arr.sort(function(a,b){
      function ratio(m){var total=knownChapterCount(m);return total?Math.min(1,Features.readingProgress(m).chapter/total):-1;}
      return ratio(b)-ratio(a)||Features.readingProgress(b).chapter-Features.readingProgress(a).chapter;
    });
    if (state.sortMode === "rating") {
      arr.sort(function (a, b) {
        var av = ratedScore(a), bv = ratedScore(b);
        return (bv === null ? -1 : bv) - (av === null ? -1 : av);
      });
    } else if (state.sortMode === "title") {
      arr.sort(function (a, b) { return displayTitle(a).localeCompare(displayTitle(b), "ru"); });
    } else if (state.sortMode === "completed") {
      arr.sort(function (a, b) {
        var ac = a.completedAt || 0, bc = b.completedAt || 0;
        return bc - ac;
      });
    } else {
      arr.sort(function (a, b) {
        return recencyTs(b) - recencyTs(a);
      });
    }
    return arr;
  }

  function changelogTypeMeta(type) {
    if (type === "major") return { label: "MAJOR · БОЛЬШОЕ ОБНОВЛЕНИЕ", color: "#E4AD71" };
    if (type === "feature") return { label: "НОВОЕ", color: "#7FBF9B" };
    if (type === "fix") return { label: "ИСПРАВЛЕНИЕ", color: "#D9838F" };
    return { label: "ОБНОВЛЕНИЕ", color: "#8CA0D0" };
  }

  function annualCover(w, className) {
    return w.coverUrl ? '<img class="' + className + '" src="' + escapeHtml(w.coverUrl) + '" alt="" loading="lazy" />' :
      '<span class="' + className + ' mt-annual-cover-empty" aria-hidden="true">' + escapeHtml((displayTitle(w)[0] || '?').toUpperCase()) + '</span>';
  }

  function annualVotingOpen(year){
    return Number.isInteger(year)&&year<new Date().getFullYear();
  }
  var annualRolloverTimer;
  function refreshAnnualSeason(){
    clearTimeout(annualRolloverTimer);
    var season=document.querySelector('[data-annual-pending]');
    if(!season)return;
    var year=Number(season.dataset.annualPending);
    if(annualVotingOpen(year)){render();return;}
    var remaining=new Date(year+1,0,1).getTime()-Date.now();
    annualRolloverTimer=setTimeout(refreshAnnualSeason,Math.min(86400000,Math.max(1000,remaining)));
  }

  function annualContest(data,year,key){
    var rows=key==='year'?data.leaders:data.categories[key];
    var finalists=rows.map(function(r){return String(r.winner.id);}).sort();
    // Monthly results can evolve. A confirmed tie-break belongs to the year and category.
    var open=annualVotingOpen(year);
    var pick=open&&rows.length>1&&journeyData().annualPicks.find(function(p){
      return p.year===year&&p.key===key;
    });
    var chosen=pick&&rows.find(function(r){return String(r.winner.id)===pick.id;});
    return {rows:rows,finalists:finalists,chosen:chosen,visible:chosen?[chosen]:rows,
      button:open&&rows.length>1&&!pick?'<button type="button" class="mt-ghost-btn mt-tie-btn" data-annual-tie="'+attrEsc(key)+'">Выбрать победителя</button>':''};
  }
  function chooseAnnualWinner(button){
    var year=state.awardsYear,key=button.dataset.annualTie;
    if(!annualVotingOpen(year))return;
    var data=Features.annualAwards(normalizeWinners(state.awardWinners),year);
    var contest=annualContest(data,year,key);
    if(!contest.button)return;
    var selected=-1;
    var title=key==='year'?'Тайтл года':key==='cover'?'Обложка года':AWARD_LABELS[key];
    var sheet=phoneSheet(title+' · '+year,'<p>У лидеров поровну побед. <strong>После подтверждения изменить победителя нельзя.</strong></p>'+
      contest.rows.map(function(r,i){
        return '<button class="mt-stat-title" data-finalist="'+i+'" aria-pressed="'+(i===selected)+'">'+
          annualCover(r.winner,'mt-annual-small-cover')+'<span>'+escapeHtml(displayTitle(r.winner))+
          '<small>'+r.count+' '+winWord(r.count)+'</small></span><b aria-hidden="true">✓</b></button>';
      }).join('')+'<button class="mt-primary-btn" id="annual-confirm" disabled>Подтвердить выбор</button>');
    var confirm=sheet.querySelector('#annual-confirm'),options=sheet.querySelectorAll('[data-finalist]');
    options.forEach(function(option,i){
      option.onclick=function(){
        selected=i;
        options.forEach(function(o){o.setAttribute('aria-pressed',String(o===option));});
        confirm.disabled=false;
      };
    });
    confirm.onclick=function(){
      var journey=journeyData();
      if(!annualVotingOpen(year)||state.awardsYear!==year){sheet.close();render();return;}
      if(selected<0||journey.annualPicks.some(function(p){return p.year===year&&p.key===key;}))return;
      confirm.disabled=true;
      journey.annualPicks.push({year:year,key:key,id:String(contest.rows[selected].winner.id),finalists:contest.finalists});
      state.profile.journey=journey;
      saveProfile().catch(function(){showToast('Не удалось сохранить выбор');});
      sheet.close();render();
      var updated=document.querySelector('[data-annual-result="'+CSS.escape(key)+'"]');
      if(updated)updated.scrollIntoView({block:'center'});
    };
  }

  function renderYearSummary() {
    var years = yearsWithData();
    if (!years.length) return '<div class="mt-paper mt-empty"><div class="mt-empty-title">Твой зал славы впереди</div><p class="mt-feature-hint">Добавляй тайтлы и вручай премии месяца. Здесь соберутся главные истории твоего года.</p></div>';
    if (years.indexOf(state.awardsYear) < 0) state.awardsYear = years[0];
    var year = state.awardsYear, ongoing = !annualVotingOpen(year);
    var data = Features.annualAwards(normalizeWinners(state.awardWinners), year);
    var annualRatings = [];
    state.manhwas.forEach(function (m) {
      if (!m.rated) return;
      var saved = Features.ratings(m, average).filter(function (r) { return Number.isFinite(r.ts) && new Date(r.ts).getFullYear() === year && r.ts <= Date.now(); }).sort(function (a,b) { return b.ts-a.ts; });
      if (saved.length) annualRatings.push(saved[0]);
    });
    var avg = annualRatings.length ? Math.round(annualRatings.reduce(function (sum,r) { return sum+r.avg; },0)/annualRatings.length) : null;
    var html = '<section class="mt-annual"><div class="mt-annual-years" role="group" aria-label="Год премии">' + years.map(function (y) {
      return '<button data-awards-year="' + y + '" class="mt-annual-year' + (y === year ? ' active' : '') + '" aria-pressed="' + (y === year) + '">' + y + '</button>';
    }).join('') + '</div><header class="mt-annual-intro">'+winterAwardCup()+'<span class="mt-section-eyebrow">ПРЕМИЯ ГОДА</span><h2>'+(ongoing?'Сезон':'Итоги')+' <em>' + year + '</em></h2><span class="mt-annual-season"'+(ongoing?' data-annual-pending="'+year+'"':'')+'>' + (ongoing ? 'Выбор с 1 января '+(year+1) : 'Сезон завершён') + '</span></header>';

    var top=annualContest(data,year,'year');
    if(top.chosen){
      data.ranking.forEach(function(r){if(r.place===1&&r!==top.chosen)r.place=2;});
      data.ranking.sort(function(a,b){return a.place-b.place;});
    }
    if (data.leaders.length) {
      html += '<div class="mt-annual-heading"><h3>' + (ongoing?(top.visible.length>1?'Лидеры сезона':'Лидер сезона'):top.visible.length>1?'Претенденты на тайтл года':'Тайтл года') + '</h3><p>' + (top.chosen?'Твой выбор среди лидеров':top.visible.length>1?'У лидеров одинаковое число наград':'Больше всего побед в премиях месяца') + '</p></div>';
      html += '<div class="mt-annual-winners" data-annual-result="year">' + top.visible.map(function (r) {
        return '<button class="mt-annual-winner" ' + awardPreviewAttrs(r.winner) + '><span class="mt-annual-winner-year" aria-hidden="true">' + year + '</span>' + annualCover(r.winner,'mt-annual-main-cover') +
          '<span class="mt-annual-winner-copy"><span class="mt-section-eyebrow">'+(ongoing?'ЛИДЕР СЕЗОНА':top.visible.length>1?'ФИНАЛИСТ':'ПЕРВОЕ МЕСТО')+'</span><strong>' + escapeHtml(displayTitle(r.winner)) + '</strong><span class="mt-annual-wins">' + r.count + ' ' + winWord(r.count) + '</span><small>Месяцев с наградами: ' + r.months.length + ' · Номинаций: ' + r.categories.length + '</small><span class="mt-annual-open">'+(ongoing?'Карточка тайтла':'Карточка победителя')+' ↗</span></span></button>';
      }).join('') + top.button + '</div>';
    } else {
      html += !ongoing&&winterAppearance()?'<div class="mt-annual-await"><h3>В этом году нет победителей</h3><p>За '+year+' год не сохранено наград в основных номинациях.</p></div>':'<div class="mt-annual-await"><span aria-hidden="true">✦</span><h3>Место для твоего фаворита</h3><p>Выбери победителей премии месяца — и здесь начнётся гонка за тайтл года.</p><button class="mt-primary-btn" data-awards-view="month">К премии месяца</button></div>';
    }

    html += '<div class="mt-annual-numbers"><div><strong>' + data.awardCount + '</strong><span>Вручено наград</span></div><div><strong>' + Object.keys(data.months).length + '<small> / 12</small></strong><span>Месяцы с наградами</span></div><div><strong>' + (avg === null ? '—' : avg) + '</strong><span>средняя оценка года</span></div></div>';
    html += '<p class="mt-annual-footnote">Средняя — по последней сохранённой оценке каждого тайтла за ' + year + ' год. Оценено тайтлов: ' + annualRatings.length + '.</p>';
    var discoveries = titlesForYear(year), genres = {};
    discoveries.forEach(function (m) { (m.genres || []).forEach(function (g) { genres[g] = (genres[g] || 0) + 1; }); });
    var genreOrder = Object.keys(genres).sort(function (a,b) { return genres[b]-genres[a] || a.localeCompare(b,'ru'); });
    if (genreOrder.length) {
      var favoriteGenres = genreOrder.filter(function (g) { return genres[g] === genres[genreOrder[0]]; });
      html += '<div class="mt-annual-discovery"><span class="mt-section-eyebrow">ЖАНРЫ ТВОИХ ОТКРЫТИЙ</span><strong>' + favoriteGenres.map(escapeHtml).join(' · ') + '</strong><p>Самые частые жанры среди тайтлов, добавленных в ' + year + ' году. Пополнений коллекции: ' + discoveries.length + '.</p></div>';
    }

    if (data.ranking.length > 1) {
      html += '<div class="mt-annual-heading"><span class="mt-section-eyebrow">ГОНКА ЗА ПРИЗНАНИЕМ</span><h3>Пьедестал года</h3></div><div class="mt-annual-podium">' + data.ranking.filter(function (r) { return r.place <= 3; }).map(function (r) {
        return '<button class="mt-annual-runner" ' + awardPreviewAttrs(r.winner) + '><span class="mt-annual-place" data-place="' + r.place + '">' + String(r.place).padStart(2,'0') + '</span>' + annualCover(r.winner,'mt-annual-small-cover') + '<span class="mt-annual-runner-title">' + escapeHtml(displayTitle(r.winner)) + '<small>' + r.count + ' ' + winWord(r.count) + '</small></span></button>';
      }).join('') + '</div>';
      var rest = data.ranking.filter(function (r) { return r.place > 3; });
      if (rest.length) html += '<details class="mt-annual-rest"><summary>Все участники · ' + data.ranking.length + '</summary>' + rest.map(function (r) { return '<button class="mt-annual-runner" ' + awardPreviewAttrs(r.winner) + '><span class="mt-annual-place">' + r.place + '</span><span class="mt-annual-runner-title">' + escapeHtml(displayTitle(r.winner)) + '<small>' + r.count + ' ' + winWord(r.count) + '</small></span></button>'; }).join('') + '</details>';
    }

    var categories = AWARD_CATEGORY_KEYS.filter(function (c) { return c !== 'worst' && c !== 'overall' && data.categories[c]; });
    if (categories.length) {
      html += '<div class="mt-annual-heading"><span class="mt-section-eyebrow">У КАЖДОЙ ИСТОРИИ СВОЯ СИЛА</span><h3>Зал номинаций</h3><p>Больше всего месячных побед в каждой категории</p></div><div class="mt-annual-categories">' + categories.map(function (c) {
        var contest=annualContest(data,year,c);
        return '<section class="mt-annual-category" data-annual-result="'+attrEsc(c)+'"><h4>' + escapeHtml(c === 'cover' ? 'Обложка года' : AWARD_LABELS[c]) + '</h4>' + contest.visible.map(function (r) { return '<button ' + awardPreviewAttrs(r.winner) + '>' + annualCover(r.winner,'mt-annual-small-cover') + '<span>' + escapeHtml(displayTitle(r.winner)) + '<small>' + r.count + ' ' + winWord(r.count) + (contest.chosen?' · Твой выбор':ongoing?' · Лидер':contest.visible.length>1?' · Финалист':'') + '</small></span></button>'; }).join('') + contest.button + '</section>';
      }).join('') + '</div>';
    }

    html += '<div class="mt-annual-heading"><span class="mt-section-eyebrow">ДВЕНАДЦАТЬ ГЛАВ ТВОЕГО ГОДА</span><h3>Сезон по месяцам</h3><p>Выбери завершённый месяц, чтобы посмотреть итоги</p></div><div class="mt-annual-calendar">';
    var monthNames = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
    var emptyMonths=[];
    for (var i=0;i<12;i++) {
      var key = year + '-' + pad2(i+1), record = data.months[key], open = key < monthKeyOf(Date.now());
      var monthButton = '<button class="mt-annual-month' + (record ? ' awarded' : '') + '" data-year-month="' + key + '"' + (open ? '' : ' disabled') + '><span>' + monthNames[i] + '</span><strong>' + (record ? record.count + ' ' + winWord(record.count) : (open ? 'Без наград' : 'Впереди')) + '</strong>' + (record && record.overall ? '<small>' + escapeHtml(displayTitle(record.overall)) + '</small>' : '') + '</button>';
      if(record)html+=monthButton;
      else emptyMonths.push(monthButton);
    }
    if(emptyMonths.length===12)html+=emptyMonths.join('');
    html+='</div>';
    if(emptyMonths.length && emptyMonths.length<12){
      html+='<details class="mt-other-months"><summary>Остальные месяцы · '+emptyMonths.length+'</summary><div class="mt-annual-calendar">'+emptyMonths.join('')+'</div></details>';
    }
    return html + (!ongoing?renderAnnualRecap(year):'') + '<details class="mt-annual-rules"><summary>Как определяется победитель</summary><p>Каждая победа в номинации месяца даёт один балл. Антипремия не учитывается. При равенстве баллов за первое место победителя можно выбрать с 1 января следующего года. В каждой номинации за год можно подтвердить выбор только один раз. Учитываются только завершённые месяцы выбранного года.</p><p>Результаты строятся по сохранённым премиям: переоценка или удаление тайтла не меняет его прошлые награды. Годовые итоги пересчитываются при изменении архива. Для старых премий используются восстановленные данные.</p></details></section>';
  }
  function winWord(n) {
    var mod10 = n % 10, mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return "победа";
    if ([2, 3, 4].indexOf(mod10) !== -1 && [12, 13, 14].indexOf(mod100) === -1) return "победы";
    return "побед";
  }

  function championCardHtml(m, subtitle) {
    var coverStyle = m.coverUrl
      ? "background-image:url('" + escapeHtml(m.coverUrl).replace(/'/g, "%27") + "')"
      : "";
    return (
      '<button class="mt-winner-card" ' + (m.awardSnapshot ? awardPreviewAttrs(m) : 'data-open-id="' + escapeHtml(m.id) + '"') + '>' +
      '<div class="mt-winner-cover' + (m.coverUrl ? "" : " mt-winner-cover-empty") + '" style="' + coverStyle + '">' +
      (m.coverUrl ? "" : coverArtPlaceholder(m)) +
      '<span class="mt-winner-trophy-badge">🏆</span>' +
      "</div>" +
      '<div class="mt-winner-category">' + escapeHtml(subtitle) + "</div>" +
      '<div class="mt-winner-title">' + escapeHtml(displayTitle(m)) + "</div>" +
      "</button>"
    );
  }

  function winnerCardHtml(ck, w) {
    var coverStyle = w.coverUrl
      ? "background-image:url('" + escapeHtml(w.coverUrl).replace(/'/g, "%27") + "')"
      : "";
    return (
      '<button class="mt-winner-card" ' + awardPreviewAttrs(w) + '>' +
      '<div class="mt-winner-cover' + (w.coverUrl ? "" : " mt-winner-cover-empty") + '" style="' + coverStyle + '">' +
      (w.coverUrl ? "" : coverArtPlaceholder(w)) +
      '<span class="mt-winner-trophy-badge">' + awardIcon(ck) + "</span>" +
      "</div>" +
      '<div class="mt-winner-category">' + escapeHtml(AWARD_LABELS[ck] || ck) + "</div>" +
      '<div class="mt-winner-title">' + escapeHtml(displayTitle(w)) + "</div>" +
      '<div class="mt-winner-category">' + (w.avg === null ? '—' : Math.round(w.avg) + '/100') + '</div></button>'
    );
  }

  // Read-only peek at candidates already picked (from title pages or the Awards
  // tab of a still-open month) for the month currently in progress — shown once
  // the previous month's winners are all decided, so there's always something
  // to look forward to.
  function upcomingCandidateGroups(nextMonthKey) {
    var eligible;
    return AWARD_CATEGORY_KEYS.filter(function(ck){
      return getCandidateIds(nextMonthKey,ck).length>0;
    }).map(function (ck) {
      eligible=eligible||eligibleForMonth(nextMonthKey);
      return { ck: ck, entries: candidateEntries(nextMonthKey, ck, eligiblePoolForCategory(nextMonthKey,ck,eligible)) };
    }).filter(function (g) { return g.entries.length > 0; });
  }

  function renderNextMonthCandidatesPreview(nextMonthKey,groups) {
    return (
      '<header class="mt-candidates-heading"><h2>Кандидаты</h2><strong>'+escapeHtml(awardMonthLabel(nextMonthKey))+
      '</strong><p>Победителей можно будет выбрать после окончания месяца.</p></header>'+
      groups.map(function (g) {
        return (
          '<div class="mt-paper mt-award-panel">' +
          '<div class="mt-panel-title">' + escapeHtml(AWARD_LABELS[g.ck] || g.ck) + "</div>" +
          g.entries.map(function (e) {
            return (
              '<button type="button" class="mt-nominee-row mt-upcoming-candidate" data-open-id="' + attrEsc(e.manhwa.id) + '">' + journeyCover(e.manhwa) +
              '<div class="mt-nominee-info"><div class="mt-nominee-title">' + escapeHtml(displayTitle(e.manhwa)) + "</div></div>" +
              '<span class="mt-nominee-score" style="color:' + (isOverallScaleCategory(g.ck) ? scoreColor(e.score) : criterionColor(e.score)) + '">' +
              (isOverallScaleCategory(g.ck) ? Math.round(e.score)+'/100' : Number(e.score).toFixed(1)+'/10') + "</span>" +
              "</button>"
            );
          }).join("") +
          "</div>"
        );
      }).join("")
    );
  }

  function winterAwardCup(){
    if(!winterAppearance())return '';
    return '<svg class="mt-award-cup" aria-hidden="true" viewBox="0 0 100 100">'+
      '<path fill="none" stroke="#efbc66" stroke-width="5" d="M30 26H12Q12 50 38 51M70 26H88Q88 50 62 51"/>'+
      '<path fill="#c3853f" d="M45 51h10v20l12 6H33l12-6zM28 78h44v8H28z"/>'+
      '<path fill="#ffe1a0" d="M24 19h52Q74 58 50 63Q26 58 24 19M33 76h34v4H33zM27 84h46v4H27z"/>'+
      '<path fill="#e5a84c" d="M50 63Q68 48 65 19h11Q74 58 50 63"/>'+
      '<path fill="#fff5ce" d="M22 16h56v6H22zM33 24h6l2 20zM50 26l4 10 10 3-10 4-4 11-4-11-10-4 10-3z"/>'+
      '<path fill="#e4faff" d="m12 54 2 7 6 2-6 2-2 7-2-7-6-2 6-2zm71-52 2 7 6 2-6 2-2 7-2-7-6-2 6-2zm-6 56 2 5 5 2-5 2-2 5-2-5-5-2 5-2z"/></svg>';
  }

  function winterAwardSymbol(key){
    var icons={
      'Рисовка':'M4 17 17 4l3 3-13 13H4zM14 7l3 3',
      'Сюжет':'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
      'Персонажи':'M12 12a4 4 0 1 1 0-8 4 4 0 0 1 0 8zm-8 8a8 7 0 0 1 16 0',
      'Темп/Ритм':'M2 12h5l3-8 4 16 3-8h5',
      'Атмосфера':'M12 3 15 9 21 12 15 15 12 21 9 15 3 12 9 9Z',
      cover:'M4 3h16v18H4zM4 17l6-6 4 4 3-3 3 3M15 7h1',
      worst:'M3 5h18l-9 15zM12 8v5m0 3h.1'
    };
    return key==='overall'?winterIcon('trophy'):winterNavIcon(icons[key]);
  }

  // Compare the same monthly snapshots used to rank the finalists.
  function awardComparison(entries,category){
    if(!winterAppearance()||entries.length<2)return '';
    var names=new Set();
    entries.forEach(function(entry){entry.manhwa.criteria.forEach(function(c){names.add(c.name);});});
    var focus=category==='cover'?'Рисовка':category;
    var labels=Array.from(names).sort(function(a,b){return Number(b===focus)-Number(a===focus);});
    var titles=entries.map(function(entry){
      var cover=entry.manhwa.coverUrl;
      return '<th scope="col">'+(cover?'<img loading="lazy" alt="" src="'+attrEsc(cover)+'">':'')+
        '<span>'+escapeHtml(displayTitle(entry.manhwa))+'</span></th>';
    }).join('');
    function row(name,values,highlight){
      return '<tr'+(highlight?' class="featured"':'')+'><th scope="row">'+escapeHtml(name)+'</th>'+
        values.map(function(value){return '<td>'+value+'</td>';}).join('')+'</tr>';
    }
    return '<details class="mt-award-compare"><summary>Сравнить финалистов · '+entries.length+'</summary>'+
      '<div tabindex="0" role="region" aria-label="Сравнение оценок"><table><thead><tr><th scope="col">Баллы</th>'+titles+'</tr></thead><tbody>'+
      row('Итог / 100',entries.map(function(e){var n=average(e.manhwa.criteria);return n===null?'—':Math.round(n);}),isOverallScaleCategory(category))+
      labels.map(function(name){
        return row(name,entries.map(function(e){
          var c=e.manhwa.criteria.find(function(item){return item.name===name;});
          return c&&Number.isFinite(c.score)?c.score.toFixed(1):'—';
        }),name===focus);
      }).join('')+'</tbody></table></div></details>';
  }

  function renderAwardsTab() {
    var months = awardMonths();
    var nextMonthKey=monthKeyOf(Date.now());
    var upcoming=upcomingCandidateGroups(nextMonthKey);
    if(upcoming.length)months.unshift(nextMonthKey);
    if (months.indexOf(state.awardsMonth) < 0) state.awardsMonth = lastCompletedMonthKey();
    var monthKey = state.awardsMonth;
    var toggle = '<div class="mt-filter-row" role="group" aria-label="Период премии">' +
      ["month","year"].map(function (view) {
        var active = state.awardsView === view;
        return '<button class="mt-filter-chip' + (active ? ' active' : '') + '" data-awards-view="' + view +
          '" aria-pressed="' + active + '">' + (view === 'month' ? 'Месяц' : 'Год') + '</button>';
      }).join('') + '</div>';
    var html =
      '<div class="mt-header mt-awards-head"><h1 class="mt-page-title">Премия</h1>' + toggle +
      "</div>" +
      '<div class="mt-list' + (state.awardsView === 'month' ? ' mt-month-awards' : '') + '">';

    if (state.awardsView === "year") {
      html += renderYearSummary();
      html += "</div>";
      return html;
    }

    html += '<div id="award-months" class="mt-award-months" role="group" aria-label="Месяц премии">' +
      months.map(function (key) { return '<button class="mt-award-month' + (key === monthKey ? ' active' : '') +
        '" data-awards-month="' + key + '" aria-pressed="' + (key === monthKey ? 'true' : 'false') + '"><strong>' +
        escapeHtml(awardMonthLabel(key)) + '</strong><span>' + (key===nextMonthKey?'Кандидаты':key === lastCompletedMonthKey() ? 'Подводим итоги' : 'Архив') + '</span></button>'; }).join('') + '</div>';
    if(monthKey===nextMonthKey)return html+renderNextMonthCandidatesPreview(nextMonthKey,upcoming)+'</div>';
    var awardHelp = '<details class="mt-award-help"><summary>'+ (monthKey===lastCompletedMonthKey()?(state.awardEditUsed[monthKey]?'Правка победителей уже использована':'Доступна одна правка победителей'):'Архив · только просмотр')+'</summary><p>Выбор победителей доступен за последний завершённый месяц: '+escapeHtml(awardMonthLabel(lastCompletedMonthKey()))+'. После выбора всех победителей их можно сбросить и выбрать заново один раз.</p><p>Участвуют тайтлы с сохранённой оценкой или переоценкой за выбранный месяц. В номинации критерия нужен соответствующий критерий; для обложки — изображение. Сначала отметь кандидатов, затем выбери победителя.</p></details>';
    if (monthKey < lastCompletedMonthKey()) {
      var archived = AWARD_CATEGORY_KEYS.filter(function (ck) { return !!getWinner(monthKey, ck); });
      html += (winterAppearance()?'<header class="mt-award-archive">'+winterAwardCup()+'<h2>АРХИВ ПРЕМИИ</h2><span>'+escapeHtml(awardMonthLabel(monthKey))+'</span></header>':'<div class="mt-section-eyebrow">АРХИВ ПРЕМИИ</div>') +
        (archived.length ? '<div class="mt-winner-carousel">' + archived.map(function (ck) { return winnerCardHtml(ck, getWinner(monthKey, ck)); }).join('') + '</div>' :
          '<div class="mt-paper mt-empty"><div class="mt-empty-title">Победители не выбраны</div><p class="mt-feature-hint">За этот месяц нет сохранённых победителей.</p></div>');
      return html + awardHelp + '</div>';
    }

    var eligible = eligibleForMonth(monthKey);
    var availableCategories = availableCategoriesForMonth(monthKey, eligible);

    if (!availableCategories.length) {
      html +=
        '<div class="mt-paper mt-empty"><div class="mt-empty-title">Нет оценок за этот месяц</div>' +
        '<div class="mt-empty-text">Здесь появятся тайтлы, которые ты оценил или переоценил в прошлом месяце. Оценки этого месяца попадут в следующую премию.</div></div>' +
        awardHelp + "</div>";
      return html;
    }

    // The anti-award is opt-in: it never blocks the regular monthly ceremony.
    var requiredCategories = availableCategories.filter(function (ck) { return ck !== "worst"; });
    var remainingCategories=requiredCategories.filter(function(ck){return !getWinner(monthKey,ck);});
    var decidedCount=requiredCategories.length-remainingCategories.length;
    var allDecided=requiredCategories.length>0&&!remainingCategories.length;
    if(requiredCategories.length){
      html+='<section class="mt-paper mt-award-month-progress">'+winterAwardCup()+'<div><h2>Победители месяца</h2><strong>'+
        decidedCount+' / '+requiredCategories.length+'</strong></div>'+
        '<progress max="'+requiredCategories.length+'" value="'+decidedCount+'" aria-label="Назначено победителей"></progress>'+
        (remainingCategories.length?'<button type="button" class="mt-primary-btn" data-award-next="'+attrEsc(remainingCategories[0])+'">'+
          (decidedCount?'Следующая · '+escapeHtml(AWARD_LABELS[remainingCategories[0]]):'Выбрать победителей')+' →</button><details><summary>Открытые номинации</summary><ul>'+
          remainingCategories.map(function(ck){return '<li><button class="mt-ghost-btn" data-award-jump="'+attrEsc(ck)+'">'+escapeHtml(AWARD_LABELS[ck]||ck)+' ↗</button></li>';}).join('')+'</ul></details>':
          '<p>Все основные номинации закрыты</p>')+'</section>';
    }
    var optionalWorstInProgress = state.awardOptionalWorstMonth === monthKey && !getWinner(monthKey, "worst");

    if (allDecided && !optionalWorstInProgress) {
      var editConfirming = state.confirmEditWinnersMonth === monthKey;
      html +=
        '<div class="mt-winner-section-title">🏆 ПОБЕДИТЕЛИ МЕСЯЦА</div>' +
        '<div class="mt-winner-carousel">' +
        availableCategories.map(function (ck) {
          return winnerCardHtml(ck, getWinner(monthKey, ck));
        }).join("") +
        "</div>";

      if (!getWinner(monthKey, "worst")) {
        html += '<button type="button" class="mt-ghost-btn mt-award-optional-action" data-award-enable-worst="' + monthKey +
          '" style="width:100%;margin-top:12px">＋ Добавить необязательную номинацию «Худший тайтл месяца»</button>' +
          '<div class="mt-award-picker-footnote">Эту номинацию можно пропустить — остальные итоги месяца от неё не зависят.</div>';
      }

      if (canEditWinners(monthKey)) {
        html +=
          '<button class="mt-ghost-btn' + (editConfirming ? " mt-edit-winners-confirming" : "") +
          '" id="edit-winners-btn" data-month="' + monthKey + '" style="width:100%;margin-top:12px">' +
          (editConfirming
            ? "Сбросить всех победителей? Список кандидатов сохранится"
            : "Изменить итоги · 1 попытка") +
          "</button>";
        if (editConfirming) html += '<button class="mt-ghost-btn" id="cancel-edit-winners">Отмена</button>';
      } else {
        html +=
          '<div class="mt-ceremony-hint" style="text-align:center;margin-top:12px">' +
          "Правка победителей в этом месяце уже использована</div>";
      }

      html += awardHelp + "</div>";
      return html;
    }

    if (!state.awardsCategory || availableCategories.indexOf(state.awardsCategory) === -1) {
      state.awardsCategory = availableCategories.filter(function (ck) { return !getWinner(monthKey, ck); })[0] || availableCategories[0];
    }

    var categoryChips = availableCategories.map(function (ck) {
      var active = ck === state.awardsCategory;
      var decided = !!getWinner(monthKey, ck);
      return (
        '<button class="mt-category-chip' + (active ? " active" : "") + '" aria-pressed="' + active + '" data-award-category="' + escapeHtml(ck) + '">' +
         (winterAppearance()?(decided?winterIcon('check'):winterAwardSymbol(ck)):(decided ? awardIcon(ck) + " " : "")) + escapeHtml(AWARD_LABELS[ck] || ck) +
        "</button>"
      );
    }).join("");

    html += '<div class="mt-category-chip-row">' + categoryChips + "</div>";

    var ck = state.awardsCategory;
    var winner = getWinner(monthKey, ck);
    var pool = eligiblePoolForCategory(monthKey, ck, eligible);
    var candidates = candidateEntries(monthKey, ck, pool);

    if (winner) {
      // Locked — winner already chosen, nothing left to do here.
      html +=
        '<div class="mt-paper mt-award-panel">' +
        '<div class="mt-panel-title">' + escapeHtml(AWARD_LABELS[ck] || ck) + "</div>" +
        '<button class="mt-award-row" ' + awardPreviewAttrs(winner) + '>' +
        '<span class="mt-award-trophy">' + awardIcon(ck) + "</span>" +
        '<div class="mt-award-info"><div class="mt-award-title">' + escapeHtml(displayTitle(winner)) + "</div>" +
        '<div class="mt-award-sub">Победитель · открыть карточку ↗</div></div>' +
        '</button>' + (remainingCategories.length ? '<button class="mt-primary-btn" data-award-next="'+attrEsc(remainingCategories[0])+'">Следующая номинация →</button>' : '') + '</div>';
    } else if (!state.awardsCandidatesConfirmed) {
      // Step 1: build a visual shortlist. Search and filters never discard saved picks.
      var candidateIds = candidates.map(function(c){return c.manhwa.id;});
      var candidateQuery = String(state.awardCandidateQuery || "").trim().toLocaleLowerCase();
      var candidateFilter = state.awardCandidateFilter || "all";
      var pickRows = pool.map(function (p) {
        var checked = candidateIds.indexOf(p.manhwa.id) !== -1;
        var title = displayTitle(p.manhwa), haystack = title.toLocaleLowerCase();
        var hidden = (candidateQuery && haystack.indexOf(candidateQuery) === -1) ||
          (candidateFilter === "picked" && !checked) || (candidateFilter === "unpicked" && checked);
        var cover = p.manhwa.coverUrl
          ? '<img class="mt-nominee-cover" src="' + escapeHtml(p.manhwa.coverUrl) + '" alt="Обложка ' + escapeHtml(title) + '" loading="lazy" decoding="async">'
          : '<span class="mt-nominee-cover mt-nominee-cover-empty" aria-hidden="true">▧</span>';
        return '<button type="button" class="mt-nominee-row mt-nominee-card' + (checked ? " picked" : "") + '" data-toggle-candidate="' + escapeHtml(p.manhwa.id) +
          '" data-month="' + monthKey + '" data-category="' + escapeHtml(ck) + '" data-nominee-search="' + escapeHtml(haystack) +
          '" aria-pressed="' + checked + '" data-nominee-selected="' + (checked ? "true" : "false") + '"' + (hidden ? " hidden" : "") + '>' +
          cover + '<span class="mt-nominee-checkbox" aria-hidden="true">' + (checked ? "✓" : "+") + "</span>" +
          '<span class="mt-nominee-info"><span class="mt-nominee-title">' + escapeHtml(title) + "</span>" +
          '<span class="mt-nominee-meta">' + escapeHtml(typeById(p.manhwa.type).label) + (checked ? " · Выбрано" : "") + "</span></span>" +
          '<span class="mt-nominee-score" data-tone="'+winterScoreTone(isOverallScaleCategory(ck)?p.score:p.score*10)+'" style="color:' + (isOverallScaleCategory(ck) ? scoreColor(p.score) : criterionColor(p.score)) + '">' +
          (isOverallScaleCategory(ck) ? Math.round(p.score) + "/100" : p.score.toFixed(1) + "/10") + "</span></button>";
      }).join("");
      html += '<div class="mt-paper mt-award-picker">' +
        (ck === "worst" ? '<button type="button" class="mt-ghost-btn mt-award-optional-action" data-award-disable-worst="' + monthKey + '" style="width:100%;margin-bottom:14px">← Не проводить эту номинацию</button>' : '') +
        '<div class="mt-award-stepper"><span class="mt-award-step active"><b>1</b><span>Кандидаты</span></span><i></i><span class="mt-award-step"><b>2</b><span>Победитель</span></span></div>' +
        '<div class="mt-award-picker-heading"><div><div class="mt-panel-title">' + escapeHtml(AWARD_LABELS[ck] || ck) + "</div>" +
        '<div class="mt-ceremony-hint">Выбери одного или нескольких</div></div>' +
        '<div class="mt-award-selected-count"><strong>' + candidateIds.length + '</strong><span>выбрано</span></div></div>' +
        '<label class="mt-award-search-wrap"><span aria-hidden="true">⌕</span><input id="award-candidate-search" type="search" value="' + escapeHtml(state.awardCandidateQuery || "") +
        '" placeholder="Поиск по названию" autocomplete="off" aria-label="Поиск кандидатов"></label>' +
        (pool.length?'<button class="mt-ghost-btn" id="suggest-awards">'+winterIcon('star')+' Предложить кандидатов</button>':'')+
        '<div class="mt-award-candidate-filters" role="group" aria-label="Фильтр кандидатов">' +
        '<button type="button" data-award-candidate-filter="all" class="' + (candidateFilter === "all" ? "active" : "") + '">Все <span>' + pool.length + '</span></button>' +
        '<button type="button" data-award-candidate-filter="picked" class="' + (candidateFilter === "picked" ? "active" : "") + '">Выбраны <span>' + candidateIds.length + '</span></button>' +
        '<button type="button" data-award-candidate-filter="unpicked" class="' + (candidateFilter === "unpicked" ? "active" : "") + '">Не выбраны <span>' + Math.max(0, pool.length - candidateIds.length) + '</span></button></div>' +
        '<div class="mt-award-list-meta" id="award-candidate-list-meta">Показано ' + pool.length + " из " + pool.length + " тайтлов · сначала лучшие оценки</div>" +
        '<div class="mt-award-nominee-list'+(ck==='cover'?' mt-cover-ballot':'')+'">' + pickRows + '</div>' +
        '<div class="mt-award-empty-filter" id="award-candidate-empty" hidden>По этому запросу ничего не найдено. Попробуй другое название или фильтр.</div>' +
        '<button class="mt-primary-btn mt-award-continue" id="confirm-candidates-btn"' + (candidateIds.length === 0 ? " disabled" : "") +
        ' style="width:100%;margin-top:16px">К выбору победителя' + (candidateIds.length ? ' · ' + candidateIds.length : '') + ' <span>→</span></button>' +
        '<div class="mt-award-picker-footnote">Выбранные кандидаты сохраняются при переключении номинаций.</div></div>';
    } else {
      // Step 2: choose the winner from the visual shortlist, then confirm explicitly.
      var winnerQuery = String(state.awardCandidateQuery || "").trim().toLocaleLowerCase();
      var rows = candidates.map(function (c) {
        var title = displayTitle(c.manhwa), pickKey = monthKey + "|" + ck + "|" + c.manhwa.id;
        var confirming = state.confirmWinnerPick === pickKey;
        var cover = c.manhwa.coverUrl
          ? '<img class="mt-nominee-cover" src="' + escapeHtml(c.manhwa.coverUrl) + '" alt="Обложка ' + escapeHtml(title) + '" loading="lazy" decoding="async">'
          : '<span class="mt-nominee-cover mt-nominee-cover-empty" aria-hidden="true">▧</span>';
        return '<button type="button" class="mt-nominee-row mt-nominee-card mt-winner-pick-card' + (confirming ? " confirming" : "") + '" data-pick-winner="' + escapeHtml(c.manhwa.id) +
          '" data-month="' + monthKey + '" data-category="' + escapeHtml(ck) + '" data-nominee-search="' + escapeHtml(title.toLocaleLowerCase()) +
          '"' + (winnerQuery && title.toLocaleLowerCase().indexOf(winnerQuery) === -1 ? " hidden" : "") + '>' +
          cover + '<span class="mt-nominee-trophy">' + (confirming ? awardIcon(ck) : "○") + "</span>" +
          '<span class="mt-nominee-info"><span class="mt-nominee-title">' + escapeHtml(title) + "</span>" +
          '<span class="mt-nominee-meta">' + (confirming ? "Выбран для награды" : escapeHtml(typeById(c.manhwa.type).label)) + "</span></span>" +
          '<span class="mt-nominee-score" data-tone="'+winterScoreTone(isOverallScaleCategory(ck)?c.score:c.score*10)+'" style="color:' + (isOverallScaleCategory(ck) ? scoreColor(c.score) : criterionColor(c.score)) + '">' +
          (isOverallScaleCategory(ck) ? Math.round(c.score) + "/100" : c.score.toFixed(1) + "/10") + "</span></button>";
      }).join("");
      var confirmingEntry = candidates.filter(function (c) {
        return state.confirmWinnerPick === monthKey + "|" + ck + "|" + c.manhwa.id;
      })[0];
      var confirmPanel = confirmingEntry
        ? '<div class="mt-award-confirm-panel"><span class="mt-award-confirm-icon">' + awardIcon(ck) + '</span><div><strong>Подтвердить победителя?</strong><span>' + escapeHtml(displayTitle(confirmingEntry.manhwa)) + '</span></div>' +
          '<button type="button" class="mt-primary-btn" id="confirm-award-winner" data-id="' + escapeHtml(confirmingEntry.manhwa.id) + '" data-month="' + monthKey + '" data-category="' + escapeHtml(ck) + '">Подтвердить</button>' +
          '<button type="button" class="mt-ghost-btn" id="cancel-award-winner">Отмена</button></div>' : "";
      html += '<div class="mt-paper mt-award-picker">' +
        '<div class="mt-award-stepper"><span class="mt-award-step complete"><b>✓</b><span>Кандидаты · ' + candidates.length + '</span></span><i></i><span class="mt-award-step active"><b>2</b><span>Победитель</span></span></div>' +
        '<div class="mt-award-picker-heading"><div><div class="mt-panel-title">' + escapeHtml(AWARD_LABELS[ck] || ck) + "</div>" +
        '<div class="mt-ceremony-hint">Выбери один тайтл</div></div>' +
        '<div class="mt-award-selected-count"><strong>' + candidates.length + '</strong><span>в финале</span></div></div>' +
        '<label class="mt-award-search-wrap"><span aria-hidden="true">⌕</span><input id="award-candidate-search" type="search" value="' + escapeHtml(state.awardCandidateQuery || "") +
        '" placeholder="Поиск в финале" autocomplete="off" aria-label="Поиск среди финалистов"></label>' +
        '<div class="mt-award-list-meta" id="award-candidate-list-meta">Финалисты отсортированы по оценке</div>' +
        awardComparison(candidates,ck) + '<div class="mt-award-nominee-list'+(ck==='cover'?' mt-cover-ballot':'')+'">' + rows + '</div>' +
        '<div class="mt-award-empty-filter" id="award-candidate-empty"' + (candidates.length ? " hidden" : "") + '>В этой номинации пока нет выбранных кандидатов.</div>' +
        confirmPanel + '<button class="mt-ghost-btn mt-award-back" id="edit-candidates-btn" style="width:100%;margin-top:14px">← Изменить список</button></div>';
    }

    html += awardHelp + "</div>";
    return html;
  }

  /* ---------- notification center (bell): «Уведомления» + «Журнал обновлений» ---------- */
  // Chapter checks are opt-in and send only AniList IDs. The reminder history stays local.
  var NOTIF_KEY = "mt-notifications-v1";
  var NOTIF_DAY = 86400000;
  var notifState = { seen: {}, dismissed: {}, lastBackupAt: 0 };
  var notifFresh = {};
  var chapterWatch={},chapterWatchRunning=false;
  function loadNotifState() {
    try {
      var p = JSON.parse(appLocalStorage().getItem(NOTIF_KEY) || "{}");
      notifState.seen = isPlainObject(p.seen) ? p.seen : {};
      notifState.dismissed = isPlainObject(p.dismissed) ? p.dismissed : {};
      notifState.lastBackupAt = Number.isFinite(p.lastBackupAt) ? p.lastBackupAt : 0;
      chapterWatch=isPlainObject(p.chapterWatch)?p.chapterWatch:{};
    } catch (e) {}
  }
  function saveNotifState() {
    ["seen", "dismissed"].forEach(function (k) {
      var keys = Object.keys(notifState[k]);
      if (keys.length > 200) keys.sort(function (a, b) { return notifState[k][a] - notifState[k][b]; }).slice(0, keys.length - 200).forEach(function (id) { delete notifState[k][id]; });
    });
    try { appLocalStorage().setItem(NOTIF_KEY, JSON.stringify(Object.assign({},notifState,{chapterWatch:chapterWatch}))); } catch (e) {}
  }
  function notifPlural(n, forms) {
    var a = Math.abs(n) % 100, b = a % 10;
    return a > 10 && a < 20 ? forms[2] : b === 1 ? forms[0] : b > 1 && b < 5 ? forms[1] : forms[2];
  }
  function titleLastActivity(m, lastByTitle) {
    var t = Math.max(m.createdAt || 0, m.lastRatedAt || 0, m.completedAt || 0, lastByTitle[m.id] || 0);
    (m.journal || []).forEach(function (e) { if (e && Number.isFinite(e.ts) && e.ts > t) t = e.ts; });
    return t;
  }
  async function checkChapterUpdates(){
    if(!uiSettings.chapterAlerts||chapterWatchRunning||document.visibilityState==='hidden')return;
    var now=Date.now();
    var tracked=Features.continueReading(state.manhwas,state.recentOpened).filter(function(m){return Number.isSafeInteger(m.anilistId)&&m.anilistId>0;});
    var ids=Array.from(new Set(tracked.map(function(m){return m.anilistId;}))).filter(function(id){return !chapterWatch[id]||now-(chapterWatch[id].checked||0)>=NOTIF_DAY;});
    if(!ids.length)return;
    chapterWatchRunning=true;
    try{
      var response=await fetch('https://graphql.anilist.co',{
        method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},signal:AbortSignal.timeout(12000),
        body:JSON.stringify({query:'query Chapters($ids:[Int]){Page(perPage:50){media(id_in:$ids,type:MANGA){id chapters}}}',variables:{ids:ids}})
      });
      if(!response.ok)return;
      var result=await response.json(),media=result.data&&result.data.Page&&result.data.Page.media;
      if(!Array.isArray(media))return;
      media.forEach(function(row){
        if(!ids.includes(row.id))return;
        var old=chapterWatch[row.id]||{};
        var count=Number.isInteger(row.chapters)&&row.chapters>0?row.chapters:old.count||0;
        chapterWatch[row.id]={count:count,checked:now,changed:old.count&&count>old.count?now:old.changed||0};
      });
      var keys=Object.keys(chapterWatch).sort(function(a,b){return chapterWatch[b].checked-chapterWatch[a].checked;});
      keys.slice(100).forEach(function(key){delete chapterWatch[key];});
      saveNotifState();
      updateReminderBadge();
    }catch(error){}finally{chapterWatchRunning=false;}
  }
  function updateReminderBadge(){
    var bell=document.getElementById('open-changelog');
    if(!bell||!bellHasBadge()||bell.querySelector('.mt-notify-dot'))return;
    var badge=document.createElement('span');
    badge.className='mt-notify-dot';
    bell.appendChild(badge);
  }
  function buildNotifications() {
    var now = Date.now(), list = [];
    function add(n) { list.push(n); }
    var date=new Date(now),day=date.getDate();
    if(uiSettings.giftReminder&&date.getHours()>=18&&Features.winterWindow(now).active&&!state.winter.opened.includes(day)){
      add({id:'winter-reminder:'+winterDayKey(date),icon:'❄',title:'Подарок дня ждёт',text:'Открой окно '+day+' декабря.',action:'winter-day',label:'К подарку'});
    }
    if(uiSettings.chapterAlerts){
      state.manhwas.filter(function(m){return m.status==='reading';}).forEach(function(m){
        var update=chapterWatch[m.anilistId];
        if(!update||!update.changed||now-update.changed>7*NOTIF_DAY||update.count<=Features.readingProgress(m).chapter)return;
        add({id:'chapter-count:'+m.anilistId+':'+update.count,icon:'✦',title:'Обновление на AniList',text:'«'+displayTitle(m)+'» · в каталоге указано '+update.count+' глав.',action:'title',arg:m.id,label:'Открыть тайтл'});
      });
    }
    if (!state.manhwas.length) {
      add({ id: "welcome", icon: "✦", title: "Добро пожаловать", text: "Добавь первый тайтл — здесь появятся напоминания о черновиках, итогах месяца и забытых историях.", action: "add", label: "Добавить тайтл" });
      return list.filter(function (n) { return !notifState.dismissed[n.id]; });
    }
    // 0. Goals finished recently (the reward unlock time is the finish time)
    var gsn = goalState();
    Features.goalOptions.map(function (o) { return { o: o, ts: state.unlockedAchievements['goal_reward_' + o.id] }; })
      .filter(function (x) { return Number.isFinite(x.ts) && now - x.ts < 14 * NOTIF_DAY; })
      .sort(function (a, b) { return b.ts - a.ts; }).slice(0, 3)
      .forEach(function (x) {
        add({ id: "goaldone:" + x.o.id, icon: "🎯", title: "Цель выполнена", text: "Ты выполнил цель «" + x.o.name + "». Награда: +" + x.o.reward + " XP и " + x.o.reward + " монет." + (gsn.free > 0 && gsn.left.length ? " Освободилось место — выбери новую цель." : ""), action: "goals", label: gsn.free > 0 && gsn.left.length ? "Выбрать новую цель" : "К целям" });
      });
    state.manhwas.forEach(function (m) {
      var d = chapterDrafts[m.id];
      if (d && isPlainObject(d)) {
        var num = d.chapter != null && d.chapter !== "" ? d.chapter : d.number;
        add({ id: "chdraft:" + m.id, icon: "✎", title: "Незаконченная запись главы", text: "У «" + displayTitle(m) + "» есть черновик" + (num ? " главы " + num : " записи") + ". Он ждёт сохранения.", action: "title-journal", arg: m.id, label: "Продолжить" });
      }
    });
    Object.keys(state.ratingDrafts || {}).forEach(function (id) {
      var m = findManhwa(id);
      if (m && state.ratingDrafts[id]) add({ id: "ratedraft:" + id, icon: "★", title: "Оценка не сохранена", text: "Черновик оценки «" + displayTitle(m) + "» лежит на этом устройстве. Вернись и нажми «Готово».", action: "title", arg: id, label: "Открыть тайтл" });
    });
    try {
      var mk = lastCompletedMonthKey();
      if (eligibleForMonth(mk).length && AWARD_CATEGORY_KEYS.some(function (ck) { return !getWinner(mk, ck) && eligiblePoolForCategory(mk, ck).length; })) {
        add({ id: "awards:" + mk, icon: "🏆", title: "Итоги месяца ждут", text: "Итоги " + monthLabel(mk) + " готовы: выбери победителей. Выбранную награду потом уже не изменить, так что не торопись.", action: "awards", arg: mk, label: "К премии" });
      }
    } catch (e) {}
    var unrated = state.manhwas.filter(function (m) { return m.status === "done" && !m.rated; });
    if (unrated.length) {
      unrated.sort(function (a, b) { return (b.completedAt || 0) - (a.completedAt || 0); });
      add({ id: "unrated:" + unrated[0].id, icon: "☆", title: "Завершено без оценки", text: "«" + displayTitle(unrated[0]) + "»" + (unrated.length > 1 ? " и ещё " + (unrated.length - 1) : "") + " — оцени, пока впечатления свежие.", action: "title", arg: unrated[0].id, label: "Оценить" });
    }
    var lastByTitle = {};
    (state.activityLog || []).forEach(function (e) { if (e && e.manhwaId && Number.isFinite(e.ts) && e.ts > (lastByTitle[e.manhwaId] || 0)) lastByTitle[e.manhwaId] = e.ts; });
    var stalled = state.manhwas.filter(function (m) { return m.status === "reading"; }).map(function (m) { return { m: m, t: titleLastActivity(m, lastByTitle) }; })
      .filter(function (x) { return x.t && now - x.t >= 21 * NOTIF_DAY; }).sort(function (a, b) { return a.t - b.t; });
    if (stalled.length) {
      var days = Math.floor((now - stalled[0].t) / NOTIF_DAY);
      add({ id: "stalled:" + stalled[0].m.id + ":" + Math.floor(stalled[0].t / NOTIF_DAY), icon: "☾", title: "Пора вернуться к чтению", text: "«" + displayTitle(stalled[0].m) + "» без новых глав уже " + days + " " + notifPlural(days, ["день", "дня", "дней"]) + (stalled.length > 1 ? ". Ещё " + (stalled.length - 1) + " в таком же положении." : "."), action: "title", arg: stalled[0].m.id, label: "Открыть тайтл" });
    }
    try {
      var metrics = achievementMetrics(), best = null;
      ACHIEVEMENTS.forEach(function (a) {
        var pr = achievementProgress(a, metrics);
        if (pr.unlocked || !pr.measured || pr.fraction < 0.8 || pr.fraction >= 1) return;
        if (!best || pr.fraction > best.p.fraction) best = { a: a, p: pr };
      });
      if (best) add({ id: "ach:" + best.a.id, icon: best.a.icon || "✦", title: "Почти получено", text: "«" + best.a.name + "»: " + best.p.current + " из " + best.p.target + ".", action: "achievements", label: "К достижениям" });
    } catch (e) {}
    if (state.manhwas.length >= 3 && (!notifState.lastBackupAt || now - notifState.lastBackupAt > 30 * NOTIF_DAY)) {
      var ago = notifState.lastBackupAt ? Math.floor((now - notifState.lastBackupAt) / NOTIF_DAY) : 0;
      add({ id: "backup:" + monthKeyOf(now), icon: "⭳", title: "Сохрани резервную копию", text: (ago ? "Последний файл был " + ago + " " + notifPlural(ago, ["день", "дня", "дней"]) + " назад. " : "Файл с копией ещё не сохраняли. ") + "Он защитит оценки при очистке браузера.", action: "settings", label: "Открыть настройки" });
    }
    return list.filter(function (n) { return !notifState.dismissed[n.id]; });
  }
  function unseenNotificationCount() {
    return buildNotifications().filter(function (n) { return !notifState.seen[n.id]; }).length;
  }
  function hasUnseenChangelog() { return CURRENT_CHANGELOG_VERSION !== state.changelogSeenVersion; }
  function bellHasBadge() { return hasUnseenChangelog() || unseenNotificationCount() > 0; }
  function markChangelogSeen() {
    if (hasUnseenChangelog()) {
      state.changelogSeenVersion = CHANGELOG[0].version;
      persistChangelogSeen(CHANGELOG[0].version);
    }
  }
  function markNotificationsSeen() {
    var now = Date.now(), changed = false;
    buildNotifications().forEach(function (n) { if (!notifState.seen[n.id]) { notifState.seen[n.id] = now; changed = true; } });
    if (changed) saveNotifState();
  }

  function renderNotificationCards() {
    var items = buildNotifications();
    if (!items.length) {
      return '<div class="mt-paper mt-notif-empty"><strong>Пока всё спокойно</strong><p>Когда появятся черновики, итоги месяца или забытые истории — напоминания будут здесь.</p></div>';
    }
    return items.map(function (n) {
      var fresh = !!notifFresh[n.id];
      return '<article class="mt-paper mt-notif-card' + (fresh ? ' is-new' : '') + '" data-notif-id="' + escapeHtml(n.id) + '">' +
        '<div class="mt-notif-head"><span class="mt-notif-icon" aria-hidden="true">' + escapeHtml(n.icon) + '</span>' +
        '<div class="mt-notif-body"><div class="mt-notif-title">' + escapeHtml(n.title) + (fresh ? ' <span class="mt-notif-new">новое</span>' : '') + '</div>' +
        '<p class="mt-notif-text">' + escapeHtml(n.text) + '</p></div></div>' +
        '<div class="mt-notif-actions"><button class="mt-primary-btn" data-notif-go="' + escapeHtml(n.action) + '" data-notif-arg="' + escapeHtml(n.arg || "") + '">' + escapeHtml(n.label) + '</button>' +
        '<button class="mt-ghost-btn" data-notif-dismiss="' + escapeHtml(n.id) + '">Скрыть</button></div></article>';
    }).join("");
  }

  function renderChangelog() {
    var tab = state.notifTab === "changelog" ? "changelog" : "notifications";
    var freshCount = Object.keys(notifFresh).length;
    var tabs = [["notifications", "Уведомления", freshCount > 0], ["changelog", "Журнал обновлений", false]].map(function (t) {
      return '<button data-notif-tab="' + t[0] + '" aria-pressed="' + (tab === t[0]) + '">' + t[1] + (t[2] ? '<i class="mt-tab-dot" aria-label="есть новые"></i>' : '') + '</button>';
    }).join("");
    return (
      '<div class="mt-detail-head">' +
      '<button class="mt-icon-btn on-dark" id="changelog-back-btn" aria-label="Назад">←</button>' +
      '<h1 class="mt-detail-title">'+(tab==='changelog'&&winterAppearance()?'Журнал обновлений':'Уведомления')+'</h1>' +
      "</div>" +
      '<div class="mt-list'+(tab==='changelog'?' mt-changelog-page':'')+'"><nav class="mt-detail-nav mt-notif-tabs" aria-label="Разделы уведомлений">' + tabs + '</nav>' +
      (tab === "changelog" ? renderChangelogList() : renderNotificationCards()) + "</div>"
    );
  }

  var changelogQuery='',changelogTopic='all';
  var CHANGELOG_TOPICS=[
    ['all','Все'],['journal','Дневник',/дневник|оценк[аиу] глав|глав[аеуы] в|перечитыван|запис[ьи] глав/],
    ['awards','Премия',/преми[яиюей]|номинац|победител|тайтл года/],
    ['style','Оформление',/оформлен|украшен|дизайн|палитр|интерфейс|типограф|отступ/],
    ['event','События',/зимн|новогод|хэллоуин|адвент|ивент|сезонн|снежин/],
    ['fix','Исправления',/исправ|почин|ошибк|сбой|надёж/]
  ];
  function renderChangelogEntries() {
    var topic=CHANGELOG_TOPICS.find(function(item){return item[0]===changelogTopic;});
    var query=changelogQuery.trim().toLocaleLowerCase('ru').replace(/ё/g,'е');
    var matches=CHANGELOG.filter(function(entry){
      var copy=[entry.title].concat(entry.items).join(' ').toLocaleLowerCase('ru');
      var inTopic=!topic||topic[0]==='all'||(topic[0]==='fix'&&entry.type==='fix')||topic[2].test(copy);
      return inTopic&&(!query||('v'+entry.version+' '+copy.replace(/ё/g,'е')).includes(query));
    });
    if(!matches.length)return '<p class="mt-changelog-empty" role="status">Подходящих записей нет.</p>';
    return matches.map(function (entry) {
      var meta = changelogTypeMeta(entry.type);
      var items = entry.items.map(function (it) {
        return '<li>' + escapeHtml(it) + "</li>";
      }).join("");
      return (
        '<article class="mt-paper mt-changelog-entry">' +
        '<div class="mt-changelog-entry-head">' +
        '<span class="mt-changelog-badge" style="background:' + meta.color + '18;color:' + meta.color +
        ";border-color:" + meta.color + '">' + meta.label + "</span>" +
        '<span class="mt-changelog-version">v' + escapeHtml(entry.version) + "</span>" +
        "</div>" +
        '<div class="mt-changelog-title">' + escapeHtml(entry.title) + "</div>" +
        '<ul class="mt-changelog-list">' + items + "</ul>" +
        "</article>"
      );
    }).join("");

  }
  function renderChangelogList(){
    if(!CHANGELOG.length)return '';
    var latest=CHANGELOG[0];
    var expanded=!!changelogQuery||changelogTopic!=='all';
    return '<section class="mt-update-current" aria-labelledby="update-current-title"><div class="mt-update-current-copy">'+
      '<span class="mt-update-current-label">Последняя запись</span><h2 id="update-current-title">'+escapeHtml(latest.title)+'</h2></div>'+
      '<strong class="mt-update-current-version">v'+escapeHtml(latest.version)+'</strong></section>'+
      '<button class="mt-ghost-btn" id="changelog-toggle" type="button" aria-expanded="'+expanded+'" aria-controls="changelog-tools">'+
      ICON_SEARCH+'<span>'+(expanded?'Свернуть поиск':'Поиск')+'</span></button>'+
      '<section id="changelog-tools" class="mt-changelog-controls"'+(expanded?'':' hidden')+'><label for="changelog-search">Поиск по журналу</label>'+
      '<input class="mt-input" id="changelog-search" type="search" maxlength="70" placeholder="Например, дневник или v124" value="'+escapeHtml(changelogQuery)+'">'+
      '<div role="group" aria-label="Темы журнала">'+CHANGELOG_TOPICS.map(function(item){
        return '<button type="button" class="mt-ghost-btn" data-changelog-topic="'+item[0]+'" aria-pressed="'+(changelogTopic===item[0])+'">'+item[1]+'</button>';
      }).join('')+'</div></section><div id="changelog-results"'+(winterAppearance()?' class="mt-update-timeline"':'')+'>'+renderChangelogEntries()+'</div>';
  }

  function libraryTitleCount(count){
    var tens=count%100,ones=count%10;
    var label=tens>=11&&tens<=14?'тайтлов':ones===1?'тайтл':ones>=2&&ones<=4?'тайтла':'тайтлов';
    return count.toLocaleString('ru-RU')+' '+label;
  }

  function libraryLayoutButton(){
    var label=usability.list?'Показать обложки':'Показать списком';
    var icon=usability.list?'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z':'M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11';
    return '<button type="button" class="mt-icon-btn mt-layout-toggle" id="library-layout" aria-label="'+label+'" title="'+label+'">'+winterNavIcon(icon)+'</button>';
  }
  function librarySearchPanel(parts,list,winter){
    var closeId=winter?'library-search-close':'toggle-search';
    return '<section class="mt-library-controls mt-library-inline-search" id="library-inline-search" aria-label="Поиск и сортировка"'+(state.showSearch?'':' hidden')+'>'+
      (state.showSearch?'<div class="mt-search-head"><h2>Поиск</h2><span role="status">Найдено: '+list.length+'</span>'+
        '<button type="button" id="'+closeId+'" aria-label="Свернуть поиск">'+winterNavIcon('M6 6l12 12M6 18 18 6')+'</button></div>'+
        parts.search+'<div class="mt-library-search-actions">'+
        '<details class="mt-sort-picker"'+(libraryUI.sortOpen?' open':'')+'><summary>'+winterNavIcon('M4 6h16M4 12h11M4 18h6')+
        '<span>'+escapeHtml(parts.current)+'</span>'+winterNavIcon('M6 9l6 6 6-6')+'</summary>'+
        '<div class="mt-sort-group" role="group" aria-label="Сортировка">'+parts.sorts+'</div></details>'+
        parts.genreAction+renderLibraryTools(list,true)+'</div>'+parts.genres:'')+'</section>';
  }
  function renderWinterLibraryHeader(parts,list){
    var widget=renderWinterLibraryEvent();
    return '<header class="mt-header mt-winter-library-header"><div class="mt-winter-page-head"><h1>Библиотека</h1><span class="mt-winter-chip mt-library-count" aria-label="В библиотеке '+libraryTitleCount(state.manhwas.length)+'">'+libraryTitleCount(state.manhwas.length)+'</span>'+libraryLayoutButton()+'</div>'+
      '<div class="mt-library-status-strip" role="group" aria-label="Статус тайтла">'+parts.filters+'</div>'+
      '<div class="mt-winter-library-actions'+(widget?' has-winter-widget':'')+'">'+widget+
      '<button class="mt-ghost-btn mt-library-action" type="button" id="toggle-search" aria-expanded="'+state.showSearch+'" aria-controls="library-inline-search">'+ICON_SEARCH+' <span>Поиск</span></button>'+
      '<button class="mt-primary-btn mt-library-action" type="button" id="start-add-manhwa">'+winterNavIcon('M12 5v14M5 12h14')+' <span>Добавить</span></button></div>'+
      librarySearchPanel(parts,list,true)+'</header>';
  }

  function renderHeader(list) {
    var winter=winterAppearance();
    var sorts = winter||state.showSearch ? [['recent','Новые'],['rating','По оценке'],['title','А–Я'],['favorite','Избранное'],['completed','Завершение'],['progress','Прогресс']] :
      [["recent", "новые"], ["completed", "завершено"], ["rating", "оценка"], ["title", "А-Я"]];
    var btns = sorts.map(function (s) {
      var active = state.sortMode === s[0];
      return (
        '<button class="mt-sort-btn' + (active ? " active" : "") + '" data-sort="' + s[0] + '" aria-pressed="'+active+'">' +
        s[1] + "</button>"
      );
    }).join("");

    var filterBtns = STATUSES.map(function (f) {
      var active = state.filterStatus === f.id;
      if(winter)return '<button type="button" class="mt-filter-chip" data-filter="'+f.id+'" aria-pressed="'+active+'">'+f.label+'</button>';
      return (
        '<button class="mt-filter-chip' + (active ? " active" : "") + '" data-filter="' + f.id +
        '" style="' + (active ?
          "background:" + f.color + ";color:#0E0E10;border-color:" + f.color :
          "border-color:" + f.color + "45;color:" + f.color) + '">' + f.label + "</button>"
      );
    }).join("");

    var query = state.searchQuery || "";
    var clearBtn = '<button class="mt-search-clear" id="search-clear-btn" aria-label="Очистить поиск"'+(query?'':' style="display:none"')+'>✕</button>';

    var genreList = allGenresSorted();
    var genreToggleLabel = "Жанры" + (state.filterGenre !== "all" ? ": " + state.filterGenre : "");
    var genrePanel = "";
    if (genreList.length > 0 && state.showGenreFilter && state.showSearch) {
      var genreChips = [{ id: "all", label: "Все жанры" }]
        .concat(genreList.map(function (g) { return { id: g, label: g }; }))
        .map(function (g) {
          var active = state.filterGenre === g.id;
          return (
            '<button class="mt-genre-filter-chip' + (active ? " active" : "") + '" data-genre-filter="' +
            escapeHtml(g.id) + '" aria-pressed="'+active+'">' + escapeHtml(g.label) + "</button>"
          );
        }).join("");
      genrePanel = '<div class="mt-genre-filter-row">' + genreChips + "</div>";
    }

    var hasUnseen = bellHasBadge();
    var searchPanel = state.showSearch
      ? '<div class="mt-search-wrap">'+ICON_SEARCH +
        '<input class="mt-input mt-search-input" id="search-input" enterkeyhint="search" autocomplete="off" placeholder="Название, жанр или автор" value="' +
        escapeHtml(query) + '" aria-label="Поиск по названию, жанру или автору" />' + clearBtn +
        "</div>"
      : "";

    var genreAction = genreList.length && state.showSearch
      ? '<button class="mt-genre-toggle-chip' + (state.showGenreFilter ? " active" : "") +
        '" id="genre-filter-toggle" type="button" aria-expanded="'+state.showGenreFilter+'">' + escapeHtml(genreToggleLabel) + "</button>"
      : "";
    var parts={sorts:btns,filters:filterBtns,search:searchPanel,genres:genrePanel,genreAction:genreAction,
      current:(sorts.find(function(item){return item[0]===state.sortMode;})||sorts[0])[1]};
    if(winter)return renderWinterLibraryHeader(parts,list);

    var heading = (
      '<div class="mt-header">' +
      (halloweenAppearance() ? '' : '<div class="mt-title-row">' +
      '<div class="mt-brand"><img class="mt-brand-mark" src="icons/mark.svg" alt="" /><div><div class="mt-title">AM TRACKER</div><div class="mt-brand-caption">Твой дневник историй</div></div></div>' +
      '<div class="mt-title-actions"><button class="mt-icon-round" id="open-changelog" aria-label="Уведомления и журнал обновлений">' + ICON_BELL +
      (hasUnseen ? '<span class="mt-notify-dot"></span>' : "") + "</button>" +
      '<button class="mt-icon-round" id="season-settings-open" aria-label="Настройки" title="Настройки"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 3-.5 2-2 1.2-2-.6-2 3.4 1.5 1.4v3.2L2.5 15l2 3.4 2-.6 2 1.2.5 2h6l.5-2 2-1.2 2 .6 2-3.4-1.5-1.4v-3.2L21.5 9l-2-3.4-2 .6-2-1.2L15 3Z"/><circle cx="12" cy="12" r="3"/></svg></button></div>' +
      "</div>") +
      '<div class="mt-library-intro mt-library-intro-compact">' +
      '<div class="mt-library-stats"><span><strong>' + state.manhwas.length + '</strong> в коллекции</span><span><strong>' +
      state.manhwas.filter(function (m) { return m.status === "reading"; }).length + '</strong> читаю</span><span><strong>' +
      state.manhwas.filter(function (m) { return ratedScore(m) !== null; }).length + '</strong> оценено</span></div></div></div>'
    );

    if(state.showSearch)return heading+'<div class="mt-library-controls">'+librarySearchPanel(parts,list,false)+
      '<div class="mt-filter-row">'+filterBtns+'</div></div>';
    return heading+(
      '<div class="mt-library-controls">' +
      '<span class="mt-library-sort-label" id="library-sort-label">Сортировка</span>' +
      '<div class="mt-subrow">' +
      '<div class="mt-subrow-actions">' +
      '<div class="mt-sort-group" role="group" aria-labelledby="library-sort-label">' + btns + "</div>" +
      '<div class="mt-library-utility">' +
      '<button class="mt-icon-round mt-icon-round-sm' + (state.showSearch ? " active" : "") +
      '" id="toggle-search" aria-label="Поиск">' + ICON_SEARCH + "</button>" + renderLibraryTools(sortedManhwas(),true) + '</div>' +
      "</div></div>" +
      searchPanel +
      '<div class="mt-filter-row">' + filterBtns + genreAction + "</div>" +
      genrePanel + "</div>"
    );
  }

  function renderErrorBanner() {
    if (!state.error) return "";
    return '<div class="mt-error">' + escapeHtml(state.error) + "</div>";
  }

  function libraryFiltersHtml() {
    var filters=[];
    if(state.searchQuery.trim()&&!state.showSearch)filters.push(['search','Поиск: '+state.searchQuery.trim()]);
    if(state.filterStatus!=='all'&&!winterAppearance())filters.push(['status',statusById(state.filterStatus).label]);
    if(state.filterGenre!=='all')filters.push(['genre',state.filterGenre]);
    if(state.sortMode==='favorite'&&!state.showSearch)filters.push(['favorite','Избранное']);
    var collection=libraryData().collections.find(function(c){return c.id===libraryUI.collection;});
    if(collection)filters.push(['collection',collection.name]);
    return filters.length?'<div class="mt-active-filters" aria-label="Активные фильтры">'+filters.map(function(f){return '<button class="mt-ghost-btn" data-library-clear="'+f[0]+'" aria-label="Убрать фильтр: '+escapeHtml(f[1])+'">'+escapeHtml(f[1])+' ×</button>';}).join('')+'<button class="mt-ghost-btn" data-library-clear="all">Сбросить всё</button></div>':'';
  }

  function winterDays(n){
    return n+' '+notifPlural(n,['день','дня','дней']);
  }
  function winterFlakeLabel(n){
    return n.toLocaleString('ru-RU')+' '+notifPlural(n,['снежинка','снежинки','снежинок']);
  }
  function renderWinterLibraryEvent(){
    var now=Date.now(),season=Features.winterWindow(now);
    if(uiSettings.hideWinterWidget||(!season.active&&!season.upcoming))return '';
    var day=season.active?new Date(now).getDate():0;
    var reward=season.active&&Features.adventRewards.some(function(r){return r.day===day;});
    var gift=!!(reward&&!state.winter.opened.includes(day));
    var days=season.active?0:Math.max(1,Math.ceil((season.start-now)/86400000));
    var streak=Math.max(0,Number(state.winter.streak)||0);
    var flakes=Math.max(0,Number(state.winter.flakes)||0);
    var status=season.active?(gift?'Подарок дня ждёт':reward?'Подарок дня забран':'Зимнее событие активно'):'Старт через '+winterDays(days);
    var detail=season.active?'Адвент · день '+day+' из '+Features.adventRewards.length:'Готовься к зимнему событию';
    var label='Зимняя сказка. '+status+'. '+detail+'. '+winterFlakeLabel(flakes)+'. Серия активности: '+winterDays(streak)+'.';
    return '<button type="button" class="mt-winter-library-event'+(gift?' has-daily-gift':'')+'" data-winter-go aria-label="'+attrEsc(label)+'">'+
      '<span class="mt-library-widget-copy">'+
        '<strong>Зимняя сказка</strong>'+
        '<small class="mt-library-widget-status">'+(gift?winterIcon('gift')+' ':season.active?'✓ ':'❄ ')+status+'</small>'+
        '<span class="mt-library-widget-detail">'+detail+'</span>'+
        '<span class="mt-library-widget-stats"><span>'+winterIcon('snow')+' '+flakes.toLocaleString('ru-RU')+'</span><b aria-hidden="true">·</b><span>Серия '+winterDays(streak)+'</span></span>'+
      '</span>'+
      '<span class="mt-winter-snowglobe" aria-hidden="true"><img src="assets/winter-globe.svg" alt=""></span>'+
      '<span class="mt-library-widget-arrow">'+winterNavIcon('M6 18 18 6M9 6h9v9')+'</span>'+
    '</button>';
  }
  function renderWinterWidget(){
    var now=Date.now(),w=Features.winterWindow(now);
    if(uiSettings.hideWinterWidget||(!w.active&&!w.upcoming))return '';
    var day=w.active?new Date(now).getDate():0,reward=Features.adventRewards.find(function(r){return r.day===day;});
    var todayAvailable=!!(reward&&!state.winter.opened.includes(day)),days=w.active?Math.max(0,Math.ceil((w.end-now)/86400000)):Math.max(1,Math.ceil((w.start-now)/86400000));
    return '<details class="mt-winter-widget"><summary><span>❄ Зимняя сказка<small>'+winterFlakeLabel(state.winter.flakes||0)+'</small></span><span>Серия '+winterDays(state.winter.streak||0)+'<small>'+(w.active?'До конца ':'Старт через ')+winterDays(days)+'</small></span></summary><div class="mt-winter-widget-body"><span>🧊 Заморозки: '+(state.winter.freezes||0)+'/3</span>'+(todayAvailable?'<button class="mt-ghost-btn" data-winter-open-today>🎁 Открыть ячейку '+day+'</button>':'<span>'+(w.active?'Сегодняшняя ячейка уже открыта':'Календарь откроется 1 декабря')+'</span>')+'<button class="mt-ghost-btn" data-winter-go>Открыть событие →</button></div></details>';
  }
  function addSheetMarkup(){
    var typeBtns = TYPES.map(function (t) {
      var active = state.pendingType === t.id;
      return (
        '<button type="button" class="mt-type-choice" data-pick-type="'+t.id+'" aria-pressed="'+active+'">'+t.label+'</button>'
      );
    }).join("");
    return '<dialog id="library-add-sheet" class="mt-design-sheet" aria-labelledby="library-add-title">'+
      '<header class="mt-add-head"><div><small>Моя библиотека</small><h2 id="library-add-title">Добавить тайтл</h2></div>'+
      '<button type="button" id="cancel-add-manhwa" aria-label="Закрыть">'+winterNavIcon('M6 6l12 12M6 18 18 6')+'</button></header>'+
      '<div class="mt-add-fields"><div class="mt-add-book">'+
      '<button type="button" id="add-cover-toggle" aria-expanded="false" aria-controls="add-cover-fields" aria-label="Обложка по ссылке">'+
      coverArtPlaceholder({title:'AM Tracker'})+'<img id="add-preview" alt="" referrerpolicy="no-referrer" hidden>'+
      '<span class="mt-add-caption">'+winterNavIcon('M12 5v14M5 12h14')+'Обложка</span></button>'+
      '<div class="mt-add-main"><label for="new-title-input">Название</label>'+
      '<input class="mt-input" id="new-title-input" autofocus enterkeyhint="done" autocomplete="off" placeholder="Например, Башня Бога" required value="'+escapeHtml(state.pendingTitleDraft)+'">'+
      '<div class="mt-add-discovery"><button type="button" id="anilist-search-btn" aria-label="Найти на AniList">'+ICON_SEARCH+'<span>AniList</span></button>'+
      '<button type="button" data-library-catalog>Каталог '+winterNavIcon('M4 12h16m-6-6 6 6-6 6')+'</button></div></div></div>'+
      '<div id="add-cover-fields" hidden><label for="new-cover-input">Ссылка на обложку</label>'+
      '<input class="mt-input" id="new-cover-input" inputmode="url" autocomplete="off" placeholder="https://…" value="'+escapeHtml(state.pendingCoverDraft)+'"></div>'+
      '<div role="status" id="add-preview-error" hidden>Не удалось загрузить обложку. Проверь ссылку.</div>'+
      '<div id="add-search-results" aria-live="polite"></div>'+
      '<div class="mt-add-label" id="add-type-label">Тип тайтла</div><div class="mt-type-row" role="group" aria-labelledby="add-type-label">'+typeBtns+'</div></div>'+
      '<footer><button type="button" id="confirm-add-manhwa">Добавить</button>'+
      '<button type="button" id="add-and-rate">'+winterNavIcon('M12 2l3 6.4 7 1-5 5 .9 7-5.9-3.3L6 21.4l1-7-5-5 7-1Z')+'Добавить и оценить</button></footer></dialog>';
  }

  function renderAddResults(){
    var appliedBits=[];
    if (state.pendingCoverDraft) appliedBits.push("обложка");
    if (state.pendingGenresDraft.length) appliedBits.push(state.pendingGenresDraft.length+' '+notifPlural(state.pendingGenresDraft.length,['жанр','жанра','жанров']));
    if (state.pendingAltTitlesDraft && state.pendingAltTitlesDraft.en) appliedBits.push("англ. название");
    if (state.pendingAltTitlesDraft && state.pendingAltTitlesDraft.ko) appliedBits.push("кор. название");
    if (state.pendingAltTitlesDraft && state.pendingAltTitlesDraft.ja) appliedBits.push("яп. название");
    return (state.aniListError?'<div class="mt-anilist-error" role="alert">'+escapeHtml(state.aniListError)+'</div>':'')+
        (state.aniListResults&&state.aniListPickedIndex===null?renderAniListResults():'')+
        (state.aniListPickedIndex!=null?'<div class="mt-anilist-applied">✓ AniList · '+escapeHtml(appliedBits.join(', ')||'Тайтл выбран')+'<button type="button" id="add-unpick">Заменить</button></div>':'');
  }

  // Keep the modal outside #app. Library updates must not replace the input or restart the keyboard.
  var closeAddSheet=null;
  function openAddSheet(){
    if(closeAddSheet)return;
    state.addingManhwa=true;
    state.pendingTitleDraft='';
    state.pendingCoverDraft='';
    state.pendingType='manhwa';
    state.pendingGenresDraft=[];
    state.pendingAltTitlesDraft=null;
    state.aniListPickedIndex=null;
    state.aniListResults=null;
    state.aniListError=null;
    document.body.insertAdjacentHTML('beforeend',addSheetMarkup());
    var sheet=document.getElementById('library-add-sheet');
    var title=sheet.querySelector('#new-title-input'),cover=sheet.querySelector('#new-cover-input');
    var preview=sheet.querySelector('#add-preview'),warning=sheet.querySelector('#add-preview-error');
    var toggle=sheet.querySelector('#add-cover-toggle'),fields=sheet.querySelector('#add-cover-fields');
    var results=sheet.querySelector('#add-search-results'),search=sheet.querySelector('#anilist-search-btn');
    var request=null,previewTimer,original=null,submitting=false;

    function stopSearch(){
      if(request){clearTimeout(request.timer);request.abort();request=null;}
      search.disabled=false;
      search.querySelector('span').textContent='AniList';
      results.removeAttribute('aria-busy');
    }
    function dispose(){
      if(!sheet.isConnected)return;
      stopSearch();
      clearTimeout(previewTimer);
      state.addingManhwa=false;
      state.pendingTitleDraft=state.pendingCoverDraft='';
      state.pendingGenresDraft=[];
      state.pendingAltTitlesDraft=state.aniListPickedIndex=state.aniListResults=state.aniListError=null;
      closeAddSheet=null;
      sheet.close();
      sheet.remove();
    }
    closeAddSheet=dispose;
    function cancel(){
      if(!confirmDiscardTitleDraft())return false;
      dispose();
      return true;
    }
    sheet.querySelector('#cancel-add-manhwa').onclick=cancel;
    sheet.oncancel=function(e){e.preventDefault();cancel();};
    sheet.onclick=function(e){
      if(e.target!==sheet)return;
      var rect=sheet.getBoundingClientRect();
      if(e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)cancel();
    };
    sheet.querySelector('[data-library-catalog]').onclick=function(){
      if(cancel())document.querySelector('.mt-tabbar [data-tab="catalog"]').click();
    };
    function chooseType(type){
      state.pendingType=type;
      sheet.querySelectorAll('[data-pick-type]').forEach(function(btn){
        btn.setAttribute('aria-pressed',String(btn.dataset.pickType===type));
      });
    }
    sheet.querySelectorAll('[data-pick-type]').forEach(function(btn){
      btn.onclick=function(){chooseType(btn.dataset.pickType);};
    });

    function updatePreview(){
      clearTimeout(previewTimer);
      var url=cover.value.trim();
      if(url && preview.getAttribute('src')===url && preview.naturalWidth){preview.hidden=false;return;}
      preview.hidden=warning.hidden=true;
      preview.removeAttribute('src');
      if(!url)return;
      try{
        if(!['https:','http:'].includes(new URL(url).protocol))throw new Error();
      }catch(e){warning.hidden=false;return;}
      preview.src=url;
    }
    preview.onload=function(){if(preview.getAttribute('src')===cover.value.trim())preview.hidden=false;};
    preview.onerror=function(){warning.hidden=preview.getAttribute('src')!==cover.value.trim();};
    cover.oninput=function(){
      state.pendingCoverDraft=cover.value;
      preview.hidden=warning.hidden=true;
      clearTimeout(previewTimer);
      previewTimer=setTimeout(updatePreview,250);
    };
    cover.onchange=updatePreview;
    toggle.onclick=function(){
      fields.hidden=!fields.hidden;
      toggle.setAttribute('aria-expanded',String(!fields.hidden));
      if(!fields.hidden){cover.focus({preventScroll:true});cover.scrollIntoView({block:'nearest'});}
    };
    function clearPick(){
      if(!original)return;
      if(cover.value===original.imported){
        state.pendingCoverDraft=cover.value=original.cover;
        updatePreview();
      }
      if(state.pendingType===original.mappedType)chooseType(original.type);
      state.aniListPickedIndex=null;
      state.pendingGenresDraft=[];
      state.pendingAltTitlesDraft=null;
      original=null;
    }
    function validTitle(){
      if(title.value.trim())return true;
      state.pendingTitleDraft=title.value='';
      title.focus({preventScroll:true});
      title.reportValidity();
      return false;
    }
    title.oninput=function(){
      state.pendingTitleDraft=title.value;
      // A chosen title may be renamed locally. Unchosen results belong to the old query.
      if(!original && (request||state.aniListResults||state.aniListError)){
        stopSearch();
        state.aniListResults=state.aniListError=null;
        results.replaceChildren();
      }
    };
    search.onclick=async function(){
      if(request||!validTitle())return;
      clearPick();
      var controller=request=new AbortController();
      controller.timer=setTimeout(function(){controller.abort();},12000);
      search.disabled=true;
      search.querySelector('span').textContent='Ищу…';
      state.aniListResults=state.aniListError=null;
      results.replaceChildren();
      results.setAttribute('aria-busy','true');
      try{
        var matches=await fetchAniList(title.value.trim(),controller.signal);
        if(request!==controller)return;
        state.aniListResults=matches;
      }catch(err){
        if(request!==controller)return;
        state.aniListError=controller.signal.aborted?'AniList долго не отвечает. Повтори поиск или добавь тайтл вручную.':
          (err instanceof TypeError?'Нет связи с AniList. Проверь интернет или добавь тайтл вручную.':err.message);
      }
      stopSearch();
      results.innerHTML=renderAddResults();
    };
    results.onclick=function(e){
      if(e.target.closest('#add-unpick')){
        clearPick();
        results.innerHTML=renderAddResults();
        return;
      }
      var row=e.target.closest('[data-anilist-pick]');
      if(!row||!state.aniListResults)return;
      var index=Number(row.dataset.anilistPick),media=state.aniListResults[index];
      if(!media)return;
      var type=typeFromCountryOfOrigin(media.countryOfOrigin);
      var image=media.coverImage && media.coverImage.large;
      original={cover:cover.value,type:state.pendingType,imported:image,mappedType:type};
      state.aniListPickedIndex=index;
      if(image){state.pendingCoverDraft=cover.value=image;updatePreview();}
      if(type)chooseType(type);
      state.pendingGenresDraft=(media.genres||[]).map(translateAniListGenre);
      var nativeTitle=media.title.native||'';
      state.pendingAltTitlesDraft={en:media.title.english||'',ja:type==='manga'?nativeTitle:'',ko:type==='manhwa'?nativeTitle:'',ru:''};
      results.innerHTML=renderAddResults();
      sheet.querySelector('.mt-add-fields').scrollTop=0;
    };

    function submit(andRate){
      if(submitting||!sheet.isConnected||!validTitle())return;
      var val=title.value.trim();
      var pickedMedia = state.aniListResults && state.aniListResults[state.aniListPickedIndex];
      var dupe = findManhwaByTitle(val) || (pickedMedia && pickedMedia.id && state.manhwas.find(function(item){
        return Number(item.anilistId)===pickedMedia.id;
      }));
      if (dupe && !window.confirm("«" + displayTitle(dupe) + "» уже есть в списке. Всё равно добавить ещё раз?")) {
        return;
      }
      var coverVal = cover.value.trim();
      var m = newManhwa(val, state.pendingType, coverVal);
      if (pickedMedia) { m.anilistId = pickedMedia.id; m.catalogInfo=catalogTitleMetadata(pickedMedia); m.coverColor = /^#[0-9a-f]{6}$/i.test(pickedMedia.coverImage && pickedMedia.coverImage.color || "") ? pickedMedia.coverImage.color.toLowerCase() : ""; }
      if (state.pendingGenresDraft.length) m.genres = state.pendingGenresDraft.slice();
      if (state.pendingAltTitlesDraft) {
        m.altTitles.en = state.pendingAltTitlesDraft.en || "";
        m.altTitles.ja = state.pendingAltTitlesDraft.ja || "";
        m.altTitles.ko = state.pendingAltTitlesDraft.ko || "";
      }
      submitting=true;
      dispose();
      state.manhwas.push(m);
      logActivity("add",m.id,displayTitle(m),{type:m.type});
      save();
      if(andRate){openTitle(m.id,'rating');window.scrollTo(0,0);}
      else render();
    }
    sheet.querySelector('#confirm-add-manhwa').onclick=function(){submit(false);};
    sheet.querySelector('#add-and-rate').onclick=function(){submit(true);};
    title.onkeydown=function(e){
      if(e.key==='Enter'&&!e.isComposing&&!e.repeat&&e.keyCode!==229){e.preventDefault();submit(false);}
    };
    sheet.showModal();
  }

  function libraryNoResults(){
    return '<div class="mt-paper mt-empty"><div class="mt-empty-title">Ничего не найдено</div>' +
      '<div class="mt-empty-text">Попробуй изменить поиск или фильтр.</div></div>';
  }

  function renderLibrary() {
    if(libraryUI.compare)return renderTitleComparison();
    var list = sortedManhwas();
    if(libraryUI.collection)list=list.filter(function(m){return (m.collectionIds||[]).includes(libraryUI.collection);});
    var html = renderHeader(list) + renderErrorBanner() + (winterAppearance()?'':renderWinterWidget());

    html += '<div class="mt-list">'+renderLibraryTools(list)+libraryFiltersHtml();

    if (!winterAppearance()) {
      html += '<div class="mt-collection-heading"><div><h2>'+(winterAppearance()?'Коллекция':'Библиотека')+' <span>' + list.length + '</span></h2><p>' +
        (state.searchQuery.trim() || state.filterStatus !== "all" || state.filterGenre !== "all" ? 'По выбранным фильтрам' : 'Каждая история — часть тебя') +
        '</p></div>'+libraryLayoutButton()+'<button class="mt-add-btn" id="start-add-manhwa"><span aria-hidden="true">+</span> Добавить</button></div>';
    }

    if (list.length === 0) {
      var noneAtAll = state.manhwas.length === 0;
      html += noneAtAll
        ? '<div class="mt-paper mt-empty"><div class="mt-empty-art" aria-hidden="true">' + ICON_BOOK + '</div><div class="mt-empty-title">Хорошая история начинается здесь</div>' +
          '<div class="mt-empty-text">Добавь первый тайтл. Сохраняй впечатления, оценивай любимые истории и собирай свою коллекцию.</div></div>'
        : libraryNoResults();
    }

    if (list.length > 0 || state.showSearch) {
      html += '<div id="library-titles" class="mt-grid'+(usability.list?' mt-library-list':'')+'"'+(list.length?'':' hidden')+'>';
      var winterCovers = winterAppearance();
      var winners = new Set();
      Object.values(state.awardWinners).forEach(function(picks){
        Object.keys(picks).forEach(function(key){
          if(key!=='worst')winners.add(winnerId(picks[key]));
        });
      });
      list.forEach(function (m, gridIdx) {
        var avg = ratedScore(m);
        var st = statusById(m.status);
        var ty = typeById(m.type || "manhwa");
        var isWinnerTitle = winners.has(m.id);
        var isRockBottom = m.rated === true && m.criteria.length > 0 && m.criteria.every(function (c) { return c.score === 1; });
        var coverStyle = m.coverUrl
          ? escapeHtml('background-image:url("' + String(m.coverUrl).replace(/\\/g, "\\\\").replace(/"/g, '\\\"').replace(/[\n\r\f]/g, " ") + '")')
          : "";

        var title = displayTitle(m);
        html +=
          '<div class="mt-grid-card" style="--g:' + glowColor(m) + ';animation-delay:' + Math.min(gridIdx * 30, 240) + 'ms"'+(libraryUI.bulk?' data-bulk-selected="'+libraryUI.selected.includes(m.id)+'"':'')+'>' +
          (libraryUI.bulk?'<button class="mt-select-title" aria-label="Выбрать '+attrEsc(title)+'" data-select-title="'+escapeHtml(m.id)+'" aria-pressed="'+libraryUI.selected.includes(m.id)+'">'+(libraryUI.selected.includes(m.id)?'✓':'')+'</button>':'')+
          '<button class="mt-cover' + (m.coverUrl ? "" : " mt-cover-empty") + (isWinnerTitle ? " mt-cover-winner" : "") +
          '" style="' + coverStyle + '" data-open-id="' + m.id + '" aria-label="Открыть: ' + escapeHtml(title) + '">' +
          (m.coverUrl ? "" : coverArtPlaceholder(m)) +
          (isRockBottom ? '<div class="mt-cover-top-row"><span class="mt-cover-worst" title="Оценено на дно по всем критериям">🤮</span></div>' : "") +
          (isWinnerTitle ? '<span class="mt-cover-trophy">🏆</span>' : "") +
          (avg === null ? '' : '<span class="mt-cover-score" ' + (winterCovers ? 'data-tone="'+winterScoreTone(avg)+'"' : 'style="border-color:' + scoreColor(avg) + ';color:' + scoreColor(avg) + '"') + '>' + Math.round(avg) + "</span>") +
          "</button>" +
          '<div class="mt-cover-title" data-open-id="' + m.id + '">' + escapeHtml(title) + "</div>" +
          '<div class="mt-cover-meta"><span class="mt-library-status" style="--status-color:'+st.color+'">'+st.label+'</span><span class="mt-cover-extra">'+ty.label+'</span>'+(avg===null?'<span class="mt-cover-extra">Не оценено</span>':'')+'</div>'+
          "</div>";
      });
      html += "</div>";
    }

    html += "</div>";
    return html;
  }

  /* ---------- view: detail ---------- */
  function renderAltTitlesPanel(m) {
    var alt = m.altTitles || { en: "", ja: "", ko: "", ru: "" };
    var fields = [
      ["en", "EN", "Английское название"],
      ["ja", "JP", "Японское название"],
      ["ko", "KR", "Корейское название"],
      ["ru", "RU", "Русское название"]
    ];
    var rows = fields.map(function (f) {
      return (
        '<div class="mt-alt-row"><span class="mt-alt-label">' + f[1] + "</span>" +
        '<input class="mt-input" data-alt-lang="' + f[0] + '" placeholder="' + f[2] + '" value="' +
        escapeHtml(alt[f[0]] || "") + '" /></div>'
      );
    }).join("");
    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">АЛЬТЕРНАТИВНЫЕ НАЗВАНИЯ</div>' +
      rows +
      "</div>"
    );
  }

  function renderNotesPanel(m) {
    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">ЗАМЕТКИ / РЕЦЕНЗИЯ</div>' +
      '<textarea class="mt-input mt-notes-textarea" id="notes-textarea" placeholder="Что зацепило, что запомнилось, свои мысли…">' +
      escapeHtml(m.notes || "") + "</textarea>" +
      "</div>"
    );
  }

  function renderNotesReadOnly(m) {
    if (!m.notes || !m.notes.trim()) return "";
    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">ЗАМЕТКИ / РЕЦЕНЗИЯ</div>' +
      '<div class="mt-notes-text">' + escapeHtml(m.notes).replace(/\n/g, "<br>") + "</div>" +
      "</div>"
    );
  }

  function renderCoverPanel(m) {
    var url = m.coverUrl || "";
    var preview = url
      ? '<div class="mt-cover-preview" style="background-image:url(\'' + escapeHtml(url).replace(/'/g, "%27") + "')\"></div>"
      : '<div class="mt-cover-preview mt-cover-preview-empty">' + coverArtPlaceholder(m) + '</div>';
    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">ОБЛОЖКА</div>' +
      '<div class="mt-cover-panel-row">' +
      preview +
      '<input class="mt-input" id="cover-url-input" placeholder="Ссылка на изображение (URL)" value="' +
      escapeHtml(url) + '" />' +
      "</div></div>"
    );
  }

  function renderGenresPanel(m) {
    var genres = m.genres || [];
    var chips = genres.length
      ? genres.map(function (g) {
          return (
            '<span class="mt-genre-chip">' + escapeHtml(g) +
            ' <button class="mt-genre-remove" data-remove-genre="' + escapeHtml(g) +
            '" data-manhwa-id="' + m.id + '" aria-label="Убрать жанр">✕</button></span>'
          );
        }).join("")
      : '<span class="mt-empty-text" style="font-size:12px">Пока нет жанров</span>';

    var suggestions = GENRE_SUGGESTIONS.filter(function (g) { return genres.indexOf(g) === -1; });
    var suggBtns = suggestions.map(function (g) {
      return (
        '<button class="mt-genre-suggest" data-add-genre="' + escapeHtml(g) +
        '" data-manhwa-id="' + m.id + '">+ ' + escapeHtml(g) + "</button>"
      );
    }).join("");

    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">ЖАНРЫ</div>' +
      '<div class="mt-genre-list">' + chips + "</div>" +
      (suggBtns ? '<div class="mt-genre-suggest-row">' + suggBtns + "</div>" : "") +
      '<div class="mt-form-row">' +
      '<input class="mt-input" id="new-genre-input" placeholder="Свой жанр" value="' +
      escapeHtml(state.pendingGenreDraft) + '" />' +
      '<button class="mt-primary-btn" id="add-genre-btn" data-manhwa-id="' + m.id +
      '" style="flex:0 0 auto;padding:12px 16px">+</button>' +
      "</div></div>"
    );
  }

  function renderRatingSection(m, avg, editable, rerateSnap) {
    var phase = ratingPhase(m);

    var emotionPicker = "";
    if (phase === "phase1") {
      var stars = "";
      for (var i = 1; i <= 5; i++) {
        stars += '<button type="button" class="mt-emotion-star" data-emotion-pick="' + i +
          '" data-manhwa-id="' + m.id + '" aria-label="Первое впечатление: ' + i + ' из 5">★</button>';
      }
      emotionPicker = (
        '<details class="mt-emotion-panel mt-rating-review">' +
        '<summary><strong>Первое впечатление</strong> <small>необязательно</small></summary>' +
        '<div class="mt-emotion-content">' +
        '<p class="mt-emotion-hint">Выбери от 1 до 5 звёзд. Итоговая оценка считается отдельно по критериям.</p>' +
        '<div class="mt-emotion-stars" role="group" aria-label="Оценка первого впечатления">' + stars + "</div></div>" +
        "</details>"
      );
    }

    // phase === "legacy" or "phase2" — full criteria available
    var hist = m.ratingHistory || [];
    var viewIdx = viewedHistoryIndex(m);
    var snapView = viewIdx === null ? null : hist[viewIdx];
    var shownCriteria = snapView ? snapView.criteria : m.criteria.filter(function (c) { return Number.isFinite(c.score); });
    var shownAvg = snapView ? snapView.avg : avg;

    // Buttons above the rating: one per past rating plus the current one.
    var ratingTabs = "";
    if (!editable && hist.length) {
      var stamps = hist.map(function (h) { return h.ts; }).concat([ratingTs(m)]);
      var baseLabels = stamps.map(function (ts) { return ratingChipLabel(ts, false); });
      var chips = stamps.map(function (ts, i) {
        var label = baseLabels[i];
        var dup = label !== null && baseLabels.filter(function (l) { return l === label; }).length > 1;
        if (dup) label = ratingChipLabel(ts, true);
        if (label === null) label = i === stamps.length - 1 ? "Сейчас" : "Ранее";
        var isCurrent = i === stamps.length - 1;
        var active = isCurrent ? viewIdx === null : viewIdx === i;
        return '<button class="mt-rating-chip' + (active ? " active" : "") + '" data-manhwa-id="' + m.id +
          '" data-rating-view="' + (isCurrent ? "current" : i) + '">' + escapeHtml(label) + "</button>";
      }).join("");
      ratingTabs = '<div class="mt-rating-tabs">' + chips + "</div>";
    }

    var emotionRecap = "";
    if (!snapView && typeof m.emotionRating === "number") {
      var recapStars = "";
      for (var j = 1; j <= 5; j++) {
        recapStars += '<span class="mt-emotion-star-static mini' + (j <= m.emotionRating ? " filled" : "") + '">★</span>';
      }
      emotionRecap =
        '<div class="mt-emotion-recap">' + recapStars +
        '<span class="mt-emotion-recap-label">' + escapeHtml(EMOTION_LABELS[m.emotionRating - 1]) + "</span></div>";
    }

    // In view mode the radar already carries every score, so the bar lis
    // below it would only repeat the same numbers. Fewer than 3 criteria have
    // no radar, so the bars stay as the only display there.
    var winter=winterAppearance();
    var hideBars = !editable && !winter && shownCriteria.length >= 3;
    var viewActions = editable ? "" :
      '<div class="mt-form-row mt-view-actions">' +
      '<button class="mt-ghost-btn" id="unlock-rating-btn" data-manhwa-id="' + m.id + '" style="flex:1">✎ Изменить</button>' +
      '<button class="mt-primary-btn" id="rerate-btn" data-manhwa-id="' + m.id + '" style="flex:1">🔄 Оценить заново</button>' +
      "</div>" +
      '<div class="mt-ceremony-hint" style="text-align:center;margin-top:8px">' +
      "«Изменить» исправит баллы. «Оценить заново» сохранит прошлую оценку в истории.</div>";

    var radar=shownCriteria.length>=3 ? radarSvg(shownCriteria,winter?{inTitle:true,size:220,fillColor:'#a5d7ee',dotColor:'#edd39b'}:{showValues:!editable}) : editable?'<p class="mt-rating-empty">'+(shownCriteria.length?'Диаграмма появится после трёх оценок.':'Не оценено')+'</p>':'';
    var html=ratingTabs;
    if(winter){
      html+=renderWinterRatingSummary(m,snapView?shownAvg:ratedScore(findManhwa(m.id)||m),!!snapView)+viewActions+
        '<section class="mt-paper mt-radar-panel mt-title-criteria'+(editable?' mt-title-criteria-edit':'')+'"><div class="mt-title-criteria-heading">'+(editable?'<span class="mt-criteria-heading-icon">'+winterIcon("snow")+'</span>':'')+'<div><span class="mt-section-eyebrow">'+(snapView?'ИСТОРИЯ ВПЕЧАТЛЕНИЙ':'КРИТЕРИИ')+'</span><h2>Что работает в истории</h2></div></div>'+radar+emotionRecap+
        '<div class="mt-criteria-panel">';
    }else{
      html+='<div class="mt-rating-summary"><span class="mt-rating-summary-caption">'+(snapView?'Из истории впечатлений':'Твой взгляд на эту историю')+'</span></div>'+viewActions+'<div class="mt-paper mt-radar-panel">'+radar+emotionRecap+'</div>'+(hideBars?'':'<div class="mt-paper mt-criteria-panel">');
    }

    if(winter||!hideBars)html+='<p class="mt-rating-scale-label">Критерии · из 10</p>';
    if (editable) {
      html += rerateSnap
        ? '<div class="mt-lock-hint">Прошлая оценка — ' + Math.round(rerateSnap.avg) +
          ' — сохранится в истории после нажатия «Сохранить переоценку». Черновик сохраняется на этом устройстве.</div>'
        : '<div class="mt-lock-hint">'+(winter?'Пять основных критериев формируют итоговую оценку.':'Можно менять — не забудь нажать «Готово» внизу')+'</div>';
      m.criteria.forEach(function (c) {
        var unset = c.score === null;
        var color = unset ? "currentColor" : criterionColor(c.score);
        var primary=DEFAULT_CRITERIA.indexOf(c.name);
        var removable = canRemoveCriterion(m.criteria,c);
        var before=rerateSnap&&rerateSnap.criteria.find(function(old){return old.name===c.name;});
        var leading=winter?'<span class="mt-criterion-mark">'+winterIcon(primary===-1?'star':['star','book','trophy','progress','snow'][primary])+'</span>':'';
        html +=
          '<div class="mt-crit-row" data-crit-id="' + attrEsc(c.id) + '">' +
          '<div class="mt-crit-top">' +
          '<span class="mt-crit-name">' + leading + escapeHtml(c.name) + (before?'<small class="mt-was-score">Было '+before.score+'</small>':'') + "</span>" +
          '<div class="mt-crit-right">' +
          '<button type="button" class="mt-score-step" data-step="-1" aria-label="Уменьшить — '+attrEsc(c.name)+'">−</button>'+
          '<span class="mt-crit-score" data-score-label="' + attrEsc(c.id) + '" style="color:' + color + '">' +
          (unset ? "—" : c.score.toFixed(1)) + "</span>" +
          '<button type="button" class="mt-score-step" data-step="1" aria-label="Увеличить — '+attrEsc(c.name)+'">+</button>'+
          (removable ? '<button class="mt-icon-btn" data-delete-crit="' + attrEsc(c.id) + '" aria-label="Удалить критерий: '+attrEsc(c.name)+'">✕</button>' : "") +
          "</div></div>" +
          '<div class="mt-criterion-track"'+(winter?' style="--criterion-fill:'+criterionFill(c.score)+'%"':'')+'><input type="range" aria-label="' + escapeHtml(c.name) + '" class="mt-slider" min="1" max="10" step="0.5" value="' + (unset ? 5.5 : c.score) +
          '" data-slider-crit="' + attrEsc(c.id) + '"' + (unset ? ' data-unrated aria-valuetext="Не оценено"' : '') + ' /><span class="mt-criterion-touch" aria-hidden="true"></span></div>' +
          "</div>";
      });
    } else if (!hideBars) {
      shownCriteria.forEach(function (c) {
        var color = criterionColor(c.score);
        html +=
          '<div class="mt-bar-row"><span class="mt-bar-name">' + escapeHtml(c.name) + "</span>" +
          '<div class="mt-bar-track"><div class="mt-bar-fill" style="width:' + (c.score / 10) * 100 +
          "%;background:" + color + ';"></div></div>' +
          '<span class="mt-bar-value" style="color:' + color + '">' + c.score.toFixed(1) + "</span></div>";
      });
    }

    if (!hideBars) html += "</div>";
    if(winter)html+="</section>";
    var savedActions="";

    if(!editable)savedActions += '<button class="mt-ghost-btn" id="copy-scores-btn" data-manhwa-id="' + m.id +
      '" style="width:100%">📋 Копировать оценки</button>';
    if (!editable && m.rated) {
      savedActions += renderComparison(m) + '<button class="mt-primary-btn" id="share-rating-card" data-manhwa-id="' + escapeHtml(m.id) + '">Создать карточку для публикации</button>';
    }
    if(savedActions)html+=winter?'<details class="mt-title-rating-actions"><summary>Управление оценкой</summary>'+savedActions+'</details>':savedActions;
    if (rerateSnap) {
      html += '<div class="mt-paper"><label class="mt-field-label" for="rating-reason">Почему изменилось мнение?</label>' +
        '<textarea class="mt-input" id="rating-reason" maxlength="500" placeholder="Новые главы, развитие персонажей, другое впечатление…">' +
        escapeHtml(m.ratingReason || '') + '</textarea><p class="mt-feature-hint">Необязательно. Заметка останется рядом со сравнением оценок.</p></div>';
    }

    if (editable) {
      if (state.addingCriterion) {
        html +=
          '<div class="mt-paper">' +
          '<input class="mt-input" id="new-crit-input" placeholder="Например, саундтрек" />' +
          '<div class="mt-form-row">' +
          '<button class="mt-primary-btn" id="confirm-add-crit">Добавить</button>' +
          '<button class="mt-ghost-btn" id="cancel-add-crit">Отмена</button>' +
          "</div></div>";
      } else {
        html += '<button class="mt-add-btn" id="start-add-crit">+ Свой критерий</button>';
      }
    }

    return html + emotionPicker;
  }

  function renderTagsPanel(m) {
    var tags = m.tags || [];
    var atLimit = tags.length >= 3;

    function chip(label, positive) {
      var selected = tags.indexOf(label) !== -1;
      var disabled = !selected && atLimit;
      var color = positive ? "#7FBF9B" : "#D9838F";
      var style = selected
        ? "background:" + color + ";color:#17171A;border-color:" + color
        : disabled
        ? "border-color:rgba(255,255,255,0.08);color:var(--text-faint);opacity:0.5"
        : "border-color:" + color + "55;color:" + color;
      return (
        '<button class="mt-tag-chip"' + (disabled ? " disabled" : "") + ' data-toggle-tag="' +
        escapeHtml(label) + '" data-manhwa-id="' + m.id + '" style="' + style + '">' +
        (selected ? "✓ " : "") + escapeHtml(label) + "</button>"
      );
    }

    var posChips = POSITIVE_TAGS.map(function (t) { return chip(t, true); }).join("");
    var negChips = NEGATIVE_TAGS.map(function (t) { return chip(t, false); }).join("");

    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">СИЛЬНЫЕ / СЛАБЫЕ СТОРОНЫ</div>' +
      '<div class="mt-tag-hint">До 3 тегов, которые лучше всего описывают тайтл' +
      (atLimit ? " — лимит достигнут, сними один, чтобы выбрать другой" : "") + "</div>" +
      '<div class="mt-tag-group-label mt-tag-group-pos">Сильные стороны</div>' +
      '<div class="mt-tag-row">' + posChips + "</div>" +
      '<div class="mt-tag-group-label mt-tag-group-neg">Слабые стороны</div>' +
      '<div class="mt-tag-row">' + negChips + "</div>" +
      "</div>"
    );
  }

  function renderTagsReadOnly(m) {
    var tags = m.tags || [];
    if (!tags.length) return "";
    var chips = tags.map(function (t) {
      var positive = POSITIVE_TAGS.indexOf(t) !== -1;
      var color = positive ? "#7FBF9B" : "#D9838F";
      return '<span class="mt-tag-chip" style="border-color:' + color + ";color:" + color +
        ";background:" + color + '18;">' + escapeHtml(t) + "</span>";
    }).join("");
    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">СИЛЬНЫЕ / СЛАБЫЕ СТОРОНЫ</div>' +
      '<div class="mt-tag-row">' + chips + "</div>" +
      "</div>"
    );
  }

  function renderGenresReadOnly(m) {
    var genres = m.genres || [];
    if (!genres.length) return "";
    var chips = genres.map(function (g) {
      return '<span class="mt-genre-chip mt-genre-chip-static">' + escapeHtml(g) + "</span>";
    }).join("");
    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">ЖАНРЫ</div>' +
      '<div class="mt-genre-list">' + chips + "</div>" +
      "</div>"
    );
  }

  function renderAltTitlesReadOnly(m) {
    var alt = m.altTitles || {};
    var fields = [
      ["en", "EN"], ["ja", "JP"], ["ko", "KR"], ["ru", "RU"]
    ];
    var rows = fields
      .filter(function (f) { return alt[f[0]] && alt[f[0]].trim(); })
      .map(function (f) {
        return (
          '<div class="mt-alt-row-static"><span class="mt-alt-label">' + f[1] + "</span>" +
          '<span class="mt-alt-value">' + escapeHtml(alt[f[0]]) + "</span></div>"
        );
      }).join("");
    if (!rows) return "";
    return (
      '<div class="mt-paper">' +
      '<div class="mt-panel-title">АЛЬТЕРНАТИВНЫЕ НАЗВАНИЯ</div>' +
      rows +
      "</div>"
    );
  }

  function renderRevealOverlay(m) {
    var avg = average(m.criteria);
    var verdict = avg === null ? 'Впечатление сохранено' : avg >= 90 ? 'В самое сердце' : avg >= 75 ? 'История, которую стоит помнить' : avg >= 50 ? 'Есть за что зацепиться' : 'Не твоя история';
    var cover = m.coverUrl ? '<img class="mt-reveal-cover-img" src="' + escapeHtml(m.coverUrl) + '" alt="" />' : '<div class="mt-reveal-cover-fallback"><img src="icons/mark.svg" alt="" /><span>ТВОЯ<br>ИСТОРИЯ</span></div>';
    return '<div class="mt-reveal-backdrop" id="reveal-backdrop"><section class="mt-reveal-card" role="dialog" aria-modal="true" aria-labelledby="reveal-title">' +
      '<div class="mt-reveal-content"><div class="mt-reveal-edition"><span class="mt-reveal-saved">✓ Оценка сохранена</span><span>AM TRACKER</span></div>' +
      '<div class="mt-reveal-hero"><div class="mt-reveal-cover">' + cover + '</div><div class="mt-reveal-result"><span class="mt-reveal-kicker">ПЕРВОЕ ВПЕЧАТЛЕНИЕ</span><div class="mt-reveal-stamp">' + (avg === null ? '—' : Math.round(avg)) + '<span>/ 100</span></div><p class="mt-reveal-verdict">' + verdict + '</p></div></div>' +
      '<h2 class="mt-reveal-title" id="reveal-title">' + escapeHtml(displayTitle(m)) + '</h2>' +
      '<div class="mt-reveal-criteria">' + m.criteria.map(function(c){return '<div><span>' + escapeHtml(c.name) + '</span><b>' + c.score.toFixed(1) + '</b><i aria-hidden="true"><em style="width:' + Math.max(0,Math.min(100,c.score*10)) + '%"></em></i></div>';}).join('') + '</div>' +
      (m.notes && m.notes.trim() ? '<details class="mt-reveal-notes"><summary>Твоё послевкусие <span>Читать заметку ↗</span></summary><p>' + escapeHtml(m.notes) + '</p></details>' : '') +
      '</div><footer class="mt-reveal-footer"><button class="mt-primary-btn" id="reveal-close-btn">Вернуться к тайтлу <span aria-hidden="true">↗</span></button><small>Оценка уже в твоей библиотеке</small></footer></section></div>';
  }

  // Categories still open for nomination for the month this title belongs to
  // (winner not yet decided). Returns null if there's nothing to nominate.
  function openAwardCategoriesFor(m) {
    if (!m.rated) return null;
    var ts = ratingTs(m);
    if (ts === null) return null;
    var monthKey = monthKeyOf(ts);
    var categories = AWARD_CATEGORY_KEYS.filter(function (ck) {
      if (getWinner(monthKey, ck)) return false;
      if (ck === "cover") return !!m.coverUrl;
      if (isOverallScaleCategory(ck)) return average(m.criteria) !== null;
      return m.criteria.some(function (c) { return c.name === ck; });
    });
    if (!categories.length) return null;
    return { monthKey: monthKey, categories: categories };
  }

  // Compact single button under the cover — expands into the nomination
  // checklist below only when tapped, instead of always taking up space.
  function renderCandidateToggle(m, info) {
    var pickedCount = info.categories.filter(function (ck) {
      return getCandidateIds(info.monthKey, ck).indexOf(m.id) !== -1;
    }).length;
    var open = state.candidatePanelOpen;
    var label = "🏆 Кандидат в премию" + (pickedCount > 0 ? " (" + pickedCount + "/" + info.categories.length + ")" : "");
    return (
      '<button class="mt-ghost-btn' + (pickedCount > 0 ? " mt-candidate-toggle-active" : "") +
      '" id="candidate-panel-toggle" data-manhwa-id="' + m.id + '" style="width:100%;margin-bottom:12px">' +
      label + " " + (open ? "▾" : "▸") +
      "</button>"
    );
  }

  // Lets a title be nominated straight from its own page: toggles it in/out of
  // the candidate shortlist for whichever category, for the month it belongs to.
  function renderCandidatePanel(m, info) {
    var rows = info.categories.map(function (ck) {
      var checked = getCandidateIds(info.monthKey, ck).indexOf(m.id) !== -1;
      return (
        '<div class="mt-nominee-row' + (checked ? " picked" : "") + '" data-toggle-candidate="' + m.id +
        '" data-month="' + info.monthKey + '" data-category="' + escapeHtml(ck) + '">' +
        '<span class="mt-nominee-checkbox">' + (checked ? "☑" : "☐") + "</span>" +
        '<div class="mt-nominee-info"><div class="mt-nominee-title">' + escapeHtml(AWARD_LABELS[ck] || ck) + "</div></div>" +
        "</div>"
      );
    }).join("");

    return (
      '<div class="mt-paper mt-award-panel">' +
      '<div class="mt-panel-title">🏆 Кандидат на ' + escapeHtml(awardMonthLabel(info.monthKey).toLowerCase()) + "</div>" +
      '<div class="mt-ceremony-hint">Отметь номинации месяца, в которых участвует этот тайтл</div>' +
      rows +
      "</div>"
    );
  }

  function knownChapterCount(m){
    var total=m.catalogInfo&&m.catalogInfo.chapters;
    return Number.isInteger(total)&&total>0&&total<=1000000?total:0;
  }
  function chapterProgressLabel(m){
    var reading=Features.readingProgress(m),total=knownChapterCount(m);
    return total?'Глава '+reading.chapter+' из '+total:reading.chapter?'Прочитано до главы '+reading.chapter:'Прогресс чтения пока не отмечен';
  }
  function criterionFill(score){return score===null?0:(score-1)*100/9;}
  function bindCriterionGesture(slider, surface) {
    var gesture = null;
    function update(clientX) {
      var rect = slider.getBoundingClientRect();
      var fraction = Math.max(0, Math.min(1, (clientX - rect.left - 10) / Math.max(1, rect.width - 20)));
      slider.value = 1 + Math.round(fraction * 18) / 2;
      slider.dispatchEvent(new Event('input', {bubbles:true}));
    }
    surface.addEventListener('pointerdown', function (event) {
      if (!event.isPrimary || event.button !== 0) return;
      gesture = {id:event.pointerId, x:event.clientX, y:event.clientY, axis:event.pointerType === 'touch' ? '' : 'x'};
      surface.setPointerCapture(event.pointerId);
      if (gesture.axis === 'x') update(event.clientX);
    });
    surface.addEventListener('pointermove', function (event) {
      if (!gesture || gesture.id !== event.pointerId) return;
      var dx = Math.abs(event.clientX - gesture.x), dy = Math.abs(event.clientY - gesture.y);
      if (!gesture.axis && Math.max(dx, dy) >= 8) gesture.axis = dx > dy ? 'x' : 'y';
      if (gesture.axis === 'x') update(event.clientX);
    });
    function finish(event, cancelled) {
      if (!gesture || gesture.id !== event.pointerId) return;
      var tap = !cancelled && !gesture.axis && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 8;
      var changed = gesture.axis === 'x' || tap;
      gesture = null;
      if (changed) {
        if (!cancelled) update(event.clientX);
        slider.dispatchEvent(new Event('change', {bubbles:true}));
      }
    }
    surface.addEventListener('pointerup', function (event) { finish(event, false); });
    surface.addEventListener('pointercancel', function (event) { finish(event, true); });
  }

  var TITLE_ICONS={
    heart:'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 1 0-7.8 7.8l1.1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z',
    more:'M5 12h.05m6.95 0h.05m6.95 0h.05',
    info:'M12 16v-4m0-4h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z',
    play:'m8 5 12 7-12 7z', next:'m9 6 6 6-6 6', trend:'m3 17 6-6 4 4 8-8m-6 0h6v6'
  };
  function titleIcon(name){return TITLE_ICONS[name]?winterNavIcon(TITLE_ICONS[name]):winterIcon(name);}
  function renderWinterTitleHero(m,status){
    var meta=m.catalogInfo||{},total=knownChapterCount(m), title=escapeHtml(displayTitle(m));
    var facts=[typeof meta.author==='string'?meta.author:'',total?total+' глав':'',meta.status==='FINISHED'?'завершено':meta.status==='RELEASING'?'выходит':''].filter(Boolean);
    return '<section class="mt-winter-title-hero mt-title-card-hero"><header class="mt-title-card-toolbar"><span class="mt-section-eyebrow">КАРТОЧКА ТАЙТЛА</span>'+
      '<div class="mt-title-card-actions"><button type="button" class="mt-ghost-btn" data-title-favorite aria-label="Избранное" aria-pressed="'+(m.favorite===true)+'">'+titleIcon('heart')+'</button>'+
      '<details class="mt-title-actions-menu"><summary aria-label="Ещё">'+titleIcon('more')+'</summary><div>'+
      '<button type="button" class="mt-ghost-btn" data-title-share>Скопировать ссылку</button>'+
      '<button type="button" class="mt-ghost-btn" data-title-csv>Экспорт дневника в CSV</button>'+
      '<button type="button" class="mt-ghost-btn" data-title-spoilers aria-pressed="'+uiSettings.hideSpoilers+'">Скрывать спойлеры</button></div></details></div></header>'+
      '<div class="mt-title-card-cover">'+(m.coverUrl?journeyCover(m):coverArtPlaceholder(m)+'<span aria-hidden="true">'+title+'</span>')+'</div>'+
      '<div class="mt-winter-title-copy"><div class="mt-title-design-meta"><button class="mt-status-badge" id="status-picker-toggle" style="border-color:'+status.color+';color:'+status.color+
      ';background:'+status.color+'18;" aria-expanded="'+state.statusPickerOpen+'">'+escapeHtml(status.label)+' ▾</button>'+
      typeBadgeHtml(m.type||"manhwa",'data-cycle-type-id="'+attrEsc(m.id)+'"')+
      (Number.isInteger(meta.year)&&meta.year>0?'<span class="mt-winter-chip">'+meta.year+'</span>':'')+'</div><h1>'+title+'</h1>'+
      (facts.length?'<p>'+facts.map(escapeHtml).join(' · ')+'</p>':'')+'</div>'+
      '</section>'+
      (state.statusPickerOpen?renderStatusPicker(m):'');
  }
  function renderWinterRatingSummary(m,score,historical){
    var external=(m.catalogInfo||{}).averageScore;
    var knownExternal=Number.isFinite(external)&&external>0&&external<=100;
    return '<section class="mt-title-rating-summary" data-tone="'+winterScoreTone(score)+'"><div class="mt-title-score-local"><strong>'+(score===null?'Без оценки':composerRatingText(score))+'</strong><span>'+
      (historical?'Прошлая оценка':'Твоя оценка')+(score!==null?' из 100':'')+'</span>'+
      (score!==null?'<div class="mt-title-stars" style="--score-fill:'+score+'%" aria-hidden="true">★★★★★<span>★★★★★</span></div>':'')+'</div>'+
      '<div class="mt-title-score-external"><span>AniList</span><div><strong>'+(knownExternal?composerRatingText(external):'—')+'</strong>'+(knownExternal?' / 100':'')+'</div></div></section>';
  }
  function renderWinterTitleRatingExtras(m){
    var meta=m.catalogInfo||{};
    var description=typeof meta.description==='string'?meta.description:'',genres=m.genres||[];
    return '<div class="mt-title-quick-links"><button type="button" class="mt-ghost-btn" data-title-journal-view="notes">'+titleIcon('book')+
      '<span><b>Дневник глав</b><small>Оценки и заметки</small></span>'+titleIcon('next')+'</button>'+
      '<button type="button" class="mt-ghost-btn" data-title-journal-view="map">'+titleIcon('trend')+
      '<span><b>Карта оценок</b><small>Главы по цветам</small></span>'+titleIcon('next')+'</button></div>'+
      (description||genres.length?'<section class="mt-paper mt-title-description"><h2>Об истории</h2>'+
      (description?'<p id="title-synopsis">'+escapeHtml(description.replace(/\n\s*\n/g,'\n'))+'</p>'+(description.length>78?'<button class="mt-ghost-btn" id="toggle-synopsis" aria-controls="title-synopsis" aria-expanded="false">Развернуть описание</button>':''):'')+
      (genres.length?'<div class="mt-title-design-meta">'+genres.map(function(genre){return '<span class="mt-winter-chip">'+escapeHtml(genre)+'</span>';}).join('')+'</div>':'')+'</section>':'');
  }
  function titleChapterButton(m){
    return '<button type="button" class="mt-primary-btn mt-journal-add" id="journal-quick">'+(chapterDrafts[m.id]?'Продолжить черновик':'Оценить главу')+'</button>';
  }

  function liveScore(m){
    var score=average(m.criteria),draft=state.ratingDrafts[m.id];
    if(score===null)return 'Выставлено '+m.criteria.filter(function(c){return Number.isFinite(c.score);}).length+'/'+m.criteria.length;
    var total=Math.round(score);
    var delta=draft?' <span class="mt-score-change">'+deltaText(total-Math.round(draft.snapshot.avg))+'</span>':'';
    return '<span class="mt-score-caption">Итог'+delta+'</span> <strong>'+total+'</strong><span class="mt-score-max">/100</span>';
  }

  function renderDetail(m) {
    var avg = average(m.criteria);
    var isNew = m.rated === false;
    var unlocked = !!state.unlockedIds[m.id] || !!state.ratingDrafts[m.id];
    var editable = isNew || unlocked;

    var rerateSnap = state.ratingDrafts[m.id] ? state.ratingDrafts[m.id].snapshot : null;
    var currentStatus = statusById(m.status);
    var winter=winterAppearance();
    var html='<div class="mt-detail-head'+(winter?' mt-title-back-row':'')+'">'+
      '<button class="mt-icon-btn on-dark" id="back-btn" aria-label="Назад">←'+(winter?' <span>Библиотека</span>':'')+'</button>'+
      (winter?'':'<div class="mt-detail-title">'+escapeHtml(displayTitle(m))+'</div>')+'</div>';
    if(!winter){
      html+='<div class="mt-detail-status"><button class="mt-status-badge" id="status-picker-toggle" style="border-color:'+currentStatus.color+
        ';color:'+currentStatus.color+';background:'+currentStatus.color+'18;">'+escapeHtml(currentStatus.label)+' '+(state.statusPickerOpen?'▴':'▾')+
        '</button> '+typeBadgeHtml(m.type||"manhwa",'data-cycle-type-id="'+m.id+'"')+'</div>'+
        (state.statusPickerOpen?renderStatusPicker(m):'');
    }
    html+=renderErrorBanner()+'<div class="mt-detail-body'+(winter?' mt-title-card-v2':'')+'">'+
      (winter?renderWinterTitleHero(m,currentStatus):'<div class="mt-detail-overview">'+journeyCover(m)+'<div><span class="mt-section-eyebrow">ТВОЯ ИСТОРИЯ</span><strong>'+ (ratedScore(m)===null?'<span class="mt-score-none">Без оценки</span>':Math.round(ratedScore(m))+'<span class="mt-score-of"> / 100</span>')+'</strong>'+(ratedScore(m)===null?'':'<span class="mt-score-phrase">'+scorePhrase(Math.round(ratedScore(m)))+'</span>')+'<small>'+escapeHtml(currentStatus.label)+'</small></div><h1 class="mt-hero-title" aria-hidden="true">'+escapeHtml(displayTitle(m))+'</h1></div>')+
      '<nav class="mt-detail-nav'+(winter?' mt-title-v2-tabs':'')+'" aria-label="Разделы тайтла">'+
      (winter?[['rating','Оценка','star'],['journal','Дневник','book'],['info','О тайтле','info']]:[['rating','Оценка'],['journal','Дневник'],['info','О тайтле']]).map(function(x){
        return '<button type="button" data-detail-section="'+x[0]+'" aria-pressed="'+(usability.detailSection===x[0])+'">'+(winter?titleIcon(x[2]):'')+x[1]+'</button>';
      }).join('')+'</nav><section data-detail-panel="rating">';

    var wins = awardsForManhwa(m);
    var awardPanels='';
    var candidateInfo = openAwardCategoriesFor(findManhwa(m.id));
    if (candidateInfo) {
      awardPanels += renderCandidateToggle(m, candidateInfo);
      if (state.candidatePanelOpen) awardPanels += renderCandidatePanel(m, candidateInfo);
    }

    if (wins.length > 0) {
      awardPanels +=
        '<div class="mt-paper mt-award-panel">' +
        wins.map(function (a) {
          return (
            '<div class="mt-award-row">' +
            '<span class="mt-award-trophy">' + awardIcon(a.categoryKey) + "</span>" +
            '<div><div class="mt-award-title">' + escapeHtml(AWARD_LABELS[a.categoryKey] || a.categoryKey) + "</div>" +
            '<div class="mt-award-sub">' + escapeHtml(monthLabel(a.monthKey)) + "</div></div>" +
            "</div>"
          );
        }).join("") +
        "</div>";
    }

    html += (winter?'':awardPanels)+renderRatingSection(m, avg, editable, rerateSnap);
    html += '<section class="mt-rating-review mt-rating-review-field">';
    if (isNew) {
      html += '<label for="rating-review"><strong>Рецензия</strong> <small>необязательно</small></label>' +
        '<textarea id="rating-review" class="mt-input" maxlength="500" rows="3" placeholder="Что запомнилось в этой истории?">' +
        escapeHtml(m.ratingReview || '') + '</textarea>';
    } else if (editable) {
      html += '<label for="rating-review"><strong>Рецензия</strong></label>' +
        '<textarea id="rating-review" class="mt-input" maxlength="500" rows="3" placeholder="Что запомнилось в этой истории?">' +
        escapeHtml(m.ratingReview || '') + '</textarea>';
    } else {
      html += '<strong>Рецензия</strong><p class="mt-rating-review-text">' +
        escapeHtml(m.ratingReview || 'Рецензия пока не написана.') + '</p>';
      if (!m.ratingReview || !m.ratingReview.trim()) {
        html += '<button type="button" class="mt-ghost-btn mt-review-write-btn" id="write-rating-review-btn" data-manhwa-id="' + m.id +
          '" style="width:100%;margin-top:10px">✎ Написать рецензию</button>';
      }
    }
    html += '</section>';

    if (editable) {
      if(rerateSnap)html+='<button class="mt-ghost-btn" id="cancel-rerate-btn" data-manhwa-id="'+attrEsc(m.id)+'">Отменить переоценку</button>';
      html+='<div class="mt-rating-save mt-live-save">'+
        (isNew||rerateSnap?'<button type="button" class="mt-ghost-btn" id="next-unrated">К критерию</button>':'')+'<output id="live-score" aria-live="polite">'+liveScore(m)+'</output>';
      if(isNew||rerateSnap)html+='<label class="mt-rating-confirm"><input id="rating-confirm" type="checkbox" aria-describedby="live-score" />Подтверждаю итог</label><p id="rating-confirm-error" role="alert"></p>';
      if (isNew) {
        html +=
          '<div class="mt-form-row">' +
          '<button class="mt-ghost-btn" id="finish-rating-btn" data-manhwa-id="' + m.id +
          '" style="flex:1">Сохранить</button>' +
          '<button class="mt-primary-btn" id="finish-rating-review-btn" data-manhwa-id="' + m.id +
          '" style="flex:1">С рецензией</button>' +
          "</div>" +
          '<div class="mt-ceremony-hint" style="text-align:center;margin-top:8px">' +
          "За рецензию начисляется больше опыта</div>";
      } else {
        html += '<button class="mt-primary-btn" id="finish-rating-btn" data-manhwa-id="' + m.id +
          '" style="width:100%">' + (rerateSnap ? 'Сохранить переоценку' : 'Готово') + '</button>';

      }
      html+='</div>';
    }

    if(winter)html+=awardPanels+renderWinterTitleRatingExtras(m);
    html += '</section><section data-detail-panel="journal">'+
      (state.tab==='library'?'<button type="button" class="mt-ghost-btn mt-journal-library-return" id="journal-library-return">← К библиотеке</button>':'')+
      (winter?'':titleChapterButton(m))+renderChapterJournal(m);
    html += renderActivityFeedForManhwa(m)+'</section>';
    var infoEditable = editable || usability.infoEditingId === m.id;
    html += '<section data-detail-panel="info"><div class="mt-form-row mt-info-edit-toolbar" style="align-items:center;justify-content:space-between;margin:0 0 12px"><div><strong>О тайтле</strong><small style="display:block;color:var(--text-muted)">'+(infoEditable?'Автосохранение':'Описание и жанры')+'</small></div><button type="button" class="mt-ghost-btn" id="info-edit-toggle">'+(usability.infoEditingId===m.id?'Готово':'✎ Изменить')+'</button></div>'+renderTitleTools(m)+
      (infoEditable ? renderTagsPanel(m)+renderGenresPanel(m)+renderAltTitlesPanel(m)+renderCoverPanel(m)+renderNotesPanel(m) :
        renderTagsReadOnly(m)+renderGenresReadOnly(m)+renderAltTitlesReadOnly(m)+renderNotesReadOnly(m));

    var confirmingDelete = state.confirmDeleteId === m.id;
    html += '<button class="mt-clear-btn' + (confirmingDelete ? " confirm" : "") +
      '" data-delete-id="' + m.id + '" style="width:100%">' +
      (confirmingDelete ? "Точно удалить? Нажми ещё раз" : "Удалить манхву") + "</button>";

    html += "</section></div>";
    return html;
  }

  /* ---------- view: profile ---------- */
  function aggregateCriteria(items) {
    var map = {};
    (items||state.manhwas).forEach(function (m) {
      if (ratedScore(m) === null) return;
      m.criteria.forEach(function (c) {
        if (!map[c.name]) map[c.name] = { sum: 0, count: 0 };
        map[c.name].sum += c.score;
        map[c.name].count += 1;
      });
    });
    var extraNames = Object.keys(map).filter(function (k) { return DEFAULT_CRITERIA.indexOf(k) === -1; });
    var order = DEFAULT_CRITERIA.concat(extraNames);
    return order
      .filter(function (name) { return map[name]; })
      .map(function (name) {
        return { id: name, name: name, score: map[name].sum / map[name].count, count: map[name].count };
      })
      .slice(0, 8);
  }

  function miniRowHtml(m) {
    var avg = average(m.criteria);
    return (
      '<button class="mt-mini-row" data-open-id="' + m.id + '">' +
      (m.coverUrl ? '<img class="mt-profile-book" src="' + escapeHtml(m.coverUrl) + '" alt="" loading="lazy" />' : winterAppearance()?'<span class="mt-profile-book mt-winter-book">'+coverArtPlaceholder(m)+'</span>':'<span class="mt-profile-book mt-profile-book-empty" aria-hidden="true">' + escapeHtml((displayTitle(m)[0] || '?').toUpperCase()) + '</span>') +
      '<div class="mt-mini-title">' + escapeHtml(displayTitle(m)) + "</div>" +
      '<span class="mt-mini-score" style="color:#C9BFA8">' +
      (avg === null ? "—" : Math.round(avg)) + "</span></button>"
    );
  }

  function pad2(n) {
    return n < 10 ? "0" + n : "" + n;
  }

  function formatActivityDate(ts) {
    var d = new Date(ts);
    var now = new Date();
    var time = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return "Сегодня, " + time;
    var yest = new Date(now);
    yest.setDate(yest.getDate() - 1);
    if (d.toDateString() === yest.toDateString()) return "Вчера, " + time;
    var label = d.getDate() + " " + MONTH_NAMES_GENITIVE[d.getMonth()];
    if (d.getFullYear() !== now.getFullYear()) label += " " + d.getFullYear();
    return label + ", " + time;
  }

  function activityIcon(e) {
    if (e.type === "add") return "➕";
    if (e.type === "rated") return "⭐";
    if (e.type === "rated_review") return "📝";
    if (e.type === "rerated") return "🔄";
    if (e.type === "rerated_review") return "📝";
    if (e.type === "status") {
      var st = e.extra && statusById(e.extra.status);
      return st ? '<span class="mt-activity-dot" style="background:' + st.color + '"></span>' : "•";
    }
    if (e.type === "award") return awardIcon(e.extra ? e.extra.categoryKey : "");
    if (e.type === "delete") return "✕";
    return "•";
  }

  function activityLineText(e) {
    // Prefer the title's current display name (picks up a Russian name added
    // later) and only fall back to the frozen snapshot for deleted titles.
    var live = e.manhwaId && findManhwa(e.manhwaId);
    var t = escapeHtml(live ? displayTitle(live) : (e.title || ""));
    if (e.type === "add") return "Добавлен тайтл «" + t + "»";
    if (e.type === "rated" || e.type === "rated_review") {
      var score = e.extra && e.extra.score !== null && e.extra.score !== undefined ? Math.round(e.extra.score) : null;
      var withReview = e.type === "rated_review";
      return "Оценён «" + t + "»" + (withReview ? " с рецензией" : "") + (score !== null ? " — " + score + "/100" : "");
    }
    if (e.type === "rerated" || e.type === "rerated_review") {
      var newScore = e.extra && e.extra.score !== null && e.extra.score !== undefined ? Math.round(e.extra.score) : null;
      var prevScore = e.extra && e.extra.prevScore !== null && e.extra.prevScore !== undefined ? Math.round(e.extra.prevScore) : null;
      var withReview2 = e.type === "rerated_review";
      return "Переоценён «" + t + "»" + (withReview2 ? " с рецензией" : "") +
        (prevScore !== null && newScore !== null ? " — " + prevScore + " → " + newScore : (newScore !== null ? " — " + newScore + "/100" : ""));
    }
    if (e.type === "status") {
      var st = e.extra && statusById(e.extra.status);
      return "«" + t + "»: статус «" + escapeHtml(st ? st.label : "?") + "»";
    }
    if (e.type === "award") {
      var catLabel = e.extra ? (AWARD_LABELS[e.extra.categoryKey] || e.extra.categoryKey) : "";
      var mLabel = e.extra ? monthLabel(e.extra.monthKey) : "";
      return "«" + t + "» — " + escapeHtml(catLabel) + " (" + escapeHtml(mLabel) + ")";
    }
    if (e.type === "delete") return "Удалён тайтл «" + t + "»";
    return t;
  }

  function renderActivityRows(events) {
    return events.map(function (e) {
      return (
        '<div class="mt-activity-row">' +
        '<span class="mt-activity-icon">' + activityIcon(e) + "</span>" +
        '<div class="mt-activity-body">' +
        '<div class="mt-activity-text">' + activityLineText(e) + "</div>" +
        '<div class="mt-activity-date">' + formatActivityDate(e.ts) + "</div>" +
        "</div></div>"
      );
    }).join("");
  }

  // Per-title diary, shown on that title's own detail page — not a global feed.
  function renderActivityFeedForManhwa(m) {
    var events = state.activityLog.filter(function (e) { return e.manhwaId === m.id; });
    if (!events.length) return "";
    var rows = renderActivityRows(events.slice().reverse());
    return '<div class="mt-paper"><div class="mt-panel-title">ДНЕВНИК ТАЙТЛА</div><div class="mt-activity-list">' + rows + "</div></div>";
  }

  function renderRankBadge() {
    var idx = rankIndexForXp(state.totalXp);
    var rank = RANKS[idx];
    return (
      '<div class="mt-rank-badge" style="background:linear-gradient(135deg,' + rank.gradient.join(",") + ')">' +
      '<span class="mt-rank-badge-icon">' + rank.icon + "</span>" +
      '<span class="mt-rank-badge-name">' + escapeHtml(rank.name) + "</span>" +
      "</div>"
    );
  }

  function renderRankPanel() {
    var idx = rankIndexForXp(state.totalXp);
    var rank = RANKS[idx];
    var next = RANKS[idx + 1];
    var grad = rank.gradient.join(",");
    var isMax = !next;
    var progressPct, progressLabel;
    if (isMax) {
      progressPct = 100;
      progressLabel = "Максимальный ранг достигнут";
    } else {
      var span = next.minXp - rank.minXp;
      var into = state.totalXp - rank.minXp;
      progressPct = Math.max(3, Math.min(100, Math.round((into / span) * 100)));
      progressLabel = (next.minXp - state.totalXp) + " XP до ранга «" + escapeHtml(next.name) + "»";
    }
    return (
      '<div class="mt-paper mt-rank-panel' + (isMax ? " mt-rank-panel-legendary" : "") + '">' +
      '<div class="mt-rank-panel-top">' +
      '<span class="mt-rank-panel-icon" style="background:linear-gradient(135deg,' + grad + ')">' + rank.icon + "</span>" +
      '<div><div class="mt-rank-panel-name">' + escapeHtml(rank.name) + "</div>" +
      '<div class="mt-rank-panel-xp">' + state.totalXp + " XP</div></div>" +
      "</div>" +
      '<div class="mt-rank-progress-track"><div class="mt-rank-progress-fill" style="width:' + progressPct +
      "%;background:linear-gradient(90deg," + grad + ')"></div></div>' +
      '<div class="mt-rank-progress-label">' + escapeHtml(progressLabel) + "</div>" +
      '<button class="mt-rank-ladder-toggle" id="rank-ladder-toggle">Все ранги ' + (state.showAllRanks ? "▴" : "▾") + "</button>" +
      "</div>" +
      (state.showAllRanks ? renderRankLadder(idx) : "")
    );
  }

  // Full ladder of every rank tier — reached ones lit up and checked off,
  // the current one glowing and labelled, everything above still dim.
  function renderRankLadder(currentIdx) {
    var rows = RANKS.map(function (r, i) {
      var grad = r.gradient.join(",");
      var reached = i <= currentIdx;
      var isCurrent = i === currentIdx;
      var rangeLabel = RANKS[i + 1] ? (r.minXp + "–" + (RANKS[i + 1].minXp - 1) + " XP") : (r.minXp + "+ XP");
      return (
        '<div class="mt-rank-ladder-row' + (reached ? " reached" : "") + (isCurrent ? " current" : "") + '">' +
        '<span class="mt-rank-ladder-icon" style="background:linear-gradient(135deg,' + grad + ')">' + r.icon + "</span>" +
        '<div class="mt-rank-ladder-body">' +
        '<div class="mt-rank-ladder-name">' + escapeHtml(r.name) + (isCurrent ? ' <span class="mt-rank-ladder-here">— ВЫ ЗДЕСЬ</span>' : "") + "</div>" +
        '<div class="mt-rank-ladder-range">' + rangeLabel + "</div>" +
        "</div>" +
        (reached ? '<span class="mt-rank-ladder-check">✓</span>' : "") +
        "</div>"
      );
    }).join("");
    return '<div class="mt-paper mt-rank-ladder">' + rows + "</div>";
  }

  function achievementMetrics() {
    var days = {};
    state.activityLog.forEach(function (e) { if (Number.isFinite(e.ts)) days[new Date(e.ts).toDateString()] = true; });
    return { collect: state.manhwas.length, genres: distinctGenresCount(), rated: ratedTitlesCount(),
      rerated:state.manhwas.reduce(function (sum,m) { return sum + (m.ratingHistory || []).length; },0),
      manhwa:state.manhwas.filter(function (m) { return (m.type || 'manhwa') === 'manhwa'; }).length,
      manga:state.manhwas.filter(function (m) { return m.type === 'manga'; }).length,
      manhua:state.manhwas.filter(function (m) { return m.type === 'manhua'; }).length,
      covered:state.manhwas.filter(function (m) { return !!String(m.coverUrl || '').trim(); }).length,
      annotated:state.manhwas.filter(function (m) { return !!String(m.notes || '').trim(); }).length,
      activeDays:Object.keys(days).length,
      review: reviewCount(), award: totalAwardWinsCount(), dropper: droppedTitlesCount(), completed: countByStatus('done'),
      planned: countByStatus('plan'), reading: countByStatus('reading'), streak: longestStreakDays(),
      types: TYPES.filter(function (t) { return state.manhwas.some(function (m) { return (m.type || 'manhwa') === t.id; }); }).length,
      categories: AWARD_CATEGORY_KEYS.filter(categoryEverWon).length, ceremonies: monthsFullyDecidedCount(),
      actions: maxActionsInOneDay(), xp: state.totalXp };
  }

  function achievementProgress(a, metrics) {
    var current = 0, target = 1, measured = false, match = a.id.match(/^(collect|genres|rated|review|award|dropper|completed|planned|reading|streak)_(\d+)$/);
    if (match) { current = metrics[match[1]]; target = Number(match[2]); measured = true; }
    if (a.metric) { current = metrics[a.metric]; target = a.target; measured = true; }
    var first = {first_add:'collect',first_rated:'rated',first_review:'review',first_award:'award'};
    if (first[a.id]) { current = metrics[first[a.id]]; measured = true; }
    var special = { all_types:[metrics.types,3], all_categories:[metrics.categories,AWARD_CATEGORY_KEYS.length],
      ceremony_full:[metrics.ceremonies,1], ceremony_full_3:[metrics.ceremonies,3], busy_day:[metrics.actions,10], rank_legend:[metrics.xp,13000] };
    if (special[a.id]) { current = special[a.id][0]; target = special[a.id][1]; measured = true; }
    if (!measured) current = a.check() ? 1 : 0;
    var unlocked = !!state.unlockedAchievements[a.id];
    return {current:unlocked ? target : Math.min(target,Math.max(0,current)), target:target, measured:measured,
      fraction:unlocked ? 1 : Math.min(1,Math.max(0,current / target)), unlocked:unlocked};
  }

  function achievementDate(stamp) {
    return typeof stamp === 'number' && stamp > 1 ? new Date(stamp).toLocaleDateString('ru-RU') : '';
  }
  function achievementCard(a, p, compact, pins) {
    var fixed=pins.includes(a.id);
    var pin='<button class="mt-medal-pin" data-pin="'+attrEsc(a.id)+'" aria-pressed="'+fixed+'" aria-label="'+
      (fixed?'Открепить':'Закрепить')+' — '+attrEsc(a.name)+'">'+winterIcon('star')+(fixed?'Открепить':'Закрепить')+'</button>';
    var date = achievementDate(state.unlockedAchievements[a.id]);
    var status = p.unlocked ? 'Получено' + (date ? ' · ' + date : '') : (p.fraction === 1 ? 'Условие выполнено' : (p.measured ? p.current + ' / ' + p.target : 'Ещё впереди'));
    var reward= a.reward ? Features.shopItem(a.reward) : null;
    var rewardHtml=reward?'<div class="mt-achievement-style-reward"><img src="'+escapeHtml(reward.image)+'" alt="" loading="lazy"><span><small>НАГРАДА ЗА ДОСТИЖЕНИЕ</small><strong>'+escapeHtml(reward.name)+'</strong></span></div>':'';
    return '<article class="mt-achievement-card' + (p.unlocked ? ' earned' : '') + (compact ? ' compact' : '') + '" data-achievement-id="' + a.id + '">' +
      '<div class="mt-achievement-top"><span class="mt-achievement-medal" aria-hidden="true">' + a.icon + '</span><span class="mt-achievement-xp">' + (a.xp ? '+' + a.xp + ' XP' : 'Знак ранга') + '</span></div>' +
      '<span class="mt-achievement-category">' + escapeHtml(a.category) + '</span><h3>' + escapeHtml(a.name) + '</h3><p>' + escapeHtml(a.desc) + '</p>' + rewardHtml +
      '<div class="mt-achievement-bottom"><div class="mt-achievement-state"><span>' + (p.unlocked ? '✓ ' : '') + status + '</span>' + (!p.unlocked && p.measured ? '<strong>' + Math.round(p.fraction*100) + '%</strong>' : '') + '</div>' +
      (p.measured || p.unlocked ? '<div class="mt-achievement-track" role="progressbar" aria-label="' + escapeHtml(a.name) + '" aria-valuemin="0" aria-valuemax="' + p.target + '" aria-valuenow="' + p.current + '"><span style="width:' + p.fraction*100 + '%"></span></div>' : '') + '</div>'+pin+'</article>';
  }

  function renderAchievementsTab() {
    var metrics = achievementMetrics(), rows = ACHIEVEMENTS.filter(function(a){return !a.secret||!!state.unlockedAchievements[a.id];}).map(function (a) { return {a:a,p:achievementProgress(a,metrics)}; });
    var pins=journeyData().pins.filter(function(id){return rows.some(function(r){return r.a.id===id;});});
    var unlocked = rows.filter(function (r) { return r.p.unlocked; }), percent = Math.round(unlocked.length / rows.length * 100);
    var next = rows.filter(function (r) { return !r.p.unlocked && r.p.measured && r.p.fraction > 0 && r.p.fraction < 1; }).sort(function (a,b) { return b.p.fraction-a.p.fraction || a.p.target-b.p.target; }).slice(0,3);
    if (!next.length) next = rows.filter(function (r) { return !r.p.unlocked; }).slice(0,3);
    var earnedXp = unlocked.reduce(function (sum,r) { return sum+r.a.xp; },0);
    var html = '<section class="mt-achievement-page"><div class="mt-list">' +
      '<section class="mt-achievement-passport"><div><span class="mt-section-eyebrow">КОЛЛЕКЦИЯ НАГРАД</span><h2>' + unlocked.length + ' <span>из ' + rows.length + '</span></h2><p>+' + earnedXp + ' XP за достижения</p>'+(winterAppearance()?'<button type="button" id="medal-jump">Все награды ↓</button>':'')+'</div><div class="mt-achievement-ring" style="--progress:' + percent + '%"><strong>' + percent + '<small>%</small></strong><span>коллекции</span></div></section>' + renderRankPanel();
    if(pins.length){
      html+='<div class="mt-achievement-heading"><h2>Закреплено</h2><span>'+pins.length+' / 3</span></div><div class="mt-achievement-next mt-pinned">'+pins.map(function(id){
        var r=rows.find(function(row){return row.a.id===id;});
        return achievementCard(r.a,r.p,true,pins);
      }).join('')+'</div>';
      next=next.filter(function(r){return !pins.includes(r.a.id);});
    }
    if (unlocked.length) {
      html += '<div class="mt-achievement-heading"><h2>Последние награды</h2></div><div class="mt-achievement-showcase">' + unlocked.slice().sort(function (a,b) { return Number(state.unlockedAchievements[b.a.id])-Number(state.unlockedAchievements[a.a.id]); }).slice(0,3).map(function (r) {
        return '<div><span class="mt-achievement-medal" aria-hidden="true">' + r.a.icon + '</span><strong>' + escapeHtml(r.a.name) + '</strong><small>✓ ' + (achievementDate(state.unlockedAchievements[r.a.id]) || 'Получено') + '</small></div>';
      }).join('') + '</div>';
    }
    if (next.length) html += '<div class="mt-achievement-heading"><h2>Следующие цели</h2></div><div class="mt-achievement-next">' + next.map(function (r) { return achievementCard(r.a,r.p,true,pins); }).join('') + '</div>';
    html += '<div class="mt-achievement-heading"><h2>Все достижения</h2><span>Всего: ' + rows.length + '</span></div>' +
      (winterAppearance()?'<div class="mt-medal-search"><input type="search" class="mt-input" id="medal-search" aria-label="Поиск достижений" placeholder="Название или условие" value="'+attrEsc(state.achievementSearch||'')+'"><button type="button" id="medal-reset">Сбросить</button></div>':'')+
      '<div class="mt-achievement-filters" role="group" aria-label="Статус достижения">' + [['all','Все'],['locked','Впереди'],['earned','Получены']].map(function (f) {
        return '<button data-achievement-filter="' + f[0] + '" aria-pressed="' + (state.achievementFilter === f[0]) + '">' + f[1] + '</button>';
      }).join('') + '</div><div class="mt-achievement-categories" role="group" aria-label="Категория достижения">' + ['Все категории'].concat(ACHIEVEMENT_CATEGORIES, state.unlockedAchievements.golden_winter_tracker ? ['Секретные находки'] : []).map(function (c) {
        return '<button data-achievement-category="' + escapeHtml(c) + '" aria-pressed="' + (state.achievementCategory === c) + '">' + escapeHtml(c) + '</button>';
      }).join('') + '</div>';
    var visible = rows.filter(function (r) { return (state.achievementCategory === 'Все категории' || r.a.category === state.achievementCategory) && (state.achievementFilter === 'all' || (state.achievementFilter === 'earned' ? r.p.unlocked : !r.p.unlocked)); });
    html += '<div class="mt-achievement-result-count" role="status">Показано: ' + visible.length + '</div><div class="mt-achievement-grid">' + visible.map(function (r) { return achievementCard(r.a,r.p,false,pins); }).join('') + '</div>';
    if(winterAppearance()&&visible.length)html+='<p id="medal-empty" hidden>Совпадений нет. Измени запрос или сбрось фильтры.</p>';
    if (!visible.length) html += '<div class="mt-paper mt-empty"><div class="mt-empty-title">Здесь пока тихо</div><p class="mt-feature-hint">В этой категории пока нет наград с выбранным статусом. Попробуй другой фильтр.</p></div>';
    return html + '<p class="mt-achievement-note">Полученные награды остаются с тобой навсегда. Прогресс незавершённых целей считается по текущей библиотеке и сохранённой истории активности. XP начисляется автоматически при действиях в приложении.</p></div></section>';
  }
  function saveShop(){persistKey(SHOP_STORAGE_KEY,state.shop).catch(function(){});syncPing();}
  function loadShop(){
    return Promise.all([readKey(SHOP_STORAGE_KEY),readKey(SHOP_CART_STORAGE_KEY)]).then(function(values){
      state.shop=Features.cleanShop(values[0],state.totalXp+((state.winter&&state.winter.coins)||0));
      state.shopCart=Array.isArray(values[1])?Array.from(new Set(values[1])).filter(function(id){
        var item=Features.shopItem(id);
        return isShopProduct(item)&&!ownsStyle(id);
      }):[];
    });
  }
  function saveShopCart(){persistKey(SHOP_CART_STORAGE_KEY,state.shopCart).catch(function(){});}
  function isShopProduct(item){return !!item&&!item.exclusive&&!item.eventOnly;}
  function shopBalance(){return Features.coinBalance(state.totalXp,state.shop,state.winter.coins);}
  function coinText(amount){return '◈ '+amount.toLocaleString('ru-RU');}
  function ownsStyle(id){var item=Features.shopItem(id);if(!item)return false;if(state.winter&&state.winter.owned&&state.winter.owned.includes(id))return true;if(item.eventOnly)return !!state.unlockedAchievements[item.eventOnly];return item.exclusive?!!(window.AMSync&&window.AMSync.isOwner&&window.AMSync.isOwner()):!!state.shop[id];}
  function activeStyle(preview){
    var style=Features.cleanStyle(state.profile.style);
    Object.keys(style).forEach(function(k){if(!ownsStyle(style[k]))style[k]='';});
    var item=Features.shopItem(preview);if(item&&(!item.exclusive||ownsStyle(item.id)))style[item.kind]=item.id;
    return style;
  }
  function styleClasses(style){return Object.keys(style).map(function(k){return style[k]?' mt-'+style[k]:'';}).join('');}
  function styleBadge(style){var item=Features.shopItem(style.badge);if(!item)return '';var badgeImage=item.id==='badge-dragon'?'assets/shop/profile/badge-dragon-mark.svg':item.image;return '<span class="mt-shop-badge">'+(badgeImage?'<img src="'+escapeHtml(badgeImage)+'" alt="" width="30" height="30" />':item.icon)+' <span>'+escapeHtml(item.name)+'</span></span>';}
  function buyShopItems(ids){
    var items=Array.from(new Set(ids)).map(Features.shopItem);
    if(!items.length||items.some(function(item){return !isShopProduct(item)||ownsStyle(item.id);}))return false;
    var total=items.reduce(function(sum,item){return sum+item.price;},0);
    if(shopBalance()<total){state.shopNotice='Не хватает монет. Они начисляются вместе с опытом.';return false;}
    var boughtAt=Date.now(),next=Object.assign({},state.shop);
    items.forEach(function(item){next[item.id]=boughtAt;});
    state.shop=next;
    saveShop();
    state.shopNotice=items.length===1?'Куплено: '+items[0].name+'.':'Покупка завершена. Украшения добавлены в твою коллекцию.';
    return true;
  }
  function buyShopItem(id){return buyShopItems([id]);}
  function equipShopItem(id){var item=Features.shopItem(id);if(!item||!ownsStyle(id))return;var style=Features.cleanStyle(state.profile.style);style[item.kind]=id;state.profile.style=style;saveProfile();state.shopNotice='Оформление применено.';}
  function renderShopEntry(){return '<button class="mt-shop-entry" id="shop-open"><span><small>МАГАЗИН ПРОФИЛЯ</small><strong>' +(winterAppearance()?'Магазин':'Сделай его своим')+' <span aria-hidden="true">↗</span></strong></span><b>◈ '+Features.coinBalance(state.totalXp,state.shop,state.winter.coins)+'</b></button>'+(state.shopNotice?'<p class="mt-feature-hint" role="status">'+escapeHtml(state.shopNotice)+'</p>':'');}

  function renderCollections(){
    return '<details class="mt-shop-collections"><summary>Коллекции оформления <span>5 наборов</span></summary><div class="mt-collection-grid">'+Features.shopCollections.map(function(c){
      var count=c.items.filter(ownsStyle).length,missing=c.items.filter(function(id){return !ownsStyle(id);}).reduce(function(n,id){return n+Features.shopItem(id).price;},0);
      return '<article class="mt-collection-card"><div class="mt-collection-art mt-'+c.items[0]+'"></div><div><h3>'+escapeHtml(c.name)+'</h3><p>'+escapeHtml(c.text)+'</p><small>Собрано '+count+' / '+c.items.length+(missing?' · Осталось на '+missing+' ◈':' · Полный комплект ✓')+'</small><p>'+c.items.map(function(id){return escapeHtml(Features.shopItem(id).name)+(ownsStyle(id)?' ✓':'');}).join(' · ')+'</p><button class="mt-ghost-btn" data-set-preview="'+c.id+'">Примерить набор</button></div></article>';
    }).join('')+'</div></details>';
  }
  function renderShopFilter(key,label,options,selected){
    var current=options.find(function(option){return option[0]===selected;})||options[0];
    return '<details class="mt-shop-filter"><summary><span>'+label+'</span><strong>'+escapeHtml(current[1])+'</strong></summary><div role="group" aria-label="'+label+'">'+
      options.map(function(option){
        return '<button type="button" class="mt-ghost-btn" data-shop-filter="'+key+'" data-shop-value="'+option[0]+'" aria-pressed="'+(option===current)+'">'+escapeHtml(option[1])+'</button>';
      }).join('')+'</div></details>';
  }
  function purchaseAttributes(disabled){return disabled?' disabled aria-disabled="true"':'';}
  function renderShopCartButton(item){
    var added=state.shopCart.includes(item.id);
    return '<button type="button" class="'+(added?'mt-ghost-btn':'mt-primary-btn')+'" data-shop-cart-toggle="'+item.id+'" aria-pressed="'+added+
      '" aria-label="'+(added?'Убрать из корзины: ':'Добавить в корзину: ')+escapeHtml(item.name)+'">'+(added?'В корзине ✓':'В корзину')+'</button>';
  }
  function renderShopCart(balance){
    if(!state.shopCartOpen)return '';
    var items=state.shopCart.map(Features.shopItem).filter(isShopProduct);
    var total=items.reduce(function(sum,item){return sum+item.price;},0);
    var unavailable=items.some(function(item){return ownsStyle(item.id);});
    var missing=Math.max(0,total-balance);
    var rows=items.map(function(item){
      return '<li><span class="mt-shop-cart-image">'+(item.image?'<img src="'+escapeHtml(item.image)+'" alt="">':'<span aria-hidden="true">'+item.icon+'</span>')+'</span>'+
        '<div class="mt-shop-cart-item"><strong>'+escapeHtml(item.name)+'</strong><span>'+
        (ownsStyle(item.id)?'Уже в коллекции':coinText(item.price))+'</span></div>'+
        '<button type="button" class="mt-ghost-btn" data-shop-cart-remove="'+item.id+'" aria-label="Убрать '+escapeHtml(item.name)+' из корзины">'+winterIcon('missed')+'</button></li>';
    }).join('');
    var message=unavailable?'Убери уже купленные украшения, чтобы продолжить.':
      missing?'Не хватает '+missing.toLocaleString('ru-RU')+' ◈. Убери предмет или накопи монеты.':'';
    return '<dialog id="shop-cart-dialog" class="mt-shop-cart-dialog" aria-labelledby="shop-cart-title">'+
      '<header><h2 id="shop-cart-title">Корзина'+(items.length?' <span>'+items.length+'</span>':'')+'</h2>'+
      '<button type="button" class="mt-ghost-btn" id="shop-cart-close" aria-label="Закрыть корзину" autofocus>'+winterIcon('missed')+'</button></header>'+
      (items.length?'<ul class="mt-shop-cart-list">'+rows+'</ul><footer><dl class="mt-shop-cart-totals">'+
        '<div><dt>Баланс</dt><dd>'+coinText(balance)+'</dd></div><div><dt>Итого</dt><dd>'+coinText(total)+'</dd></div></dl>'+
        (message?'<p class="mt-shop-cart-message" role="status">'+message+'</p>':'')+
        '<button type="button" class="mt-primary-btn" id="shop-cart-checkout"'+purchaseAttributes(unavailable||missing>0)+'>Купить всё</button></footer>':
        '<p class="mt-shop-cart-empty">Корзина пуста. Добавь украшения из магазина.</p>')+'</dialog>';
  }
  function renderShopCard(item,active){
    var owned=ownsStyle(item.id),equipped=active[item.kind]===item.id,locked=item.eventOnly||item.exclusive;
    var status=equipped?'Применено':owned?'В коллекции':locked?'Награда события':'';
    var price=item.price.toLocaleString('ru-RU');
    return '<article class="mt-shop-item'+(state.shopPreview===item.id?' previewing':'')+'" data-rarity="'+item.rarity+'">'+
      '<div class="mt-shop-swatch mt-'+item.id+'">'+(item.image?'<img class="mt-shop-art" src="'+escapeHtml(item.image)+'" alt="" loading="lazy" />':'<span aria-hidden="true">'+item.icon+'</span>')+
      '<span class="mt-rarity-tag">'+Features.shopRarities[item.rarity]+'</span></div>'+
      '<div class="mt-shop-item-body"><small>'+({theme:'Тема',frame:'Рамка',badge:'Значок'})[item.kind]+'</small><h2>'+escapeHtml(item.name)+'</h2><p>'+escapeHtml(item.desc)+'</p>'+
      '<div class="mt-shop-card-price">'+(status?'<span class="mt-shop-item-status'+(owned?' is-owned':'')+'">'+status+'</span>':'<b>◈ '+price+'<span class="mt-sr-only"> монет</span></b>')+'</div>'+
      '<div class="mt-shop-card-actions">'+(owned&&!equipped?'<button class="mt-primary-btn" data-shop-equip="'+item.id+'">Применить</button>':
        !owned&&!locked?renderShopCartButton(item):'')+
      '<button class="mt-ghost-btn" data-shop-preview="'+item.id+'">Примерить</button></div></div></article>';
  }
  function renderShop(){
    var style=activeStyle(state.shopPreview),balance=shopBalance(),preview=Features.shopItem(state.shopPreview);
    var query=state.shopQuery.toLocaleLowerCase('ru-RU');
    var items=Features.shopItems.filter(function(i){
      var winterReward=isWinterDecoration(i);
      var eventLocked=!!(i.exclusive||i.eventOnly);
      var visible=state.shopAvailability==='winter'?winterReward:state.shopAvailability==='owned'?ownsStyle(i.id):state.shopAvailability==='affordable'?(!eventLocked&&!ownsStyle(i.id)&&i.price<=balance):state.shopAvailability==='unowned'?(!ownsStyle(i.id)&&(!eventLocked||winterReward)):(!eventLocked||winterReward);
      return visible&&(state.shopCategory==='all'||i.kind===state.shopCategory)&&(state.shopRarity==='all'||i.rarity===state.shopRarity)&&(!query||i.name.toLocaleLowerCase('ru-RU').includes(query));
    });
    var collection=Features.shopCollections.find(function(c){return c.id===state.shopSet;});
    if(collection)collection.items.forEach(function(id){var item=Features.shopItem(id);style[item.kind]=id;});
    var rarityOrder={common:0,rare:1,epic:2,legendary:3,exclusive:4};
    var filters=renderShopFilter('shopAvailability','Показать',[['all','Все вещи'],['affordable','Хватает монет'],['unowned','Не куплено'],['owned','Моя коллекция']].concat(winterAppearance()?[['winter','Зимняя витрина']]:[]),state.shopAvailability)+
      renderShopFilter('shopRarity','Редкость',[['all','Все редкости']].concat(Object.entries(Features.shopRarities)),state.shopRarity)+
      renderShopFilter('shopSort','Порядок',[['','По умолчанию'],['rare-first','Сначала редкие'],['common-first','Сначала обычные'],['price-asc','Сначала дешевле'],['price-desc','Сначала дороже']],state.shopSort);
    var composition=[['theme','Тема'],['frame','Рамка'],['badge','Значок']].filter(function(pair){return !!Features.shopItem(style[pair[0]]);}).map(function(pair){return pair[1]+': '+escapeHtml(Features.shopItem(style[pair[0]]).name);});
    if(state.shopSort)items.sort(function(a,b){if(state.shopSort==='price-asc')return a.price-b.price;if(state.shopSort==='price-desc')return b.price-a.price;var delta=rarityOrder[a.rarity]-rarityOrder[b.rarity];return (state.shopSort==='rare-first'?-delta:delta)||a.price-b.price;});
    var previewActions='';
    if(collection)previewActions='<button class="mt-ghost-btn" id="shop-set-clear">Закончить примерку набора</button>';
    if(preview){
      if(ownsStyle(preview.id))previewActions='<button class="mt-primary-btn" id="shop-edit-profile">Оформить профиль →</button>';
      else if(preview.eventOnly||preview.exclusive)previewActions='<span class="mt-shop-item-status">Награда зимнего события</span>';
      else previewActions=renderShopCartButton(preview);
      previewActions+='<button class="mt-ghost-btn" id="shop-preview-clear">Закончить примерку</button>';
    }
    var fitting=collection||preview;
    var previewPanel='<div class="mt-shop-preview mt-shop-fitting'+(fitting?' is-fitting':'')+styleClasses(style)+'" tabindex="-1" aria-labelledby="shop-fitting-title">'+
      '<h2 id="shop-fitting-title">'+(collection?escapeHtml(collection.name):preview?escapeHtml(preview.name):'Твой профиль')+'</h2>'+
      '<div class="mt-shop-preview-person"><div class="mt-shop-avatar">'+avatarHtml(state.profile)+'</div><div><strong>'+escapeHtml(displayNick())+'</strong>'+styleBadge(style)+'</div></div>'+
      (composition.length&&fitting?'<p class="mt-preview-composition">'+composition.join(' · ')+'</p>':'')+
      (fitting?'<div class="mt-shop-preview-actions">'+previewActions+'</div>':'')+
      (state.shopNotice?'<p class="mt-shop-notice" role="status">'+escapeHtml(state.shopNotice)+'</p>':'')+'</div>';
    var scopes='';
    if(winterAppearance()){
      scopes='<nav class="mt-shop-scopes" aria-label="Витрины">'+[['all','Все'],['owned','Мои'],['affordable','По карману'],['winter','❄ Зима']].map(function(pair){
        return '<button type="button" data-shop-scope="'+pair[0]+'" aria-pressed="'+(state.shopAvailability===pair[0])+'">'+pair[1]+'</button>';
      }).join('')+'</nav>';
      previewPanel=fitting?'<dialog id="shop-try-on" aria-labelledby="shop-fitting-title"><button type="button" aria-label="Закрыть примерку" id="try-close">×</button>'+previewPanel+'</dialog>':
        (state.shopNotice?'<p class="mt-shop-notice" role="status">'+escapeHtml(state.shopNotice)+'</p>':'');
    }
    var categories=[['all','Всё','bag'],['theme','Темы','theme'],['frame','Рамки','frame'],['badge','Значки','star']];
    var filterCount=Number(state.shopAvailability!=='all')+Number(state.shopRarity!=='all')+Number(!!state.shopSort);
    var filterRow='<div class="mt-shop-filter-row">'+filters+'</div>';
    if(winterAppearance())filterRow='<details class="mt-shop-more"'+(state.shopFiltersOpen?' open':'')+'><summary>Фильтры'+(filterCount?' · '+filterCount:'')+'</summary>'+scopes+filterRow+'</details>';
    var narrowed=state.shopCategory!=='all'||state.shopAvailability!=='all'||state.shopRarity!=='all'||!!state.shopSort||!!query;
    var active=activeStyle();
    return '<section class="mt-shop-page mt-shop-redesign"><header class="mt-shop-heading"><div>'+
      '<button id="shop-back" class="mt-ghost-btn">← Профиль</button><h1>Магазин оформления</h1></div>'+
      '<div class="mt-shop-wallet"><small>Монеты</small><b>'+coinText(balance)+'</b></div>'+(winterAppearance()?'':'</header>')+
      '<button type="button" class="mt-ghost-btn mt-shop-cart-open" id="shop-cart-open" aria-haspopup="dialog">'+
      '<span>'+winterIcon('bag')+' Корзина <b>'+state.shopCart.length+'</b></span><strong>'+
      coinText(state.shopCart.map(Features.shopItem).filter(isShopProduct).reduce(function(sum,item){return sum+item.price;},0))+'</strong></button>'+
      (winterAppearance()?'</header>':'')+renderShopCart(balance)+
      (winterAppearance()?previewPanel:'<div class="mt-shop-spotlight">'+previewPanel+'<p class="mt-shop-explain">Примерка бесплатна. Купленные украшения остаются в коллекции.</p></div>')+
      '<div class="mt-shop-controls"><nav class="mt-shop-filters" aria-label="Категории магазина">'+categories.map(function(c){
        return '<button type="button" data-shop-category="'+c[0]+'" aria-pressed="'+(state.shopCategory===c[0])+'">'+winterIcon(c[2])+'<span>'+c[1]+'</span></button>';
      }).join('')+'</nav><form id="shop-search-form" class="mt-shop-search" role="search" aria-label="Поиск украшений">'+
      '<input class="mt-input" id="shop-search" type="search" maxlength="80" aria-label="Название украшения" placeholder="Найти украшение" value="'+escapeHtml(state.shopQuery)+'">'+
      '<button class="mt-ghost-btn" type="submit">Найти</button></form>'+filterRow+'</div>'+
      (state.shopAvailability==='winter'?'<div class="mt-festive-shop"><strong>Зимняя витрина</strong><span>Украшения из события «Зимняя сказка»</span></div>':renderCollections())+'<div class="mt-shop-results"><h2>Украшения <span>'+items.length+'</span></h2>'+(narrowed?'<button type="button" class="mt-ghost-btn" id="shop-reset">Сбросить фильтры</button>':'')+'</div>'+
      '<div class="mt-shop-grid">'+(items.length?items.map(function(item){return renderShopCard(item,active);}).join(''):
        '<p class="mt-shop-empty">По этим фильтрам украшений нет.</p>')+'</div>'+
      '<details class="mt-shop-info"><summary>Как получить монеты</summary><p>За каждый полученный XP начисляется 1 монета. Покупки не снижают опыт и ранг.</p></details></section>';
  }
  function attachShopHandlers(){
    var app=document.getElementById('app');
    function bind(id,fn){var el=document.getElementById(id);if(el)el.addEventListener('click',fn);}
    bind('account-settings-open',openAccountSettings);
    bind('account-settings-back',closeAccountSettings);
    bind('gift-calendar-export',exportGiftCalendar);
    function savePrefs(){
      persistKey(UI_SETTINGS_KEY,uiSettings).catch(function(){showToast('Не удалось сохранить настройки');});
    }
    app.querySelectorAll('[data-pref]').forEach(function(el){
      el.onchange=function(){uiSettings[el.dataset.pref]=el.value;savePrefs();};
    });
    app.querySelectorAll('[data-move-tab]').forEach(function(btn){
      btn.onclick=function(){
        var order=uiSettings.order,i=order.indexOf(btn.dataset.moveTab),j=i+Number(btn.dataset.step);
        if(!order[j])return;
        order.splice(j,0,order.splice(i,1)[0]);savePrefs();render();
        document.getElementById('tab-order').open=true;
      };
    });
    var resetPrefs=app.querySelector('#reset-personal');
    if(resetPrefs)resetPrefs.onclick=function(){
      Object.assign(uiSettings,personalPrefs());applyUiSettings();savePrefs();render();
    };
    app.querySelectorAll('[data-ui-setting]').forEach(function(el){el.addEventListener('change',function(){var key=el.getAttribute('data-ui-setting');uiSettings[key]=el.checked;applyUiSettings();if(key==='reduceMotion')cacheLaunchMotionPreference();if(key==='fullscreenMode')applyFullscreenPreference(true);persistKey(UI_SETTINGS_KEY,uiSettings).catch(function(){});if(key==='chapterAlerts')checkChapterUpdates();if(key==='hideWinterWidget'||key==='chapterAlerts'||key==='giftReminder')render();});});
    app.querySelectorAll('[data-appearance]').forEach(function(el){el.addEventListener('click',function(){uiSettings.appearance=el.getAttribute('data-appearance');applyUiSettings();persistKey(UI_SETTINGS_KEY,uiSettings).catch(function(){});render();});});
    bind('season-event-open',function(){var live=liveEvent();state.tab='journey';state.journeyUI.section=live?live.id:'archive';state.journeyUI.archiveEvent=live?null:'halloween';render();window.scrollTo(0,0);});
    bind('season-settings-open',openAccountSettings);
    function openProfileShop(category){
      state.shopOpen=true;
      state.shopNotice='';
      state.shopQuery='';
      state.shopRarity='all';
      state.shopCartOpen=false;
      state.shopCategory=category==='owned'?'all':category;
      state.shopAvailability=category==='owned'?'owned':'all';
      render();
      window.scrollTo(0,0);
    }
    bind('shop-open',function(){openProfileShop('all');});
    app.querySelectorAll('[data-profile-shop]').forEach(function(button){
      button.onclick=function(){openProfileShop(button.dataset.profileShop);};
    });
    app.querySelectorAll('[data-open-updates]').forEach(function(button){
      button.onclick=function(){
        state.showChangelog=true;
        state.notifTab='changelog';
        markChangelogSeen();
        render();
        window.scrollTo(0,0);
      };
    });
    app.querySelectorAll('[data-profile-achievements]').forEach(function(button){
      button.onclick=function(){state.tab='journey';state.journeyUI.section='achievements';render();};
    });
    bind('shop-back',closeProfileShop);
    attachShopCartHandlers(app);
    var search=document.getElementById('shop-search-form');
    if(search)search.addEventListener('submit',function(event){
      event.preventDefault();state.shopQuery=document.getElementById('shop-search').value.trim();render();document.getElementById('shop-search').focus();
    });
    bind('shop-reset',function(){
      state.shopQuery='';state.shopCategory='all';state.shopAvailability='all';state.shopRarity='all';state.shopSort='';
      render();document.getElementById('shop-search').focus();
    });
    var shopMore=app.querySelector('.mt-shop-more');
    if(shopMore)shopMore.ontoggle=function(){if(shopMore.isConnected)state.shopFiltersOpen=shopMore.open;};
    app.querySelectorAll('[data-shop-scope]').forEach(function(button){
      button.onclick=function(){
        state.shopAvailability=button.dataset.shopScope;
        render();
        app.querySelector('[data-shop-scope="'+state.shopAvailability+'"]').focus({preventScroll:true});
      };
    });
    var fittingDialog=app.querySelector('#shop-try-on');
    if(fittingDialog){
      function closeFitting(){app.querySelector(state.shopSet?'#shop-set-clear':'#shop-preview-clear').click();}
      fittingDialog.oncancel=function(e){e.preventDefault();closeFitting();};
      bind('try-close',closeFitting);
      fittingDialog.showModal();
    }
    bind('shop-set-clear',function(){
      var id=state.shopSet;
      state.shopSet=null;render();
      var trigger=app.querySelector('[data-set-preview="'+id+'"]');
      if(trigger){trigger.closest('details').open=true;trigger.focus();}
    });
    app.querySelectorAll('[data-set-preview]').forEach(function(el){el.addEventListener('click',function(){state.shopSet=el.getAttribute('data-set-preview');state.shopPreview=null;render();app.querySelector('.mt-shop-fitting').focus();});});
    bind('recap-download',function(){
      var btn=document.getElementById('recap-download'),key=String(state.awardsYear);if(!/^\d{4}$/.test(key)||Number(key)>=new Date().getFullYear())return;btn.disabled=true;btn.textContent='Готовим карточку…';
      Features.createMonthlyCard(recapData(key),displayNick(),key+' · Итоги года').then(function(blob){var url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='AM-Tracker-'+key+'.png';document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(url);},1000);btn.textContent='Сохранить итог в PNG';}).catch(function(){btn.textContent='Не удалось создать PNG — повторить';}).finally(function(){btn.disabled=false;});
    });
    bind('shop-preview-clear',function(){var id=state.shopPreview;state.shopPreview=null;render();var trigger=app.querySelector('[data-shop-preview="'+id+'"]');(trigger||document.getElementById('shop-search')).focus();});
    bind('shop-edit-profile',function(){var item=Features.shopItem(state.shopPreview);state.shopOpen=false;state.shopPreview=null;state.profileEdit=true;state.profileDraft=sanitizeProfile(state.profile);if(item&&ownsStyle(item.id)){state.profileDraft.style=Features.cleanStyle(state.profileDraft.style);state.profileDraft.style[item.kind]=item.id;}render();window.scrollTo(0,0);});
    app.querySelectorAll('[data-shop-filter]').forEach(function(button){
      if(button.getAttribute('aria-pressed')==='true')button.closest('details').querySelector('summary').setAttribute('data-current-shop-filter',button.dataset.shopFilter);
      button.addEventListener('click',function(){
        state[button.dataset.shopFilter]=button.dataset.shopValue;
        render();
        document.querySelector('[data-current-shop-filter="'+button.dataset.shopFilter+'"]').focus({preventScroll:true});
      });
    });
    app.querySelectorAll('[data-shop-category]').forEach(function(el){el.addEventListener('click',function(){state.shopCategory=el.dataset.shopCategory;render();app.querySelector('[data-shop-category="'+state.shopCategory+'"]').focus({preventScroll:true});});});
    app.querySelectorAll('[data-shop-preview]').forEach(function(el){el.addEventListener('click',function(){state.shopSet=null;state.shopPreview=el.getAttribute('data-shop-preview');state.shopNotice='';render();app.querySelector('.mt-shop-fitting').focus();});});
    app.querySelectorAll('[data-shop-equip]').forEach(function(button){
      button.onclick=async function(){
        var item=Features.shopItem(button.dataset.shopEquip);
        if(!item||!ownsStyle(item.id))return;
        button.disabled=true;
        var profile=sanitizeProfile(state.profile);
        profile.style=Features.cleanStyle(profile.style);
        profile.style[item.kind]=item.id;
        try{
          await persistKey(PROFILE_STORAGE_KEY,profile);
          state.profile=profile;
          syncPing();
          state.shopNotice='Применено: '+item.name;
        }catch(error){state.shopNotice='Оформление не удалось сохранить. Попробуй ещё раз.';}
        render();
      };
    });
  }


  function attachShopCartHandlers(app){
    var open=app.querySelector('#shop-cart-open');
    if(!open)return;
    open.onclick=function(){state.shopCartOpen=true;render();};
    app.querySelectorAll('[data-shop-cart-toggle]').forEach(function(button){
      button.onclick=function(){
        var id=button.dataset.shopCartToggle,item=Features.shopItem(id);
        if(!isShopProduct(item)||ownsStyle(id))return;
        state.shopCart=state.shopCart.includes(id)?state.shopCart.filter(function(value){return value!==id;}):state.shopCart.concat(id);
        saveShopCart();
        var area=button.closest('.mt-shop-fitting')?'.mt-shop-fitting':'.mt-shop-grid';
        if(button.closest('#shop-try-on')){state.shopPreview=null;area='.mt-shop-grid';}
        render();
        (app.querySelector(area+' [data-shop-cart-toggle="'+id+'"]')||app.querySelector('#shop-cart-open')).focus({preventScroll:true});
      };
    });
    var dialog=app.querySelector('#shop-cart-dialog');
    if(!dialog)return;
    function close(){
      state.shopCartOpen=false;
      render();
      app.querySelector('#shop-cart-open').focus({preventScroll:true});
    }
    dialog.querySelector('#shop-cart-close').onclick=close;
    dialog.addEventListener('cancel',function(event){event.preventDefault();close();});
    dialog.addEventListener('click',function(event){if(event.target===dialog)close();});
    dialog.querySelectorAll('[data-shop-cart-remove]').forEach(function(button,index){
      button.onclick=function(){
        state.shopCart=state.shopCart.filter(function(id){return id!==button.dataset.shopCartRemove;});
        saveShopCart();
        render();
        var rows=app.querySelectorAll('[data-shop-cart-remove]');
        (rows[Math.min(index,rows.length-1)]||app.querySelector('#shop-cart-close')).focus();
      };
    });
    var checkout=dialog.querySelector('#shop-cart-checkout');
    if(checkout)checkout.onclick=function(){
      var ids=state.shopCart;
      var bought=ids.length===1?buyShopItem(ids[0]):buyShopItems(ids);
      if(!bought){render();return;}
      state.shopCart=[];
      saveShopCart();
      close();
    };
    dialog.showModal();
  }

  var UI_SETTINGS_KEY='manhwa-tracker:ui-settings:v1';
  function closeProfileShop(){
    if(backToRoute(function(route){return route.tab==='profile'&&!route.shop&&!route.settings;}))return;
    state.shopOpen=false;state.shopPreview=null;state.shopSet=null;state.shopCartOpen=false;
    render();
    window.scrollTo(0,0);
  }
  function openAccountSettings(){
    if(state.accountSettings)return;
    state.settingsReturn={tab:state.tab,scroll:window.scrollY||0};
    state.tab='profile';state.accountSettings=true;state.profileEdit=false;state.profileDraft=null;state.shopOpen=false;render();window.scrollTo(0,0);
  }
  function closeAccountSettings(){
    var previous=state.settingsReturn||{tab:'profile',scroll:0};
    if(backToRoute(function(route){return route.tab===previous.tab&&!route.settings;},function(){
      state.settingsReturn=null;
      window.scrollTo(0,previous.scroll);
    }))return;
    state.accountSettings=false;state.settingsReturn=null;state.acct.confirmDelete=false;state.profileEdit=false;state.profileDraft=null;
    state.tab=previous.tab;render();window.scrollTo(0,previous.scroll);
  }
  var uiSettings={reduceMotion:false,largeText:false,eventEffects:true,hideWinterWidget:false,hideSpoilers:true,chapterAlerts:false,giftReminder:true,giftStartup:true,fullscreenMode:false,appearance:'auto'};
  var phoneTabs={library:'Библиотека',catalog:'Каталог',journey:'Прогресс',awards:'Премия',profile:'Профиль'};
  var phoneOptions={
    startTab:['При запуске',Object.assign({auto:'По умолчанию'},phoneTabs)],
    defaultSort:['Сортировка библиотеки',{recent:'Недавние',rating:'По оценке',title:'По названию',completed:'По дате завершения'}],
    holdMode:['Удержание карточки',{menu:'Быстрые действия',rate:'К оценке в библиотеке',off:'Выключено'}]
  };
  var phoneFlags={compact:'Компактные отступы',skipTrashPrompt:'Из быстрого меню в корзину без подтверждения',
    hideSnow:'Скрыть снег',hideGarland:'Скрыть гирлянду',hideCriteria:'Скрыть средние баллы в профиле',
    hideGenres:'Скрыть любимые жанры в профиле',hideReviews:'Скрыть рецензии в профиле'};
  function personalPrefs(raw){
    raw=raw||{};
    var ids=Object.keys(phoneTabs);
    var order=Array.isArray(raw.order)?raw.order.filter(function(k){return ids.includes(k);}):[];
    var prefs={order:Array.from(new Set(order.concat(ids)))};
    Object.keys(phoneOptions).forEach(function(k){
      var keys=Object.keys(phoneOptions[k][1]);
      prefs[k]=keys.includes(raw[k])?raw[k]:keys[0];
    });
    Object.keys(phoneFlags).forEach(function(k){prefs[k]=raw[k]===true;});
    return prefs;
  }
  Object.assign(uiSettings,personalPrefs());
  function renderPhoneSettings(){
    return '<section class="mt-settings-card mt-prefs"><h2>Персонализация</h2><p>На этом устройстве. Стартовая вкладка и сортировка применятся при следующем запуске.</p>'+
      Object.entries(phoneOptions).map(function(pair){
        var k=pair[0],option=pair[1];
        return '<label>'+option[0]+'<select data-pref="'+k+'">'+Object.entries(option[1]).map(function(item){
          return '<option value="'+item[0]+'"'+(uiSettings[k]===item[0]?' selected':'')+'>'+item[1]+'</option>';
        }).join('')+'</select></label>';
      }).join('')+
      '<details id="tab-order"><summary>Порядок вкладок</summary>'+uiSettings.order.map(function(id,i){
        return '<div><strong>'+phoneTabs[id]+'</strong>'+[-1,1].map(function(step){
          return '<button data-move-tab="'+id+'" data-step="'+step+'" aria-label="'+phoneTabs[id]+(step<0?' левее':' правее')+'"'+
            (uiSettings.order[i+step]?'':' disabled')+'>'+(step<0?'↑':'↓')+'</button>';
        }).join('')+'</div>';
      }).join('')+'</details>'+
      Object.entries(phoneFlags).map(function(pair){
        return '<label class="mt-setting-toggle"><strong>'+pair[1]+'</strong><input type="checkbox" data-ui-setting="'+pair[0]+'"'+(uiSettings[pair[0]]?' checked':'')+'></label>';
      }).join('')+'<button class="mt-ghost-btn" id="reset-personal">Сбросить персонализацию</button></section>';
  }
  function activeAppearance(){
    if(uiSettings.appearance!=='auto')return uiSettings.appearance;
    var now=new Date(),time=now.getTime(),month=now.getMonth();
    if(Features.halloweenWindow(time).active)return 'halloween';
    if(Features.winterWindow(time).active||month>=10||month<=1)return 'winter';
    return 'glow';
  }
  function halloweenAppearance(){return activeAppearance()==='halloween';}
  function winterAppearance(){return activeAppearance()==='winter';}
  var cachedLaunchTheme;
  function applyUiSettings(){
    var root=document.documentElement;
    if(!root)return;
    var appearance=activeAppearance();
    if (cachedLaunchTheme !== uiSettings.appearance) {
      cachedLaunchTheme = uiSettings.appearance;
      try { appLocalStorage().setItem('mt-launch-theme', cachedLaunchTheme); } catch {}
    }
    Object.keys(phoneFlags).forEach(function(k){root.classList.toggle('mt-'+k,uiSettings[k]);});
    root.classList.toggle('mt-reduce-motion',uiSettings.reduceMotion);
    root.classList.toggle('mt-large-text',uiSettings.largeText);
    root.classList.toggle('mt-halloween-site',appearance==='halloween');
    root.classList.toggle('mt-winter-site',appearance==='winter');
    root.classList.toggle('mt-skin-glow',appearance==='glow');
    var themeColor=document.querySelector('meta[name="theme-color"]');
    if(themeColor)themeColor.setAttribute('content',{classic:'#131216',glow:'#0e0c13',halloween:'#12151b',winter:'#101a28'}[appearance]);
    var icon=document.querySelector('link[rel="icon"]');
    var iconPath=appearance==='winter'?'icons/icon-winter-temp.svg':'icons/mark.svg';
    if(icon&&icon.getAttribute('href')!==iconPath)icon.setAttribute('href',iconPath);
    syncWinterAtmosphere();
  }
  function cacheLaunchMotionPreference(){
    try {
      if(uiSettings.reduceMotion)appLocalStorage().setItem('mt-reduce-motion-launch','1');
      else appLocalStorage().removeItem('mt-reduce-motion-launch');
    } catch (e) {}
  }
  function cacheFullscreenPreference(){
    try {
      if(uiSettings.fullscreenMode)appLocalStorage().setItem('mt-fullscreen-launch','1');
      else appLocalStorage().removeItem('mt-fullscreen-launch');
    } catch (e) {}
  }
  function applyFullscreenPreference(userInitiated){
    cacheFullscreenPreference();
    if(window.AndroidBridge&&typeof window.AndroidBridge.setFullscreen==='function'){
      window.AndroidBridge.setFullscreen(!!uiSettings.fullscreenMode);
      return;
    }
    if(!userInitiated)return;
    if(uiSettings.fullscreenMode){
      if(!document.fullscreenElement&&document.documentElement.requestFullscreen){
        document.documentElement.requestFullscreen({navigationUI:'hide'}).catch(function(){});
      }
    }else if(document.fullscreenElement&&document.exitFullscreen){
      document.exitFullscreen().catch(function(){});
    }
  }
  function sanitizeUiSettings(raw){
    raw=isPlainObject(raw)?raw:{};
    var clean={reduceMotion:!!raw.reduceMotion,largeText:!!raw.largeText,eventEffects:raw.eventEffects!==false,
      hideWinterWidget:!!raw.hideWinterWidget,hideSpoilers:raw.hideSpoilers!==false,chapterAlerts:!!raw.chapterAlerts,
      giftReminder:raw.giftReminder!==false,giftStartup:raw.giftStartup===undefined?raw.giftReminder!==false:raw.giftStartup!==false,
      fullscreenMode:!!raw.fullscreenMode,appearance:['auto','glow','classic','halloween','winter'].includes(raw.appearance)?raw.appearance:'auto'};
    Object.assign(clean,personalPrefs(raw));
    return clean;
  }
  function loadUiSettings(){return readKey(UI_SETTINGS_KEY).then(function(raw){uiSettings=sanitizeUiSettings(raw);applyUiSettings();cacheLaunchMotionPreference();applyFullscreenPreference(false);});}
  function renderAppearanceSettings(){return '<section class="mt-settings-card"><h2>Облик приложения</h2><p>Выбранный облик действует во всех разделах на этом устройстве.</p><div class="mt-appearance-options">'+[['auto','◐','По сезону','Зимняя сказка и другие сезонные события включаются автоматически.'],['winter','❄','Зимняя сказка','Снег, гирлянды и золотые акценты.'],['glow','◈','Сияние','Свет от обложек, крупные цифры и фразы оценок.'],['classic','✦','Классический','Прежний вид: привычная лавандовая палитра и спокойные панели.'],['halloween','☾','Ночь историй','Лунный особняк, медные акценты и свет фонарей.']].map(function(x){return '<button type="button" data-appearance="'+x[0]+'" aria-pressed="'+(uiSettings.appearance===x[0])+'"><span class="mt-appearance-art '+x[0]+'" aria-hidden="true">'+(x[0]==='winter'?'<img src="assets/shop/winter-mobile-forest.svg" loading="lazy" alt="">':'')+'<span class="mt-mini-screen"><i>'+x[1]+' AM</i><span><i></i><i></i><i></i></span></span></span><span><strong>'+x[2]+'</strong><small>'+x[3]+'</small></span><b aria-hidden="true">'+(uiSettings.appearance===x[0]?'✓':'')+'</b></button>';}).join('')+'</div></section>';}
  function patchDataHealth(st){
    var el=document.getElementById('data-health');if(!el)return;
    var local=Object.keys(failedWrites).length?'Есть ошибки сохранения':pendingStorageWrites?'Сохранение…':'Все изменения сохранены';
    el.innerHTML='<dl class="mt-data-health"><div><dt>На этом устройстве</dt><dd>'+local+'</dd></div><div><dt>Облако</dt><dd>'+escapeHtml(st.signedIn?acctStatusShort(st):'Не подключено — данные только на этом устройстве')+'</dd></div><div><dt>Ждут отправки</dt><dd>'+(st.signedIn?Number(st.pending)||0:'—')+'</dd></div><div><dt>Последняя синхронизация</dt><dd>'+escapeHtml(st.lastSync?new Date(st.lastSync).toLocaleString('ru-RU'):'Ещё не было')+'</dd></div></dl><p class="mt-feature-hint">Резервная копия — отдельный файл. Облако синхронизирует изменения, в том числе удаления.</p>';
  }
  function previewBackup(filename,parsed,list,skipped,message){
    return new Promise(function(resolve){
      var dialog=document.createElement('dialog');dialog.className='mt-backup-preview';dialog.setAttribute('aria-labelledby','backup-preview-title');
      var entries=list.reduce(function(n,m){return n+Features.journal(m.journal).length;},0);
      var date=parsed.exportedAt&&Number.isFinite(Date.parse(parsed.exportedAt))?new Date(parsed.exportedAt).toLocaleString('ru-RU'):'Дата неизвестна · старый формат';
      dialog.innerHTML='<form method="dialog"><header><span class="mt-section-eyebrow">ПРОВЕРЬ ПЕРЕД ВОССТАНОВЛЕНИЕМ</span><h2 id="backup-preview-title">Содержимое копии</h2><p>'+escapeHtml(filename)+'</p><small>'+escapeHtml(date)+'</small></header><div class="mt-map-summary"><div><strong>'+list.length+'</strong><span>тайтлов</span></div><div><strong>'+entries+'</strong><span>записей глав</span></div><div><strong>'+skipped+'</strong><span>пропущено</span></div></div><p>'+escapeHtml(message)+'</p><details><summary>Тайтлы в файле</summary><ul>'+list.slice(0,100).map(function(m){return '<li>'+escapeHtml(displayTitle(m))+'</li>';}).join('')+'</ul>'+(list.length>100?'<p>И ещё '+(list.length-100)+' тайтлов</p>':'')+'</details><button type="button" id="backup-before-restore" class="mt-ghost-btn">Скачать текущую копию</button><label class="mt-restore-check"><input type="checkbox" id="backup-ack"> Я понимаю, что текущая библиотека будет заменена</label><footer><button class="mt-ghost-btn" value="cancel">Отмена</button><button class="mt-primary-btn" id="backup-accept" value="restore" disabled>Восстановить</button></footer></form>';
      document.body.appendChild(dialog);
      dialog.querySelector('#backup-ack').onchange=function(e){dialog.querySelector('#backup-accept').disabled=!e.target.checked;};
      dialog.querySelector('#backup-before-restore').onclick=function(){var btn=document.getElementById('export-btn');if(btn)btn.click();};
      dialog.addEventListener('close',function(){var accepted=dialog.returnValue==='restore'&&dialog.querySelector('#backup-ack').checked;dialog.remove();resolve(accepted);});
      dialog.showModal();
    });
  }
  /* ---------- import of reading lists (AniList username / MAL XML) ---------- */
  var LIST_IMPORT_LIMIT = 1500;
  var listImport = { user: "", loading: false, error: "", source: "", fresh: [], known: 0, cut: false };
  var LIST_IMPORT_QUERY = "query($u:String){MediaListCollection(userName:$u,type:MANGA){lists{entries{status progress score(format:POINT_10) media{id title{romaji english native} synonyms coverImage{large color} genres countryOfOrigin}}}}}";

  function renderListImport() {
    var li = listImport;
    var summary = "";
    if (li.fresh.length || li.known) {
      summary = '<div class="mt-list-import-summary" role="status"><strong>' + li.source + ': найдено ' + (li.fresh.length + li.known) + '</strong>' +
        '<span>Новых: ' + li.fresh.length + ' · уже в библиотеке: ' + li.known + (li.cut ? ' · взяты первые ' + LIST_IMPORT_LIMIT : '') + '</span>' +
        (li.fresh.length
          ? '<div class="mt-form-row"><button class="mt-primary-btn" id="list-import-confirm" style="flex:1">Добавить ' + li.fresh.length + '</button><button class="mt-ghost-btn" id="list-import-cancel">Отмена</button></div>' +
            '<small>Ничего не заменяется и не удаляется. Оценки не переносятся — они запишутся в заметку к тайтлу, а оценить его можно по своим критериям.</small>'
          : '<button class="mt-ghost-btn" id="list-import-cancel">Закрыть</button>') +
        '</div>';
    }
    return '<div class="mt-paper mt-profile-backup mt-list-import"><div class="mt-panel-title">Перенос списка из других сервисов</div>' +
      '<div class="mt-backup-text">Добавь тайтлы из AniList или MyAnimeList в свою библиотеку: статусы сохранятся, существующие записи не тронем.</div>' +
      '<label class="mt-field-label" for="list-import-user">Ник на AniList (профиль должен быть открытым)</label>' +
      '<div class="mt-form-row"><input class="mt-input" id="list-import-user" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="40" placeholder="Например, Artem" value="' + escapeHtml(li.user) + '" style="flex:1" />' +
      '<button class="mt-ghost-btn" id="list-import-fetch"' + (li.loading ? ' disabled' : '') + '>' + (li.loading ? 'Загружаю…' : 'Загрузить') + '</button></div>' +
      '<button class="mt-ghost-btn" id="list-import-file-btn" style="width:100%">⭱ Файл MAL или AniList (XML)</button>' +
      '<input type="file" id="list-import-file" accept=".xml,text/xml,application/xml" style="display:none" />' +
      (li.error ? '<p class="mt-list-import-error" role="alert">' + escapeHtml(li.error) + '</p>' : '') + summary + '</div>';
  }

  function renderBackupButtons(){
    return '<div class="mt-form-row"><button type="button" class="mt-ghost-btn" id="export-btn">Сохранить в файл</button>'+
      '<button type="button" class="mt-ghost-btn" id="import-btn">Загрузить из файла</button></div>'+
      '<input type="file" id="import-file-input" accept="application/json" hidden>';
  }
  function renderBackupSettings(){
    return '<section class="mt-settings-card"><h2>Сохранение и синхронизация</h2><div id="data-health"></div></section><div class="mt-paper mt-profile-backup"><div class="mt-panel-title">Резервная копия</div>' +
      '<div class="mt-backup-text">Сохрани JSON-файл, чтобы перенести данные на другое устройство или восстановить их после очистки браузера. В копии могут быть личные заметки, рецензии и аватар; файл не зашифрован — храни его приватно.</div>' +
      renderBackupButtons() +
      "</div>" + renderListImport();
  }
  function renderDesignReminders(){
    return '<section class="mt-settings-card"><h2>Напоминания</h2><label class="mt-setting-toggle"><span><strong>Обновления глав</strong><small>Проверять число глав в AniList при открытом приложении.</small></span><input type="checkbox" data-ui-setting="chapterAlerts"'+(uiSettings.chapterAlerts?' checked':'')+'></label>'+
      '<label class="mt-setting-toggle"><span><strong>Подарок дня · 18:00</strong><small>Показывать напоминание в уведомлениях сайта.</small></span><input type="checkbox" data-ui-setting="giftReminder"'+(uiSettings.giftReminder?' checked':'')+'></label>'+
      '<label class="mt-setting-toggle"><span><strong>Подарок при запуске</strong><small>Показывать окно подарка при первом входе за день.</small></span><input type="checkbox" data-ui-setting="giftStartup"'+(uiSettings.giftStartup?' checked':'')+'></label><button type="button" class="mt-ghost-btn" id="gift-calendar-export">Добавить подарки в календарь телефона</button></section>';
  }
  function exportGiftCalendar(){
    var now=new Date(),start=Features.winterWindow(now.getTime()).start;
    var date=new Date(start);date.setHours(18,0,0,0);
    var events=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//AM Tracker//Winter Tale//RU','CALSCALE:GREGORIAN'];
    for(var day=1;day<=31;day++){
      date.setDate(day);
      if(date<now||state.winter.opened.includes(day))continue;
      var dateKey=String(date.getFullYear())+pad2(date.getMonth()+1)+pad2(day);
      events.push('BEGIN:VEVENT','UID:amtracker-winter-'+dateKey+'@amtracker','DTSTAMP:'+new Date().toISOString().replace(/[-:]|\.\d{3}/g,''),'DTSTART:'+dateKey+'T180000','DURATION:PT10M','SUMMARY:AM Tracker · Подарок дня','BEGIN:VALARM','ACTION:DISPLAY','TRIGGER:PT0M','DESCRIPTION:Открой окно зимнего календаря','END:VALARM','END:VEVENT');
    }
    if(events.length===4){showToast('В этом сезоне не осталось будущих напоминаний');return;}
    events.push('END:VCALENDAR','');
    var url=URL.createObjectURL(new Blob([events.join('\r\n')],{type:'text/calendar;charset=utf-8'})),link=document.createElement('a');
    link.href=url;link.download='AM-Tracker-advent.ics';document.body.appendChild(link);link.click();link.remove();
    setTimeout(function(){URL.revokeObjectURL(url);},1000);
  }
  function renderSettings(){
    return '<section class="mt-account-settings mt-settings-page"><button class="mt-ghost-btn" id="account-settings-back">← Назад</button><header><h1>Настройки</h1></header>'+
      ('<section class="mt-settings-card"><button class="mt-primary-btn" id="prof-edit">Редактировать профиль</button></section>')+
      renderPhoneSettings()+renderAppearanceSettings()+'<section class="mt-settings-card"><h2>Интерфейс</h2><p>Эти настройки сохраняются на этом устройстве.</p>'+
      [['reduceMotion','Меньше анимаций','Спокойные переходы без движения.'],['largeText','Крупнее текст','Увеличенные подписи, описания и поля ввода.'],['hideSpoilers','Скрывать спойлеры','Сворачивать помеченные заметки в дневнике.'],['eventEffects','Эффекты зимнего события','Снег, анимации и звуки наград.'],['hideWinterWidget','Скрыть виджет зимнего события','Убрать карточку «Зимняя сказка» над библиотекой.'],['fullscreenMode','Полноэкранный режим','Скрывать системные панели Android при запуске. В браузере включается после нажатия.']].map(function(o){return '<label class="mt-setting-toggle"><span><strong>'+o[1]+'</strong><small>'+o[2]+'</small></span><input type="checkbox" data-ui-setting="'+o[0]+'"'+(uiSettings[o[0]]?' checked':'')+' /></label>';}).join('')+'</section>'+
      renderDesignReminders()+
      '<section class="mt-settings-card mt-settings-account"><h2>Аккаунт</h2>'+(renderAccountStrip()||'<p>Подключение аккаунта сейчас недоступно. Локальные данные остаются на устройстве.</p>')+'</section>'+
      renderTestProfileEntry()+renderErrorBanner()+renderBackupSettings()+'<button type="button" class="mt-ghost-btn" data-open-updates>Журнал обновлений →</button></section>';
  }


  function recapData(key){return Features.monthlyRecap(key,state.manhwas,state.activityLog,state.unlockedAchievements,ACHIEVEMENTS,XP_VALUES,average);}
  function renderAnnualRecap(year){
    if(year>=new Date().getFullYear())return '';var key=String(year),d=recapData(key);
    return '<section class="mt-paper mt-month-recap"><span class="mt-section-eyebrow">ТВОЯ ИСТОРИЯ / ИТОГИ ГОДА</span><h2>Твой '+year+' год в историях</h2><div class="mt-recap-stats">'+[[d.chapters,'глав в дневнике'],[d.finished,'завершено тайтлов'],[d.goals,'выполнено целей'],[d.xp,'XP и монет заработано']].map(function(x){return '<div><strong>'+x[0]+'</strong><span>'+x[1]+'</span></div>';}).join('')+'</div><div class="mt-recap-highlight"><small>ВЫСШАЯ ОЦЕНКА ГОДА</small><strong>'+escapeHtml(d.best?d.best.title:'Пока нет оценённых тайтлов')+'</strong>'+(d.best?'<span>'+Math.round(d.best.score)+' / 100</span>':'')+'</div><div class="mt-recap-highlight"><small>ЛЮБИМАЯ ГЛАВА</small><strong>'+escapeHtml(d.chapterBest?d.chapterBest.title:'Пока нет оценок глав')+'</strong>'+(d.chapterBest?'<span>Глава '+d.chapterBest.chapter+' · '+d.chapterBest.rating+' / 10</span>':'')+'</div><p class="mt-feature-hint">По сохранённой истории: главы учитываются по записям дневника. Старые удалённые записи могут не попасть в итог. При равных оценках показан один из лидеров.</p><button class="mt-primary-btn" id="recap-download">Сохранить итог в PNG</button></section>';
  }
  function renderReadingInsights(){
    var months=[],now=new Date(),chapterKeys={},totalEntries=0,activeDays={},monthShort=['янв','фев','мар','апр','май','июн','июл','авг','сен','окт','ноя','дек'];
    for(var i=5;i>=0;i--){var d=new Date(now.getFullYear(),now.getMonth()-i,1);months.push({key:d.getFullYear()+'-'+pad2(d.getMonth()+1),label:monthShort[d.getMonth()],count:0});}
    var byMonth={};months.forEach(function(m){byMonth[m.key]=m;});
    state.manhwas.forEach(function(m){Features.journal(m.journal).forEach(function(e){
      var d=new Date(e.ts),key=d.getFullYear()+'-'+pad2(d.getMonth()+1),chapterKey=String(m.id)+':'+String(e.chapter);
      if(!chapterKeys[chapterKey]){chapterKeys[chapterKey]=true;totalEntries++;if(byMonth[key])byMonth[key].count++;}
      if(byMonth[key])activeDays[d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())]=true;
    });});
    var max=Math.max(1,...months.map(function(m){return m.count;}));
    var bars=months.map(function(m){var pct=Math.round(m.count/max*100);return '<div class="mt-reading-month"><div class="mt-reading-month-bar"><span style="height:'+pct+'%" title="'+m.count+' записей по главам"></span></div><strong>'+m.count+'</strong><small>'+escapeHtml(m.label)+'</small></div>';}).join('');
    return '<section class="mt-paper mt-reading-insights"><div class="mt-panel-title">Динамика чтения</div><p class="mt-profile-caption">Уникальные главы из дневника за последние 6 месяцев</p><div class="mt-reading-chart" role="img" aria-label="Количество уникальных записей по главам за последние шесть месяцев">'+bars+'</div><div class="mt-reading-totals"><div><strong>'+totalEntries+'</strong><span>глав в дневнике</span></div><div><strong>'+Object.keys(activeDays).length+'</strong><span>дней с записями за период</span></div></div>'+(totalEntries?'':'<p class="mt-feature-hint">Добавляй записи по главам в карточках тайтлов — здесь появится история активности.</p>')+'</section>';
  }

  function renderWinterProfileStats(){
    var counts=state.manhwas.reduce(function(total,m){
      var entries=Features.journal(m.journal);
      total[0]+=m.status==='done'?1:0;
      total[1]+=new Set(entries.map(function(entry){return entry.chapter;})).size;
      total[2]+=entries.filter(function(entry){return !!entry.text;}).length;
      return total;
    },[0,0,0]);
    counts.push(Object.keys(state.unlockedAchievements).filter(function(id){return state.unlockedAchievements[id];}).length);
    return '<div class="mt-winter-profile-stats">'+['Завершено','Глав в дневнике','Заметок','Наград'].map(function(label,index){
      return '<div><strong>'+counts[index].toLocaleString('ru-RU')+'</strong><span>'+label+'</span></div>';
    }).join('')+'</div>';
  }
  function renderProfileWinterLinks(){
    var active=activeStyle();
    var collection=[['theme','Темы','theme'],['frame','Рамки','frame'],['badge','Значки','star']].map(function(pair){
      var count=Features.shopItems.filter(function(item){return item.kind===pair[0]&&ownsStyle(item.id);}).length;
      return '<button type="button" class="mt-ghost-btn mt-profile-collection-link" data-profile-shop="'+pair[0]+'">'+
        '<span class="mt-profile-link-icon">'+winterIcon(pair[2])+'</span><span class="mt-profile-link-title">'+pair[1]+
        ' <b class="mt-profile-link-count">'+count.toLocaleString('ru-RU')+'</b></span>'+
        (active[pair[0]]?'<span class="mt-profile-link-active">'+winterIcon('check')+'<span class="mt-sr-only">Применено</span></span>':'')+'</button>';
    }).join('');
    return '<div class="mt-profile-decor-links">'+collection+'</div>';
  }
  function renderProfileUtilities(){
    var balance=Features.coinBalance(state.totalXp,state.shop,state.winter.coins);
    var links=[['data-profile-shop="owned"','gift','Мои украшения'],['id="shop-open"','bag','Магазин','<small>◈ '+balance+'</small>'],['data-open-updates','book','Журнал обновлений'],
      ['data-profile-achievements','trophy','Достижения']].map(function(link){
      return '<button type="button" class="mt-ghost-btn mt-profile-direct-link" '+link[0]+'><span class="mt-profile-link-icon">'+
        winterIcon(link[1])+'</span><span>'+link[2]+(link[3]||'')+'</span><span class="mt-profile-link-arrow">'+winterNavIcon('m9 6 6 6-6 6')+'</span></button>';
    }).join('');
    return '<section class="mt-winter-wardrobe mt-profile-utilities"><div class="mt-profile-direct">'+links+'</div>'+(state.shopNotice?'<p class="mt-feature-hint" role="status">'+escapeHtml(state.shopNotice)+'</p>':'')+'<button class="mt-settings-entry" id="account-settings-open">'+winterIcon('settings')+' Настройки</button></section>';
  }
  function renderWinterProfileStyle(){
    return '<section class="mt-winter-wardrobe"><h2>Моя коллекция</h2>'+renderProfileWinterLinks()+'</section>';
  }
  function renderIceRank(){
    var i=rankIndexForXp(state.totalXp),current=RANKS[i],next=RANKS[i+1];
    return '<div class="mt-ice-rank"><div>'+renderRankBadge()+
      '<span title="Зимняя серия">❄ '+(state.winter.streak||0)+' дн. подряд</span></div>'+
      '<progress aria-label="Прогресс ранга" value="'+(next?Math.max(0,state.totalXp-current.minXp):1)+'" max="'+(next?next.minXp-current.minXp:1)+'"></progress>'+
      '<div><b>'+state.totalXp+(next?' / '+next.minXp:'')+' XP</b><span>'+(next?'До «'+escapeHtml(next.name)+'» ещё '+(next.minXp-state.totalXp)+' XP':'Высший ранг')+'</span></div></div>';
  }
  var statsPeriod='all';
  function profileSample(){
    var now=new Date(),start=statsPeriod==='all'?0:new Date(now.getFullYear(),statsPeriod==='year'?0:now.getMonth(),1).getTime();
    var items=[],changes=0;
    state.manhwas.forEach(function(m){
      if(!m.rated){if(!start)items.push(m);return;}
      var latest=null;
      (m.ratingHistory||[]).concat([{ts:ratingTs(m),criteria:m.criteria}]).forEach(function(r,i){
        if(start&&!(r.ts>=start&&r.ts<=now.getTime()))return;
        if(i>0)changes++;
        if(!latest||r.ts>=latest.ts)latest=r;
      });
      if(!start)items.push(m);
      else if(latest)items.push(Object.assign({},m,{criteria:latest.criteria}));
    });
    return {items:items,changes:changes};
  }
  var scoreBands=['90–100','75–89','50–74','1–49'];
  function scoreBand(m){
    var n=Math.round(ratedScore(m));
    return n>=90?0:n>=75?1:n>=50?2:3;
  }
  function bindProfileStats(app){
    app.querySelectorAll('[data-period-choice]').forEach(function(button){
      button.onclick=function(){
        statsPeriod=button.dataset.periodChoice;
        render();
        app.querySelector('[data-period-choice="'+statsPeriod+'"]').focus({preventScroll:true});
      };
    });
    app.querySelectorAll('[data-breakdown]').forEach(function(button){
      button.onclick=function(){
        var type=button.dataset.breakdown,value=button.dataset.value;
        function points(m){
          if(type!=='criterion')return ratedScore(m);
          var c=m.criteria.find(function(c){return c.name===value;});
          return c?c.score:null;
        }
        var rows=profileSample().items.filter(function(m){
          if(type==='genre')return (m.genres||[]).includes(value);
          if(type==='unrated')return ratedScore(m)===null;
          return ratedScore(m)!==null&&(type==='criterion'?points(m)!==null:scoreBand(m)===Number(value));
        }).sort(function(a,b){return points(b)-points(a);});
        var title=type==='band'?scoreBands[value]+' баллов':type==='unrated'?'Без оценки':value;
        var dialog=phoneSheet(title+' · '+rows.length,rows.map(function(m,i){
          var n=points(m);
          return '<button class="mt-stat-title" data-index="'+i+'">'+journeyCover(m)+'<span>'+escapeHtml(displayTitle(m))+'</span><b>'+
            (n===null?'—':type==='criterion'?n.toFixed(1)+'/10':Math.round(n)+'/100')+'</b></button>';
        }).join(''));
        dialog.querySelectorAll('[data-index]').forEach(function(el){
          el.onclick=function(){dialog.close();openTitle(rows[el.dataset.index].id,'rating');};
        });
      };
    });
  }
  function renderScoreSummary(rated,avg,sample){
    var counts=[0,0,0,0];
    rated.forEach(function(m){
      counts[scoreBand(m)]++;
    });
    var bars=scoreBands.map(function(label,i){
      return '<button class="mt-score-band" data-breakdown="band" data-value="'+i+'"'+(counts[i]?'':' disabled')+'><span>'+label+'</span><i><i style="width:'+100*counts[i]/(rated.length||1)+'%"></i></i><b>'+counts[i]+'</b></button>';
    });
    var periods=[['month','Месяц'],['year','Год'],['all','Всё время']].map(function(pair){
      return '<button data-period-choice="'+pair[0]+'" aria-pressed="'+(statsPeriod===pair[0])+'">'+pair[1]+'</button>';
    }).join('');
    return '<section class="mt-score-summary"><div class="mt-stat-period">'+periods+'</div><div class="mt-score-overview"><div><h2>Мои оценки</h2><span>Оценено '+rated.length+(statsPeriod==='all'?' из '+state.manhwas.length:'')+' · Переоценок '+sample.changes+'</span></div>'+
      '<div><strong data-profile-average>'+(avg===null?'—':Math.round(avg))+'</strong><span>Средняя</span></div></div>'+
      (rated.length?'<div>'+bars.join('')+'</div>':'<p>За этот период оценок нет.</p>')+
      (statsPeriod!=='all'?'<p class="mt-stat-note">По последней оценке каждого тайтла за текущий '+(statsPeriod==='month'?'месяц':'год')+'. В карточке показана актуальная оценка.</p>':'')+
      (statsPeriod==='all'&&rated.length<state.manhwas.length?'<button class="mt-stat-unrated" data-breakdown="unrated">Без оценки · '+(state.manhwas.length-rated.length)+' →</button>':'')+
      (winterAppearance()&&statsPeriod==='all'?renderWinterProfileStats():'')+'</section>';
  }

  function renderMonthlyRatings(){
    var now=Date.now(),month=monthKeyOf(now),titles=[],chapters=[];
    state.manhwas.forEach(function(m){
      var rating=Features.ratingInMonth(m,month,average);
      var score=rating&&average(rating.criteria);
      if(Number.isFinite(score)&&rating.lastRatedAt<=now)titles.push({id:m.id,score:score,ts:rating.lastRatedAt});
      Features.journal(m.journal).forEach(function(entry){
        if(entry.rating&&entry.ts<=now&&monthKeyOf(entry.ts)===month)chapters.push({id:m.id,score:entry.rating,ts:entry.ts,chapter:entry.chapter,run:entry.run||1});
      });
    });
    var mean=titles.length?Math.round(titles.reduce(function(sum,item){return sum+item.score;},0)/titles.length)+'/100':'—';
    var best=winterAppearance()&&titles.reduce(function(top,item){
      return !top||item.score>top.score||(item.score===top.score&&item.ts>top.ts)?item:top;
    },null);
    var recent=titles.filter(function(item){return item!==best;}).concat(chapters).sort(function(a,b){return b.ts-a.ts;}).slice(0,3);
    return '<section class="mt-paper mt-month-ratings"><header><h2>Мои оценки за месяц</h2><p>'+escapeHtml(new Date(now).toLocaleDateString('ru-RU',{month:'long',year:'numeric'}))+'</p></header>'+
      '<dl class="mt-rating-metrics"><div><dt>Тайтлы</dt><dd>'+titles.length+'</dd></div><div><dt>Главы</dt><dd>'+chapters.length+'</dd></div><div><dt>Средняя по тайтлам</dt><dd>'+mean+'</dd></div></dl>'+
      (best?'<button type="button" class="mt-month-best" data-month-rating="'+attrEsc(best.id)+'">'+journeyCover(findManhwa(best.id))+
        '<span><small>Высшая оценка месяца</small><strong>'+escapeHtml(displayTitle(findManhwa(best.id)))+'</strong></span><b>★ '+Math.round(best.score)+'</b></button>':'')+
      (recent.length?(winterAppearance()?'<details class="mt-recent-scores"><summary>Другие недавние оценки</summary>':'<h3>Последние оценки</h3>')+'<div class="mt-personal-rating-list">'+recent.map(function(item){
        var chapter=item.chapter!==undefined,score=chapter?composerRatingText(item.score)+'/10':Math.round(item.score)+'/100';
        return '<button type="button" class="mt-ghost-btn" data-month-rating="'+attrEsc(item.id)+'"'+(chapter?' data-month-chapter="'+item.chapter+'" data-month-run="'+item.run+'"':'')+
          '><span>'+escapeHtml(displayTitle(findManhwa(item.id)))+(chapter?'<small>Глава '+item.chapter+'</small>':'')+'</span><b>'+score+'</b></button>';
      }).join('')+'</div>'+(winterAppearance()?'</details>':''):best?'':'<p>Оценки тайтлов и глав за этот месяц появятся здесь.</p>')+'</section>';
  }

  var reviewSearch='',reviewsExpanded=false;
  function profileReviews(){
    return state.manhwas.filter(function(m){return ratedScore(m)!==null&&typeof m.ratingReview==='string'&&m.ratingReview.trim();})
      .sort(function(a,b){return ratingTs(b)-ratingTs(a);});
  }
  function reviewTile(m){
    return '<button type="button" class="mt-ghost-btn mt-profile-review" data-profile-review="'+attrEsc(m.id)+'">'+
      (winterAppearance()?'<span class="mt-review-cover">'+journeyCover(m)+'</span>':'')+
      '<span class="mt-review-copy"><strong>'+escapeHtml(displayTitle(m))+'</strong>'+
      '<small>'+escapeHtml(m.ratingReview.trim())+'</small></span><b>'+Math.round(ratedScore(m))+'/100</b></button>';
  }
  function reviewResults(reviews){
    var query=reviewSearch.trim().toLocaleLowerCase('ru-RU');
    var matches=reviews.filter(function(m){
      return (displayTitle(m)+' '+m.ratingReview).toLocaleLowerCase('ru-RU').includes(query);
    });
    return matches.length?matches.map(reviewTile).join(''):'<p>По этому запросу рецензий нет.</p>';
  }
  function renderProfileReviews(){
    var reviews=profileReviews(),featured=reviews.filter(function(m){return m.favorite;});
    if(!featured.length)featured=reviews;
    return '<section class="mt-paper mt-profile-reviews"><header><h2>Мои рецензии</h2><strong aria-label="Рецензий '+reviews.length+'">'+reviews.length+'</strong></header>'+
      (reviews.length?'<div class="mt-personal-rating-list mt-review-preview">'+featured.slice(0,2).map(reviewTile).join('')+'</div>'+
        '<details id="profile-review-list"'+(reviewsExpanded?' open':'')+'><summary><span>Все рецензии</span><small>'+reviews.length+'</small></summary>'+
        '<label for="profile-review-search">Найти по тайтлу или тексту</label><input id="profile-review-search" class="mt-input" type="search" maxlength="100" placeholder="Например, название тайтла" value="'+attrEsc(reviewSearch)+'">'+
        '<div class="mt-personal-rating-list" id="profile-review-results">'+reviewResults(reviews)+'</div></details>':
        '<p>Здесь появятся рецензии, сохранённые вместе с оценками тайтлов.</p>')+'</section>';
  }

  function renderProfile() {
    if(state.accountSettings&&!state.profileEdit)return renderSettings();
    if(state.shopOpen) return renderShop();
    if(state.profileEdit)return '<section class="mt-profile-page mt-profile-studio"><button class="mt-ghost-btn" id="prof-back">← '+(state.accountSettings?'К настройкам':'Назад')+'</button><div class="mt-header"><div class="mt-section-eyebrow">ТВОЁ ПРОСТРАНСТВО</div><h1 class="mt-page-title">Студия профиля</h1></div>'+renderProfileEditor()+'</section>';
    var sample=profileSample();
    var rated = sample.items.filter(function (m) { return ratedScore(m) !== null; });
    var overallAvg = rated.length
      ? rated.reduce(function (a, m) { return a + average(m.criteria); }, 0) / rated.length
      : null;

    var html =
      '<section class="mt-profile-page"><div class="mt-header"><div class="mt-section-eyebrow">ИСТОРИЯ ТВОИХ ВПЕЧАТЛЕНИЙ</div><h1 class="mt-page-title">'+(winterAppearance()?'Профиль':'Профиль читателя')+'</h1></div>' + renderProfileHero() + renderErrorBanner() + renderWinterStats() +
      '<div class="mt-list">' +
      (winterAppearance()?renderWinterProfileStyle()+renderProfileUtilities():'')+
      renderScoreSummary(rated,overallAvg,sample)+(winterAppearance()?'':renderShopEntry());

    // status bar
    var total = state.manhwas.length || 1;
    var track = "";
    var legend = "";
    STATUSES.forEach(function (s) {
      var count = state.manhwas.filter(function (m) { return m.status === s.id; }).length;
      var pct = (count / total) * 100;
      if (pct > 0) track += '<div style="width:' + pct + "%;background:" + s.color + ';" title="' + s.label + '"></div>';
      legend +=
        '<div class="mt-legend-item"><span class="mt-legend-dot" style="background:' + s.color + '"></span>' +
        '<span class="mt-legend-label">' + s.label + '</span><strong>' + count + '</strong></div>';
    });
    var reading =
      '<div class="mt-paper"><div class="mt-panel-title">Твоя коллекция</div><p class="mt-profile-caption">Как продвигается чтение</p>' +
      '<div class="mt-status-track">' + track + "</div>" +
      '<div class="mt-status-legend">' + legend + "</div></div>";
    html += (winterAppearance()?'':reading)+renderProfileReviews()+(winterAppearance()?'':renderReadingInsights());

    var agg = aggregateCriteria(sample.items);
    if (agg.length >= 3) {
      html +=
        '<div class="mt-paper mt-radar-panel" style="align-items:flex-start">' +
        '<div class="mt-panel-title">Портрет твоих оценок</div>' +
        '<div style="width:100%;display:flex;justify-content:center">' +
        radarSvg(agg, winterAppearance()?{inTitle:true,size:220,fillColor:"#a5d7ee",dotColor:"#edd39b"}:{ fillColor: "#C9BFA8", dotColor: "#C9BFA8" }) + "</div></div>";
    }

    if (agg.length > 0) {
      var bars = agg.slice().sort(function (a, b) { return b.score - a.score; }).map(function (c) {
        return (
          '<button class="mt-bar-row" data-breakdown="criterion" data-value="'+attrEsc(c.name)+'"><span class="mt-bar-name">' + escapeHtml(c.name) + "</span>" +
          '<div class="mt-bar-track"><div class="mt-bar-fill" style="width:' + (c.score / 10) * 100 +
          '%;background:#C9BFA8;"></div></div>' +
          '<span class="mt-bar-value" style="color:#C9BFA8">' + c.score.toFixed(1) + '<small> / 10</small></span></button>'
        );
      }).join("");
      html += '<div class="mt-paper mt-profile-criteria"><div class="mt-panel-title">Что ты ценишь выше всего</div><p class="mt-profile-caption">Средние баллы по оценённым тайтлам</p>' + bars + "</div>";
    }

    var genreStats = Object.create(null);
    sample.items.forEach(function (m) {
      (m.genres || []).forEach(function (g) {
        if (!genreStats[g]) genreStats[g] = { count: 0, sum: 0, rated: 0 };
        genreStats[g].count += 1;
        var av = ratedScore(m);
        if (av !== null) { genreStats[g].sum += av; genreStats[g].rated += 1; }
      });
    });
    var genreNames = Object.keys(genreStats).sort(function (a, b) { return genreStats[b].count - genreStats[a].count; }).slice(0, 8);
    if (genreNames.length > 0) {
      var maxCount = Math.max.apply(null, genreNames.map(function (g) { return genreStats[g].count; }));
      var genreBars = genreNames.map(function (g) {
        var s = genreStats[g];
        var avgScore = s.rated ? s.sum / s.rated : null;
        var color = scoreColor(avgScore);
        return (
          '<button class="mt-bar-row" data-breakdown="genre" data-value="'+attrEsc(g)+'"><span class="mt-bar-name">' + escapeHtml(g) + "</span>" +
          '<div class="mt-bar-track"><div class="mt-bar-fill" style="width:' + (s.count / maxCount) * 100 +
          "%;background:" + color + ';"></div></div>' +
          '<span class="mt-bar-value" style="color:' + color + '">' + s.count + '<small> шт.</small></span></button>'
        );
      }).join("");
      html += '<div class="mt-paper mt-profile-genres"><div class="mt-panel-title">Любимые жанры</div><p class="mt-profile-caption">По количеству тайтлов в коллекции</p>' + genreBars + "</div>";
    }

    var sortedByScore = rated.slice().sort(function (a, b) { return average(b.criteria) - average(a.criteria); });
    var top = sortedByScore.slice(0, 3);
    var bottom = sortedByScore.slice(-3).reverse().filter(function (m) { return top.indexOf(m) === -1; });

    if (top.length > 0) {
      html +=
        '<div class="mt-paper"><div class="mt-panel-title">Твои фавориты</div><p class="mt-profile-caption">Истории с самыми высокими оценками</p>' +
        top.map(miniRowHtml).join("") + "</div>";
    }
    if (bottom.length > 0) {
      html +=
        '<div class="mt-paper"><div class="mt-panel-title">Впечатлили меньше</div><p class="mt-profile-caption">Самые низкие оценки вне топа</p>' +
        bottom.map(miniRowHtml).join("") + "</div>";
    }

    if (state.manhwas.length === 0) {
      html +=
        '<div class="mt-paper mt-empty"><div class="mt-empty-text">Статистика появится, как только добавишь и оценишь первую манхву.</div></div>';
    }

    if(winterAppearance())html+='<details class="mt-reading-fold"><summary>Статистика чтения</summary>'+reading+renderReadingInsights()+'</details>';
    if(!winterAppearance())html += '<button class="mt-paper mt-settings-entry" id="account-settings-open"><span aria-hidden="true">'+winterIcon("settings")+'</span><span><strong>Настройки</strong><small>Профиль, интерфейс, аккаунт и резервная копия</small></span><span aria-hidden="true">→</span></button>';

    html += "</div></section>";
    return html;
  }

  /* ---------- profile (nickname, bio, avatar) & account UI ---------- */

  var PROFILE_STORAGE_KEY = "manhwa-tracker:profile:v1";
  var NICK_MAX = 24;
  var BIO_MAX = 80;
  var AVATAR_PX = 256;
  var AVATAR_MAX_CHARS = 200000;

  var AVATAR_COLORS = [
    ["#5C8AA0", "#7FB4CC"], ["#7A9B8A", "#9FBFAE"], ["#A87C8C", "#D9838F"], ["#8C7FA0", "#B0A0C4"],
    ["#B59B6E", "#E7E3DC"], ["#6478A8", "#8CA0D0"], ["#B0876B", "#D9A98A"], ["#4A4A50", "#8A8A92"]
  ];
  var AVATAR_EMOJIS = ["🦊", "🐱", "🐼", "🐺", "🦉", "🐉", "🌙", "⭐", "🔥", "🌸", "📚", "🎭", "⚔️", "👑", "🍜", "🎧"];

  function emptyProfile() { return { n: "", b: "", a: null }; }

  function avatarColorIndex(c) {
    var n = Math.floor(Number(c));
    return n >= 0 && n < AVATAR_COLORS.length ? n : 0;
  }

  function seedColor(str) {
    str = String(str || "");
    if (!str) return AVATAR_COLORS.length - 1;
    var h = 0;
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return h % AVATAR_COLORS.length;
  }

  // Repairs anything that comes from storage, a backup file or the cloud, so a
  // damaged profile can never break the page.
  function sanitizeProfile(p) {
    var out = emptyProfile();
    if (!isPlainObject(p)) return out;
    if (typeof p.n === "string") out.n = p.n.replace(/\s+/g, " ").trim().slice(0, NICK_MAX);
    if (typeof p.b === "string") out.b = p.b.replace(/\s+/g, " ").trim().slice(0, BIO_MAX);
    if (p.style) out.style = Features.cleanStyle(p.style);
    if (p.journey) out.journey = Features.cleanJourney(p.journey);
    if (p.library) out.library=cleanLibraryData(p.library);
    if(Array.isArray(p.outfits)){
      var bytes=0,ids=new Set();out.outfits=[];
      p.outfits.slice(0,6).forEach(function(o){
        if(!isPlainObject(o)||typeof o.id!=='string'||!o.id.trim()||ids.has(o.id.slice(0,80))||typeof o.name!=='string'||!o.name.trim())return;
        var clean={id:o.id.slice(0,80),name:o.name.trim().slice(0,30),style:Features.cleanStyle(o.style),a:sanitizeProfile({a:o.a}).a};
        var size=JSON.stringify(clean).length;if(bytes+size>200000)return;bytes+=size;ids.add(clean.id);out.outfits.push(clean);
      });
    }
    var a = p.a;
    if (isPlainObject(a)) {
      if (a.t === "img" && typeof a.v === "string" && a.v.length <= AVATAR_MAX_CHARS &&
          /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+$/.test(a.v)) {
        out.a = { t: "img", v: a.v };
      } else if (a.t === "emoji" && AVATAR_EMOJIS.indexOf(a.v) !== -1) {
        out.a = { t: "emoji", v: a.v, c: avatarColorIndex(a.c) };
      } else if (a.t === "letter") {
        out.a = { t: "letter", c: avatarColorIndex(a.c) };
      }
    }
    return out;
  }

  function saveProfile() {
    goalsRevision++;
    var pending=persistKey(PROFILE_STORAGE_KEY, state.profile);
    pending.catch(function () {});
    syncPing();
    return pending;
  }

  function loadProfile() {
    return readKey(PROFILE_STORAGE_KEY).then(function (p) {
      if (p) state.profile = sanitizeProfile(p);
    }).catch(function () {});
  }

  // Any element size works: the avatar scales with the font-size of its container.
  function avatarHtml(p, extraClass) {
    var a = p.a;
    var cls = "mt-avatar" + (extraClass ? " " + extraClass : "");
    if (a && a.t === "img") {
      return '<div class="' + cls + '"><img src="' + attrEsc(a.v) + '" alt="" /></div>';
    }
    var nick = p.n || "";
    var ci = a && (a.t === "emoji" || a.t === "letter") ? a.c : seedColor(nick);
    var bg = "background:linear-gradient(135deg," + AVATAR_COLORS[ci].join(",") + ")";
    if (a && a.t === "emoji") {
      return '<div class="' + cls + '" style="' + bg + '"><span class="mt-avatar-emoji">' + escapeHtml(a.v) + "</span></div>";
    }
    var initial = Array.from(nick.trim())[0];
    return '<div class="' + cls + '" style="' + bg + '">' +
      (initial ? '<span class="mt-avatar-letter">' + escapeHtml(initial.toUpperCase()) + "</span>" : ICON_USER) + "</div>";
  }

  // Resizes/crops a chosen photo to a small square JPEG so it stays light enough
  // to live in storage and to sync.
  function processAvatarFile(file, done) {
    if (!file || (file.type && file.type.indexOf("image/") !== 0)) { done(new Error("Выбери файл с изображением.")); return; }
    var url;
    try { url = URL.createObjectURL(file); } catch (e) { done(new Error("Не удалось открыть файл.")); return; }
    var img = new Image();
    img.onload = function () {
      try {
        var w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) throw new Error("empty");
        var side = Math.min(w, h);
        var canvas = document.createElement("canvas");
        canvas.width = AVATAR_PX;
        canvas.height = AVATAR_PX;
        var g = canvas.getContext("2d");
        g.fillStyle = "#1A1A1C"; // transparent PNGs get a dark background instead of black
        g.fillRect(0, 0, AVATAR_PX, AVATAR_PX);
        g.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, AVATAR_PX, AVATAR_PX);
        var q = 0.85;
        var out = canvas.toDataURL("image/jpeg", q);
        while (out.length > 90000 && q > 0.45) { q -= 0.1; out = canvas.toDataURL("image/jpeg", q); }
        URL.revokeObjectURL(url);
        done(null, out);
      } catch (e) {
        URL.revokeObjectURL(url);
        done(new Error("Не удалось обработать фото."));
      }
    };
    img.onerror = function () {
      URL.revokeObjectURL(url);
      done(new Error("Не удалось открыть изображение. Попробуй JPEG или PNG."));
    };
    img.src = url;
  }

  // Google's own "G" mark (multi-colour, as their branding rules require).
  var ICON_GOOGLE =
    '<svg class="mt-google-logo" viewBox="0 0 48 48" aria-hidden="true">' +
    '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
    '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
    '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
    '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>' +
    "</svg>";

  // Google refuses to show its sign-in page inside an embedded WebView
  // ("disallowed_useragent"), so the button is only offered in a real browser.
  function isEmbeddedWebView() {
    return !!window.AndroidBridge || /; wv\)/.test(navigator.userAgent || "");
  }

  function accountSignedIn() {
    return !!(window.AMSync && window.AMSync.isConfigured() && window.AMSync.isSignedIn());
  }

  // Unlike escapeHtml this also escapes quotes, so it is safe inside value="...".
  function attrEsc(str) {
    return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function emailPrefix() {
    var st = window.AMSync && window.AMSync.isConfigured() ? window.AMSync.getStatus() : null;
    return st && st.email ? st.email.split("@")[0].slice(0, NICK_MAX) : "";
  }

  function displayNick() {
    return state.profile.n || emailPrefix() || "Гость";
  }

  function formatSyncTime(ts) {
    if (!ts) return "";
    var d = new Date(ts);
    var time = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    return d.toDateString() === new Date().toDateString()
      ? "сегодня в " + time
      : d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" }) + " в " + time;
  }

  function acctStatusShort(st) {
    if (st.phase === "syncing") return "Синхронизация…";
    if (st.pending > 0 && st.phase !== "error" && st.phase !== "offline") return "Есть изменения для отправки";
    if (st.phase === "offline") return "Нет сети";
    if (st.phase === "error") return "Ошибка синхронизации";
    return st.lastSync ? "Синхронизировано " + formatSyncTime(st.lastSync) : "Ещё не синхронизировано";
  }

  function acctStatusDetail(st) {
    var parts = [];
    parts.push(st.backend === "supabase" ? "Облачное хранилище: Supabase." : "Облачное хранилище: Firebase.");
    if (st.phase === "offline") parts.push("Нет соединения с облаком. Отправка продолжится после восстановления сети; состояние локального сохранения показано внизу экрана.");
    if (st.phase === "error" && st.error) parts.push(escapeHtml(st.error));
    if (st.pending > 0 && st.phase !== "syncing") parts.push("Ждут отправки: " + st.pending + ".");
    return parts.join(" ");
  }

  function acctPillClass(st) {
    return "mt-sync-pill " + (st.phase === "syncing" ? "busy" : st.phase === "offline" ? "off" : st.phase === "error" ? "err" : "ok");
  }

  // Repaints only the status widgets, so a form the user is typing into is never re-rendered.
  function patchAcctStatus(st) {
    patchDataStatus();
    var pill = document.getElementById("acct-pill");
    if (pill) pill.className = acctPillClass(st);
    var el = document.getElementById("acct-status");
    if (el) el.textContent = acctStatusShort(st);
    var det = document.getElementById("acct-detail");
    if (det) {
      var t = acctStatusDetail(st);
      det.innerHTML = t;
      det.style.display = t ? "" : "none";
    }
  }

  function joinedLabel() {
    var first = null;
    state.manhwas.forEach(function (m) {
      var t = typeof m.createdAt === "number" ? m.createdAt : getCreatedAt(m);
      if (typeof t === "number" && t > 0 && (first === null || t < first)) first = t;
    });
    if (first === null) return "";
    // Formatting with a day gives the month in the genitive ("с сентября 2025"), then the day is cut off.
    return "Читает с " + new Date(first).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" })
      .replace(/^\d+\s+/, "").replace(/\s*г\.$/, "");
  }

  function renderProfileHero() {
    if (state.profileEdit) return renderProfileEditor();
    var p = state.profile;
    var style = activeStyle();
    var rank = RANKS[rankIndexForXp(state.totalXp)];
    var shown = { n: p.n || (accountSignedIn() ? emailPrefix() : ""), a: p.a };
    var glow = p.a && p.a.t === "img" ? rank.gradient : AVATAR_COLORS[p.a && p.a.t !== "img" ? p.a.c : seedColor(shown.n)];
    var bio = p.b
      ? '<div class="mt-hero-bio">' + escapeHtml(p.b) + "</div>"
      : '';
    var since = joinedLabel();
    return (
      '<div class="mt-hero'+styleClasses(style)+'">' +
      '<div class="mt-hero-glow" style="background:radial-gradient(120% 90% at 0% 0%,' + glow[0] + "59,transparent 60%)," +
      "radial-gradient(90% 80% at 100% 100%," + glow[glow.length - 1] + '33,transparent 60%)"></div>' +
      (winterAppearance() && !state.unlockedAchievements.golden_winter_tracker ? '<button type="button" class="mt-secret-snowflake" id="golden-snowflake" aria-label="Декоративная снежинка" title="✧">❄</button>' : '') +
      '<button class="mt-hero-edit" id="prof-edit" aria-label="Редактировать профиль">✎</button>' +
      '<div class="mt-hero-main">' +
      '<button class="mt-hero-avatar-ring" id="prof-avatar-open" aria-label="Сменить аватар" style="background:linear-gradient(135deg,' +
      rank.gradient.join(",") + ')">' + avatarHtml(shown) + "</button>" +
      '<div class="mt-hero-id">' +
      '<div class="mt-hero-nick">' + escapeHtml(displayNick()) + "</div>" + styleBadge(style) + (state.unlockedAchievements.golden_winter_tracker ? '<span class="mt-secret-title"><span aria-hidden="true">❄</span> Следопыт Золотой Зимы</span>' : '') + bio + (winterAppearance()?'':renderRankBadge()) +
      (since ? '<div class="mt-hero-since">' + escapeHtml(since) + "</div>" : "") +
      "</div></div>" +
      (winterAppearance()?renderIceRank():'') + "</div>"
    );
  }


  function renderOutfits(d){
    return '<details class="mt-outfits mt-editor-fold" data-editor-section="outfits"><summary>Сохранённые образы <small>'+((d.outfits||[]).length)+' / 6</small></summary><div class="mt-editor-label">СОХРАНЁННЫЕ ОБРАЗЫ</div><p class="mt-feature-hint">«Запомнить образ» добавит сочетание в этот список. Нажми «Сохранить» внизу, чтобы сохранить список и применить выбранный образ.</p><div class="mt-outfit-save"><input class="mt-input" id="outfit-name" maxlength="30" placeholder="Например, Ночной читатель" aria-label="Название образа" /><button type="button" class="mt-ghost-btn" id="outfit-save">Запомнить образ</button></div><div class="mt-outfit-list">'+(d.outfits||[]).map(function(o){return '<div><button type="button" class="mt-ghost-btn" data-outfit-use="'+escapeHtml(o.id)+'">'+escapeHtml(o.name)+'</button><button type="button" class="mt-icon-btn" data-outfit-delete="'+escapeHtml(o.id)+'" aria-label="Удалить образ '+escapeHtml(o.name)+'">×</button></div>';}).join('')+'</div></details>';
  }
  function renderOwnedStyles(d) {
    var style=Features.cleanStyle(d.style);Object.keys(style).forEach(function(k){if(!ownsStyle(style[k]))style[k]='';});
    return '<section class="mt-owned-styles"><div class="mt-editor-label">МОЯ КОЛЛЕКЦИЯ</div><p class="mt-feature-hint">Выбери купленное оформление. Оно применится после сохранения профиля.</p>'+
      '<div class="mt-shop-preview'+styleClasses(style)+'"><div class="mt-shop-preview-person"><div class="mt-shop-avatar">'+avatarHtml(d)+'</div><div><strong>'+escapeHtml(d.n||displayNick())+'</strong>'+styleBadge(style)+'</div></div></div>'+
      [['theme','Тема'],['frame','Рамка'],['badge','Значок']].map(function(pair){
        var owned=Features.shopItems.filter(function(i){return i.kind===pair[0]&&ownsStyle(i.id);});
        return '<div class="mt-style-category"><h3>'+pair[1]+' <small>'+owned.length+' в коллекции</small></h3><div class="mt-style-choices">'+[{id:'',name:'Базовое',kind:pair[0],icon:'○'}].concat(owned).map(function(item){return '<button type="button" class="mt-style-choice" data-style-kind="'+pair[0]+'" data-style-value="'+item.id+'" aria-pressed="'+(style[pair[0]]===item.id)+'"><span class="mt-style-thumb mt-shop-swatch '+(item.id?'mt-'+pair[0]+'-'+item.id.replace(pair[0]+'-',''):'')+'">'+(item.image?'<img src="'+item.image+'" alt="" loading="lazy"/>':'<span>'+ (item.icon||'✦')+'</span>')+'</span><strong>'+escapeHtml(item.name)+'</strong>'+(item.rarity?'<small>'+Features.shopRarities[item.rarity]+'</small>':'')+'</button>';}).join('')+'</div><label class="mt-sr-only">'+pair[1]+'<select class="mt-input" data-profile-style="'+pair[0]+'"><option value="">Базовое оформление</option>'+owned.map(function(i){return '<option value="'+i.id+'"'+(style[pair[0]]===i.id?' selected':'')+'>'+escapeHtml(i.name)+' · '+Features.shopRarities[i.rarity]+'</option>';}).join('')+'</select></label></div>';
      }).join('')+'</section>';
  }

  function renderProfileEditor() {
    var d = state.profileDraft;
    var emojiSel = d.a && d.a.t === "emoji" ? d.a.v : null;
    var colorSel = d.a && (d.a.t === "emoji" || d.a.t === "letter") ? d.a.c : (d.a && d.a.t === "img" ? -1 : seedColor(d.n));
    var emojis =
      '<button class="mt-emoji-btn' + (d.a && d.a.t === "letter" ? " sel" : "") + '" data-letter="1" aria-label="Буква">Aa</button>' +
      AVATAR_EMOJIS.map(function (e) {
        return '<button class="mt-emoji-btn' + (e === emojiSel ? " sel" : "") + '" data-emoji="' + attrEsc(e) + '">' + e + "</button>";
      }).join("");
    var swatches = AVATAR_COLORS.map(function (c, i) {
      return '<button class="mt-swatch' + (i === colorSel ? " sel" : "") + '" aria-pressed="' + (i===colorSel) + '" data-color="' + i +
        '" aria-label="Цвет ' + (i + 1) + '" style="background:linear-gradient(135deg,' + c.join(",") + ')"></button>';
    }).join("");
    return (
      '<div class="mt-hero mt-editor">' +
      '<div class="mt-editor-title">АВАТАР И ДАННЫЕ</div>' +
      '<div class="mt-editor-avatar">' +
      '<div class="mt-editor-preview" id="prof-preview">' + avatarHtml(d) + "</div>" +
      '<div class="mt-editor-photo">' +
      '<button class="mt-ghost-btn" id="prof-photo-btn">📷 Загрузить фото</button>' +
      (d.a && d.a.t === "img" ? '<button class="mt-ghost-btn" id="prof-photo-clear">Убрать фото</button>' : "") +
      "</div></div>" +
      '<input type="file" id="prof-photo-input" accept="image/*" style="display:none" />' +
      '<details class="mt-editor-fold" data-editor-section="avatar"><summary>Эмодзи и цвет аватара</summary><div class="mt-editor-label">Выбери эмодзи</div><div class="mt-emoji-grid">' + emojis + "</div>" +
      '<div class="mt-editor-label">Цвет</div><div class="mt-swatch-row">' + swatches + "</div></details>" +
      '<label class="mt-editor-label" for="prof-nick">Ник</label>' +
      '<input class="mt-input" id="prof-nick" maxlength="' + NICK_MAX + '" placeholder="Как тебя называть?" value="' + attrEsc(d.n) + '" autocomplete="nickname" />' +
      '<label class="mt-editor-label" for="prof-bio">О себе</label>' +
      '<input class="mt-input" id="prof-bio" maxlength="' + BIO_MAX + '" placeholder="Например: читаю всё, что с драконами" value="' + attrEsc(d.b) + '" />' +
      renderOwnedStyles(d) + renderOutfits(d) +
      '<div class="mt-acct-msg err" id="prof-msg"></div>' +
      '<div class="mt-form-row">' +
      '<button class="mt-ghost-btn" id="prof-cancel" style="flex:1">Отмена</button>' +
      '<button class="mt-primary-btn" id="prof-save">Сохранить</button>' +
      "</div></div>"
    );
  }

  function renderAccountStrip() {
    var S = window.AMSync;
    if (!S || !S.isConfigured()) return "";
    var st = S.getStatus();
    var a = state.acct;
    var html = '<div class="mt-hero-acct">';

    if (st.signedIn) {
      html +=
        '<div class="mt-acct-top"><span class="' + acctPillClass(st) + '" id="acct-pill"><i class="mt-sync-dot"></i>' +
        '<span id="acct-status">' + escapeHtml(acctStatusShort(st)) + "</span></span></div>" +
        '<div class="mt-acct-email">' + escapeHtml(st.email) + "</div>";
      var det = acctStatusDetail(st);
      html += '<div class="mt-acct-detail" id="acct-detail"' + (det ? "" : ' style="display:none"') + ">" + det + "</div>";
      if (!st.verified) {
        html += '<div class="mt-acct-detail">Почта не подтверждена — открой письмо от Firebase и перейди по ссылке. ' +
          "Иначе не получится восстановить пароль, если в адресе опечатка.</div>";
      }
      html +=
        '<div class="mt-form-row">' +
        '<button class="mt-ghost-btn" id="acct-sync" style="flex:1">Синхронизировать</button>' +
        '<button class="mt-ghost-btn" id="acct-signout" style="flex:1">Выйти</button>' +
        "</div>" +
        '<button class="mt-ghost-btn" id="acct-supabase-check" style="width:100%;margin-top:8px">Проверить Supabase (только чтение)</button>' +
        '<div class="mt-acct-detail" id="acct-supabase-check-status" role="status" aria-live="polite">Проверка не запускается автоматически и не изменяет данные.</div>' +
        '<button class="mt-ghost-btn" id="acct-supabase-write-check" style="width:100%;margin-top:8px">Проверить запись и удаление тестовой записи</button>' +
        '<div class="mt-acct-detail" id="acct-supabase-write-check-status" role="status" aria-live="polite">По нажатию будет создана одна временная запись sync_meta, прочитана и сразу удалена.</div>';
      if (a.confirmDelete) {
        var needPass = st.hasPassword !== false;
        html +=
          '<div class="mt-acct-detail" style="margin-top:14px">Аккаунт и все данные в облаке будут удалены навсегда. ' +
          "Данные на этом устройстве останутся. " +
          (needPass ? "Для подтверждения введи пароль." : "Для подтверждения нужно ещё раз войти через Google.") + "</div>" +
          (needPass ? '<input class="mt-input" type="password" id="acct-delete-pass" placeholder="Пароль" autocomplete="current-password" />' : "") +
          '<div class="mt-form-row">' +
          '<button class="mt-ghost-btn" id="acct-delete-cancel" style="flex:1">Отмена</button>' +
          '<button class="mt-ghost-btn" id="acct-delete-confirm" style="flex:1;color:#D9838F">Удалить навсегда</button>' +
          "</div>";
      } else {
        html += '<button class="mt-acct-link" id="acct-delete">Удалить аккаунт</button>';
      }
    } else if (!a.open) {
      html +=
        '<div class="mt-cta">' +
        '<div class="mt-cta-text"><div class="mt-cta-title">Войди в аккаунт</div>' +
        '<div class="mt-cta-sub">Оценки и прогресс будут на всех твоих устройствах</div></div>' +
        '<button class="mt-primary-btn mt-cta-btn" id="acct-open">Войти</button>' +
        "</div>";
    } else {
      var signup = a.mode === "signup";
      if (!isEmbeddedWebView()) {
        html +=
          '<button class="mt-google-btn" id="acct-google">' + ICON_GOOGLE + "<span>Продолжить с Google</span></button>" +
          '<div class="mt-or"><span>или по почте</span></div>';
      }
      html +=
        '<div class="mt-acct-tabs">' +
        '<button class="mt-ghost-btn mt-acct-tab' + (signup ? "" : " active") + '" id="acct-mode-signin">Вход</button>' +
        '<button class="mt-ghost-btn mt-acct-tab' + (signup ? " active" : "") + '" id="acct-mode-signup">Регистрация</button>' +
        "</div>" +
        '<input class="mt-input" type="email" id="acct-email" placeholder="Почта" value="' + attrEsc(a.email) +
        '" autocomplete="email" autocapitalize="none" spellcheck="false" />' +
        '<input class="mt-input" type="password" id="acct-pass" style="margin-top:8px" placeholder="' +
        (signup ? "Пароль (минимум 8 символов)" : "Пароль") + '" autocomplete="' + (signup ? "new-password" : "current-password") + '" />' +
        '<div class="mt-form-row"><button class="mt-primary-btn" id="acct-submit">' + (signup ? "Создать аккаунт" : "Войти") + "</button></div>" +
        '<div class="mt-acct-links">' +
        (signup ? "" : '<button class="mt-acct-link" id="acct-forgot">Забыл пароль</button>') +
        '<button class="mt-acct-link" id="acct-close">Свернуть</button></div>';
    }

    var msg = a.error || a.info;
    html += '<div class="mt-acct-msg ' + (a.error ? "err" : "ok") + '" id="acct-msg">' + (msg ? escapeHtml(msg) : "") + "</div>";
    return html + "</div>";
  }

  function setAcctMsg(text, isError) {
    state.acct.error = isError ? text : "";
    state.acct.info = isError ? "" : text;
    var el = document.getElementById("acct-msg");
    if (el) {
      el.textContent = text || "";
      el.className = "mt-acct-msg " + (isError ? "err" : "ok");
    }
  }

  function attachAcctHandlers() {
    var S = window.AMSync;
    if (!S || !S.isConfigured()) return;
    var a = state.acct;
    var $ = function (id) { return document.getElementById(id); };
    var readEmail = function () { var e = $("acct-email"); if (e) a.email = e.value.trim(); return a.email; };

    // Runs an auth action while keeping the typed values on screen: only the
    // button and the message line are touched, the form is not re-rendered.
    function run(btn, busyText, task, onOk) {
      var label = btn.innerHTML; // innerHTML, so buttons with an icon get it back
      btn.disabled = true;
      btn.textContent = busyText;
      setAcctMsg("", false);
      task().then(function (result) {
        btn.disabled = false;
        btn.innerHTML = label;
        onOk(result);
      }, function (e) {
        btn.disabled = false;
        btn.innerHTML = label;
        setAcctMsg(e && e.message ? e.message : "Что-то пошло не так.", true);
      });
    }

    var open = $("acct-open");
    if (open) open.addEventListener("click", function () {
      a.open = true;
      setAcctMsg("", false);
      if (S.preload) S.preload(); // load the sign-in code now, so the Google window can open instantly on the next tap
      render();
    });
    var close = $("acct-close");
    if (close) close.addEventListener("click", function () { readEmail(); a.open = false; setAcctMsg("", false); render(); });

    var signinTab = $("acct-mode-signin"), signupTab = $("acct-mode-signup");
    if (signinTab) signinTab.addEventListener("click", function () { readEmail(); a.mode = "signin"; setAcctMsg("", false); render(); });
    if (signupTab) signupTab.addEventListener("click", function () { readEmail(); a.mode = "signup"; setAcctMsg("", false); render(); });

    var googleBtn = $("acct-google");
    if (googleBtn) googleBtn.addEventListener("click", function () {
      run(googleBtn, "Открываю Google…", function () { return S.signInWithGoogle(); }, function (res) {
        // No nickname yet? Take the name from the Google account.
        if (!state.profile.n && res && res.displayName) {
          var nick = sanitizeProfile({ n: res.displayName }).n;
          if (nick) { state.profile.n = nick; saveProfile(); }
        }
        a.email = ""; a.info = ""; a.error = ""; a.open = false; render();
      });
    });

    var submit = $("acct-submit");
    function doSubmit() {
      var email = readEmail();
      var pass = $("acct-pass") ? $("acct-pass").value : "";
      if (!email) { setAcctMsg("Введи почту.", true); return; }
      if (!pass) { setAcctMsg("Введи пароль.", true); return; }
      if (a.mode === "signup" && pass.length < 8) { setAcctMsg("Пароль — минимум 8 символов.", true); return; }
      var signup = a.mode === "signup";
      run(submit, signup ? "Создаю…" : "Вхожу…",
        function () { return signup ? S.signUp(email, pass) : S.signIn(email, pass); },
        function () {
          // No nickname yet? Start from the part of the address before the "@".
          // (If the account already has a profile, the first sync replaces this.)
          if (!state.profile.n) {
            state.profile.n = email.split("@")[0].slice(0, NICK_MAX);
            saveProfile();
          }
          a.email = ""; a.info = ""; a.error = ""; a.open = false; render();
        });
    }
    if (submit) submit.addEventListener("click", doSubmit);
    var passInput = $("acct-pass");
    if (passInput) passInput.addEventListener("keydown", function (e) { if (e.key === "Enter") doSubmit(); });

    var forgot = $("acct-forgot");
    if (forgot) forgot.addEventListener("click", function () {
      var email = readEmail();
      if (!email) { setAcctMsg("Введи почту, на которую придёт письмо для сброса пароля.", true); return; }
      run(forgot, "Отправляю…", function () { return S.resetPassword(email); },
        function () { setAcctMsg("Письмо для сброса пароля отправлено на " + email + ".", false); });
    });

    var syncBtn = $("acct-sync");
    if (syncBtn) syncBtn.addEventListener("click", function () {
      run(syncBtn, "Синхронизирую…", function () { return S.syncNow(); }, function () {});
    });

    var supabaseCheck = $("acct-supabase-check");
    if (supabaseCheck) supabaseCheck.addEventListener("click", async function () {
      var status = $("acct-supabase-check-status");
      supabaseCheck.disabled = true;
      supabaseCheck.textContent = "Проверяем только чтение…";
      if (status) status.textContent = "Проверяем Firebase-вход и доступ к таблице sync_items. Запись и удаление не выполняются.";
      try {
        var result = await window.AMSupabaseDiagnostics.check();
        if (status) status.textContent = result.message + " Supabase-синхронизация по-прежнему выключена.";
      } catch (error) {
        if (status) status.textContent = error.message || "Проверка не пройдена. Данные не изменялись.";
      } finally {
        supabaseCheck.disabled = false;
        supabaseCheck.textContent = "Повторить проверку Supabase (только чтение)";
      }
    });

    var supabaseWriteCheck = $("acct-supabase-write-check");
    if (supabaseWriteCheck) supabaseWriteCheck.addEventListener("click", async function () {
      var status = $("acct-supabase-write-check-status");
      if (!window.confirm("Проверка создаст одну временную запись в Supabase, прочитает её и сразу удалит. Продолжить?")) return;
      supabaseWriteCheck.disabled = true;
      supabaseWriteCheck.textContent = "Проверяем запись, чтение и удаление…";
      if (status) status.textContent = "Выполняется контролируемый тест. Существующие данные не затрагиваются.";
      try {
        var result = await window.AMSupabaseDiagnostics.checkWriteReadDelete();
        if (status) status.textContent = result.message + " Основная синхронизация остаётся выключенной.";
      } catch (error) {
        if (status) status.textContent = (error.message || "Тест не пройден.") + " Не включай синхронизацию; если удаление не подтвердилось, сообщи мне.";
      } finally {
        supabaseWriteCheck.disabled = false;
        supabaseWriteCheck.textContent = "Повторить проверку записи и удаления";
      }
    });

    var signout = $("acct-signout");
    if (signout) signout.addEventListener("click", function () {
      run(signout, "Выхожу…", function () { return S.signOut(); },
        function () { a.info = "Ты вышел. Данные остались на этом устройстве."; a.error = ""; render(); });
    });

    var del = $("acct-delete");
    if (del) del.addEventListener("click", function () { a.confirmDelete = true; setAcctMsg("", false); render(); });
    var delCancel = $("acct-delete-cancel");
    if (delCancel) delCancel.addEventListener("click", function () { a.confirmDelete = false; setAcctMsg("", false); render(); });
    var delConfirm = $("acct-delete-confirm");
    if (delConfirm) delConfirm.addEventListener("click", function () {
      var passEl = $("acct-delete-pass"); // absent for Google-only accounts
      var pass = passEl ? passEl.value : "";
      if (passEl && !pass) { setAcctMsg("Введи пароль для подтверждения.", true); return; }
      run(delConfirm, "Удаляю…", function () { return S.deleteAccount(pass); },
        function () { a.confirmDelete = false; a.info = "Аккаунт удалён. Данные остались на этом устройстве."; a.error = ""; render(); });
    });
  }

  var editorReturnScroll=0;
  function closeProfileEditor(saved){
    state.profileEdit=false;
    state.profileDraft=null;
    function restore(){
      window.scrollTo(0,state.accountSettings?editorReturnScroll:0);
      if(saved===true)showToast('Профиль сохранён');
    }
    if(state.accountSettings&&backToRoute(function(r){return r.settings&&!r.editor;},restore))return;
    render();restore();
  }
  function attachProfileHandlers() {
    var $ = function (id) { return document.getElementById(id); };
    var appEl = $("app");

    var openEditor = function () {
      editorReturnScroll=window.scrollY||0;
      state.profileEdit = true;
      state.profileDraft = sanitizeProfile(state.profile);
      render();
      window.scrollTo(0, 0);
    };
    var editBtn = $("prof-edit"), avatarBtn = $("prof-avatar-open");
    if (editBtn) editBtn.addEventListener("click", openEditor);
    if (avatarBtn) avatarBtn.addEventListener("click", openEditor);
    if (!state.profileEdit || !state.profileDraft) return;

    var d = state.profileDraft;
    var readText = function () {
      var n = $("prof-nick"), b = $("prof-bio");
      if (n) d.n = n.value;
      if (b) d.b = b.value;
    };
    appEl.querySelectorAll('[data-profile-style]').forEach(function(el){el.addEventListener('change',function(){
      readText();var kind=el.getAttribute('data-profile-style'),item=Features.shopItem(el.value);
      if(el.value&&(!item||item.kind!==kind||!ownsStyle(item.id)))return;
      d.style=Features.cleanStyle(d.style);d.style[kind]=el.value;render();
    });});
    var refreshPreview = function () {
      var el = $("prof-preview");
      if (el) el.innerHTML = avatarHtml(d);
    };
    var setMsg = function (t) { var m = $("prof-msg"); if (m) m.textContent = t || ""; };
    var outfitSave=$('outfit-save');if(outfitSave)outfitSave.addEventListener('click',function(){
      readText();var name=$('outfit-name').value.trim();if(!name){setMsg('Дай образу название.');return;}
      var list=(d.outfits||[]).slice();if(list.length>=6){setMsg('Сохранено 6 образов. Удали один, чтобы добавить новый.');return;}
      var style=Features.cleanStyle(d.style);Object.keys(style).forEach(function(k){if(!ownsStyle(style[k]))style[k]='';});
      list.push({id:uid(),name:name.slice(0,30),style:style,a:d.a?JSON.parse(JSON.stringify(d.a)):null});
      if(JSON.stringify(list).length>200000){setMsg('В образах слишком много фотографий. Удали один из старых образов или выбери эмодзи.');return;}
      d.outfits=list;render();
    });
    appEl.querySelectorAll('[data-outfit-use]').forEach(function(el){el.addEventListener('click',function(){
      readText();var o=(d.outfits||[]).find(function(o){return o.id===el.getAttribute('data-outfit-use');});if(!o)return;
      var style=Features.cleanStyle(o.style);Object.keys(style).forEach(function(k){if(!ownsStyle(style[k]))style[k]='';});
      d.style=style;d.a=o.a?JSON.parse(JSON.stringify(o.a)):null;render();
    });});
    appEl.querySelectorAll('[data-outfit-delete]').forEach(function(el){el.addEventListener('click',function(){readText();d.outfits=(d.outfits||[]).filter(function(o){return o.id!==el.getAttribute('data-outfit-delete');});render();});});
    var seedFor = function () { return d.a && (d.a.t === "emoji" || d.a.t === "letter") ? d.a.c : seedColor(d.n); };

    var nick = $("prof-nick"), bio = $("prof-bio");
    if (nick) nick.addEventListener("input", function () {
      readText();
      if (!d.a || d.a.t === "letter") refreshPreview(); // the letter avatar follows the nickname
    });
    if (bio) bio.addEventListener("input", readText);

    appEl.querySelectorAll("[data-emoji]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        readText();
        d.a = { t: "emoji", v: btn.getAttribute("data-emoji"), c: seedFor() };
        render();
      });
    });
    appEl.querySelectorAll("[data-letter]").forEach(function (btn) {
      btn.addEventListener("click", function () { readText(); d.a = { t: "letter", c: seedFor() }; render(); });
    });
    appEl.querySelectorAll("[data-color]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        readText();
        var c = Number(btn.getAttribute("data-color"));
        d.a = d.a && d.a.t === "emoji" ? { t: "emoji", v: d.a.v, c: c } : { t: "letter", c: c };
        render();
      });
    });

    var photoBtn = $("prof-photo-btn"), photoInput = $("prof-photo-input");
    if (photoBtn && photoInput) photoBtn.addEventListener("click", function () { photoInput.click(); });
    if (photoInput) photoInput.addEventListener("change", function () {
      var file = photoInput.files && photoInput.files[0];
      if (!file) return;
      readText();
      setMsg("");
      processAvatarFile(file, function (err, dataUrl) {
        if (err) { setMsg(err.message); return; }
        d.a = { t: "img", v: dataUrl };
        render();
      });
    });
    var photoClear = $("prof-photo-clear");
    if (photoClear) photoClear.addEventListener("click", function () { readText(); d.a = null; render(); });

    $('prof-back')?.addEventListener('click',closeProfileEditor);
    $('prof-cancel')?.addEventListener('click',closeProfileEditor);
    var save = $("prof-save");
    var saveEditor = async function () {
      if (save.disabled) return;
      readText();
      save.disabled = true; save.textContent = 'Сохраняю…';
      state.profile = sanitizeProfile(d);
      try {
        await saveProfile();
        if(!leaveAction)closeProfileEditor(true);
        else {state.profileEdit=false;state.profileDraft=null;}
        return true;
      } catch (err) {
        save.disabled = false; save.textContent = 'Сохранить';
        setMsg('Не удалось сохранить профиль. Проверь свободное место и повтори сохранение.');return false;
      }
    };
    usability.saveEditor=saveEditor;
    if (save) save.addEventListener("click", saveEditor);

  }

  /* Library organisation, reading passes and personal showcase. */
  var libraryUI={collection:'',bulk:false,selected:[],compare:false,compareIds:[]};
  var lastUndo=null;
  function cleanLibraryData(raw){
    raw=isPlainObject(raw)?raw:{};
    var ids=new Set(),collections=(Array.isArray(raw.collections)?raw.collections:[]).filter(function(c){if(!c||typeof c.id!=='string'||!c.id||c.id.length>80||ids.has(c.id)||typeof c.name!=='string'||!c.name.trim())return false;ids.add(c.id);return true;}).slice(0,40).map(function(c){return {id:c.id,name:c.name.trim().slice(0,40)};});
    var used={},trash=(Array.isArray(raw.trash)?raw.trash:[]).slice(0,20).map(function(t){if(!t||!Number.isFinite(t.ts))return null;var m=sanitizeImportedManhwa(t.title,used);return m?{ts:t.ts,title:m}:null;}).filter(Boolean);
    var show=isPlainObject(raw.showcase)?raw.showcase:{};
    return {collections:collections,trash:trash,showcase:{titles:(Array.isArray(show.titles)?show.titles:[]).slice(0,3).map(function(id){return typeof id==='string'?id:'';}),achievement:typeof show.achievement==='string'?show.achievement:'',item:typeof show.item==='string'?show.item:''}};
  }
  function libraryData(){return cleanLibraryData(state.profile.library);}
  function currentRun(m){return Number.isInteger(m.readingRun)&&m.readingRun>0?m.readingRun:1;}
  function runJournal(m,run){return Features.journal(m.journal).filter(function(e){return (e.run||1)===(run||currentRun(m));});}
  function saveLibraryData(d){state.profile.library=d;saveProfile();}
  function moveToTrash(ids){
    var d=libraryData(),titles=state.manhwas.filter(function(m){return ids.includes(m.id);});
    if(!titles.length)return false;
    var next=d.trash.filter(function(t){return !ids.includes(t.title.id);}).concat(titles.map(function(m){return {ts:Date.now(),title:JSON.parse(JSON.stringify(m))};}));
    var profile=Object.assign({},state.profile,{library:Object.assign({},d,{trash:next})});
    if(next.length>20||JSON.stringify(profile).length>440000){state.error='Корзина заполнена. Восстанови или удали из неё старые тайтлы, затем повтори.';return false;}
    d.trash=next;saveLibraryData(d);lastUndo={kind:'titles',ids:titles.map(function(m){return m.id;})};
    return true;
  }
  function restoreTitles(ids){
    var d=libraryData(),restored=[];
    d.trash=d.trash.filter(function(t){
      if(!ids.includes(t.title.id))return true;
      if(findManhwa(t.title.id))return true;
      var m=sanitizeImportedManhwa(t.title,{});if(!m)return true;
      m.updatedAt=Date.now();state.manhwas.push(m);restored.push(m.id);return false;
    });
    saveLibraryData(d);save();if(restored.length)lastUndo=null;render();
  }
  function extrasUndoHtml(){
    if(!lastUndo)return '';
    return '<div class="mt-extras-undo" role="status"><span>'+(lastUndo.kind==='genre'?'Жанр «'+escapeHtml(lastUndo.genre)+'» убран':lastUndo.kind==='titles'?'Тайтл перемещён в корзину':'Запись главы '+lastUndo.entry.chapter+' удалена · отмена доступна до перезагрузки')+'</span><button class="mt-ghost-btn" id="extras-undo">Отменить</button><button class="mt-ghost-btn" id="extras-dismiss" aria-label="Скрыть уведомление">×</button></div>';
  }
  function renderLibraryTools(list,menuOnly){
    var d=libraryData();
    libraryUI.selected=libraryUI.selected.filter(function(id){return !!findManhwa(id);});
    var options=d.collections.map(function(c){return '<option value="'+escapeHtml(c.id)+'"'+(libraryUI.collection===c.id?' selected':'')+'>'+escapeHtml(c.name)+'</option>';}).join('');
    var shelf='<nav class="mt-shelf-strip" aria-label="Коллекции">'+d.collections.map(function(c){return '<button class="mt-ghost-btn" data-shelf="'+escapeHtml(c.id)+'" aria-pressed="'+(libraryUI.collection===c.id)+'">'+escapeHtml(c.name)+'</button>';}).join('')+'</nav>';
    var html='<details class="mt-library-menu"'+(libraryUI.menuOpen?' open':'')+'><summary aria-label="Действия библиотеки"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg><span>Действия</span></summary><div class="mt-library-menu-content"><div class="mt-menu-head"><span class="mt-section-eyebrow">МОЯ БИБЛИОТЕКА</span><button type="button" aria-label="Закрыть меню" id="library-menu-close">'+winterNavIcon('M6 6l12 12M6 18 18 6')+'</button></div><div class="mt-menu-actions"><button class="mt-ghost-btn" id="bulk-toggle">'+(libraryUI.bulk?'Завершить выбор':'Выбрать несколько')+'</button><button class="mt-ghost-btn" id="compare-open">Сравнить тайтлы</button></div><details class="mt-collection-tools"'+(libraryUI.collectionsOpen?' open':'')+'><summary>Управление коллекциями · '+d.collections.length+'</summary><form id="collection-create" class="mt-tools-row"><input class="mt-input" id="collection-name" maxlength="40" required placeholder="Например, Перечитать" aria-label="Название коллекции"/><button class="mt-ghost-btn">Создать</button></form>'+d.collections.map(function(c){return '<div class="mt-collection-manage"><input class="mt-input" data-collection-name="'+escapeHtml(c.id)+'" value="'+escapeHtml(c.name)+'" maxlength="40" aria-label="Название коллекции"/><button class="mt-ghost-btn" data-collection-rename="'+escapeHtml(c.id)+'">Сохранить</button><button class="mt-ghost-btn" data-collection-delete="'+escapeHtml(c.id)+'" aria-label="Удалить коллекцию '+escapeHtml(c.name)+'">×</button></div>';}).join('')+'</details>';
    var bulk='';if(libraryUI.bulk)bulk+='<aside class="mt-bulk-dock"><details'+(libraryUI.bulkOpen?' open':'')+'><summary>Действия · '+libraryUI.selected.length+'</summary><div class="mt-bulk-panel"><div class="mt-tools-row"><button class="mt-ghost-btn" id="bulk-all">Выбрать видимые ('+list.length+')</button><button class="mt-ghost-btn" id="bulk-none">Снять выбор</button></div><label>Статус<select id="bulk-status" class="mt-input">'+STATUSES.map(function(s){return '<option value="'+s.id+'">'+s.label+'</option>';}).join('')+'</select></label><button class="mt-ghost-btn" id="bulk-status-apply">Применить статус</button><label>Жанр<input id="bulk-genre" class="mt-input" maxlength="50" placeholder="Например, Фэнтези"/></label><button id="bulk-genre-apply" class="mt-ghost-btn">Добавить жанр</button><label>Коллекция<select class="mt-input" id="bulk-collection"><option value="">Выбери коллекцию</option>'+options+'</select></label><div class="mt-tools-row"><button class="mt-ghost-btn" id="bulk-collection-add">Добавить</button><button class="mt-ghost-btn" id="bulk-collection-remove">Убрать</button></div><button class="mt-ghost-btn" id="bulk-trash">В корзину</button></div></details>'+(libraryUI.selected.length===2?'<button class="mt-ghost-btn" id="bulk-compare">Сравнить</button>':'')+'<button class="mt-ghost-btn" id="bulk-done">Готово</button></aside>';
    if(libraryUI.bulk&&!libraryUI.selected.length){
      bulk='<div class="mt-bulk-start"><button class="mt-ghost-btn" id="bulk-all">Выбрать все видимые</button><button class="mt-ghost-btn" id="bulk-done">Отмена</button></div>';
    }
    html+='<details class="mt-trash"'+(libraryUI.trashOpen?' open':'')+'><summary>Корзина · '+d.trash.length+' / 20</summary><p class="mt-feature-hint">Тайтлы хранятся до восстановления или удаления вручную. Они не участвуют в статистике библиотеки.</p>'+d.trash.slice().reverse().map(function(t){var conflict=!!findManhwa(t.title.id);return '<article><strong>'+escapeHtml(displayTitle(t.title))+'</strong><small>'+new Date(t.ts).toLocaleDateString('ru-RU')+'</small><div class="mt-tools-row"><button class="mt-ghost-btn" data-trash-restore="'+escapeHtml(t.title.id)+'"'+(conflict?' disabled':'')+'>'+(conflict?'Уже в библиотеке':'Восстановить')+'</button><button class="mt-ghost-btn" data-trash-delete="'+escapeHtml(t.title.id)+'">Удалить навсегда</button></div></article>';}).join('')+'</details></div></details>';
    if(menuOnly&&winterAppearance())html=html.slice(0,-'</div></details>'.length)+'<details><summary>Импорт и экспорт</summary>'+renderBackupButtons()+'</details></div></details>';
    if(menuOnly)return html;
    return (d.collections.length?'<section class="mt-library-tools">'+shelf+(libraryUI.collection?'<p class="mt-collection-filter-hint">Нажми на выбранную коллекцию ещё раз, чтобы снять фильтр.</p>':'')+'</section>':'')+bulk;
  }
  function renderTitleTools(m){m=findManhwa(m.id)||m;
    var d=libraryData(),run=currentRun(m);
    return '<section class="mt-title-tools mt-paper"><details><summary>Коллекции и перечитывание</summary><div class="mt-title-collections">'+(d.collections.length?d.collections.map(function(c){return '<label><input type="checkbox" data-title-collection="'+escapeHtml(c.id)+'" data-title-id="'+escapeHtml(m.id)+'"'+((m.collectionIds||[]).includes(c.id)?' checked':'')+'/> '+escapeHtml(c.name)+'</label>';}).join(''):'<p class="mt-feature-hint">Создай коллекцию в библиотеке, затем добавь сюда тайтл.</p>')+'</div><p>Чтение №'+run+'. Новый проход начнётся с главы 0. Предыдущие записи и оценки останутся в истории.</p><button class="mt-ghost-btn" data-reread="'+escapeHtml(m.id)+'"'+(run>=10000?' disabled':'')+'>Начать перечитывание</button>'+renderReadingHistory(m)+'</details></section>';
  }
  function renderReadingHistory(m){
    var run=currentRun(m);if(run===1)return '';
    var passes=Array.from(new Set(Features.journal(m.journal).map(function(e){return e.run||1;}).concat((m.readingRuns||[]).map(function(r){return r.run;})))).filter(function(n){return n<run;}).sort(function(a,b){return b-a;});
    return '<div class="mt-reading-history"><h3>Предыдущие прочтения</h3>'+passes.map(function(n){
      var snapshot=(m.readingRuns||[]).find(function(r){return r.run===n;}),entries=runJournal(m,n),scores=entries.filter(function(e){return e.rating;}),avg=scores.length?scores.reduce(function(s,e){return s+e.rating;},0)/scores.length:null,current=runJournal(m).filter(function(e){return e.rating;}),now=current.length?current.reduce(function(s,e){return s+e.rating;},0)/current.length:null;
      return '<details><summary>Чтение №'+n+' · '+entries.length+' записей</summary>'+(snapshot?'<p>Прочитано до главы '+snapshot.chapter+' · Оценка тайтла на тот момент: '+(snapshot.score===null?'—':Math.round(snapshot.score)+'/100')+'</p>':'')+'<p>Средняя оценка глав: '+(avg===null?'—':avg.toFixed(1)+'/10')+' · Сейчас: '+(now===null?'—':now.toFixed(1)+'/10')+'</p>'+entries.slice().sort(function(a,b){return a.chapter-b.chapter;}).map(function(e){return '<article><b>Глава '+e.chapter+(e.rating?' · '+e.rating+'/10':'')+'</b>'+(e.text?(e.spoiler?'<details><summary>Показать спойлер</summary><p>'+escapeHtml(e.text)+'</p></details>':'<p>'+escapeHtml(e.text)+'</p>'):'')+'<button class="mt-ghost-btn" data-old-entry="'+escapeHtml(e.id)+'" data-old-title="'+escapeHtml(m.id)+'">Удалить запись</button></article>';}).join('')+'</details>';
    }).join('')+'</div>';
  }
  function renderTitleComparison(){
    var ids=libraryUI.compareIds,items=ids.map(findManhwa),valid=items.length===2&&items[0]&&items[1]&&ids[0]!==ids[1];
    var html='<section class="mt-compare-page"><button class="mt-ghost-btn" id="compare-close">← Библиотека</button><h1>Сравнение тайтлов</h1><p class="mt-feature-hint">Личные оценки и впечатления. Сравнение ничего не меняет в библиотеке.</p><div class="mt-compare-pickers">'+[0,1].map(function(i){return '<label>Тайтл '+(i+1)+'<select class="mt-input" data-compare-pick="'+i+'"><option value="">Выбрать</option>'+state.manhwas.map(function(m){return '<option value="'+escapeHtml(m.id)+'"'+(ids[i]===m.id?' selected':'')+'>'+escapeHtml(displayTitle(m))+'</option>';}).join('')+'</select></label>';}).join('')+'</div>';
    if(!valid)return html+'<p>Выбери два разных тайтла.</p></section>';
    html+='<div class="mt-compare-covers">'+items.map(function(m){return '<article>'+journeyCover(m)+'<h2>'+escapeHtml(displayTitle(m))+'</h2><strong>'+(ratedScore(m)===null?'Не оценено':Math.round(ratedScore(m))+' / 100')+'</strong><p>'+escapeHtml((m.genres||[]).join(' · ')||'Без жанров')+'</p></article>';}).join('')+'</div>';
    var names=Array.from(new Set(items.flatMap(function(m){return (m.criteria||[]).map(function(c){return c.name;});})));
    var shared=(items[0].genres||[]).filter(function(g){return (items[1].genres||[]).includes(g);}),scores=items.map(ratedScore);
    html+='<div class="mt-compare-insight"><p><b>Общие жанры:</b> '+escapeHtml(shared.join(' · ')||'Нет общих жанров')+'</p>'+(scores.every(function(n){return n!==null;})?'<p>'+ (scores[0]===scores[1]?'Общие оценки равны.':escapeHtml(displayTitle(items[scores[0]>scores[1]?0:1]))+' выше на <b>'+Math.abs(Math.round(scores[0]-scores[1]))+' балл(а)</b>.')+'</p>':'')+'</div>';
    html+='<div class="mt-compare-table"><div class="mt-compare-row mt-compare-sticky"><b>Критерий</b>'+items.map(function(m){return '<b>'+escapeHtml(displayTitle(m))+'</b>';}).join('')+'</div>'+names.map(function(name){
      var values=items.map(function(m){var c=m.criteria.find(function(c){return c.name===name;});return !m.rated||!c?null:c.score;});
      var both=values.every(function(n){return n!==null;}),delta=both?Math.round(Math.abs(values[0]-values[1])*10)/10:0;
      return '<div class="mt-compare-row"><span>'+escapeHtml(name)+(both?'<small>'+(delta?'Разница '+delta:'Равны')+'</small>':'')+'</span>'+values.map(function(value,i){return '<strong class="'+(both&&value>values[1-i]?'mt-compare-higher':both&&value<values[1-i]?'mt-compare-lower':'')+'">'+(value===null?'—':value+'/10')+(both&&value>values[1-i]?'<small>↑ Выше</small>':'')+'</strong>';}).join('')+'</div>';
    }).join('')+'<div class="mt-compare-row"><span>Главы · средняя</span>'+items.map(function(m){var entries=runJournal(m).filter(function(e){return e.rating;});return '<strong>'+(entries.length?(entries.reduce(function(s,e){return s+e.rating;},0)/entries.length).toFixed(1)+'/10':'—')+'</strong>';}).join('')+'</div></div></section>';
    return html;
  }
  function attachLibraryExtras(root){
    var app=root||document.getElementById('app');
    function bind(id,event,fn){var el=app.querySelector('#'+id);if(el)el.addEventListener(event,fn);}
    function each(selector,event,fn){app.querySelectorAll(selector).forEach(function(el){el.addEventListener(event,function(e){fn(el,e);});});}
    each('[data-library-clear]','click',function(el){var key=el.dataset.libraryClear;if(key==='all'||key==='search')state.searchQuery='';if(key==='all'||key==='status')state.filterStatus='all';if(key==='all'||key==='genre')state.filterGenre='all';if(key==='all'||key==='collection')libraryUI.collection='';if((key==='favorite'||key==='all')&&state.sortMode==='favorite')state.sortMode='recent';if(!refreshLibraryResults())render();});
    function selected(){return state.manhwas.filter(function(m){return libraryUI.selected.includes(m.id);});}
    bind('collection-filter','change',function(e){libraryUI.collection=e.target.value;if(!refreshLibraryResults())render();});
    bind('collection-create','submit',function(e){e.preventDefault();var input=app.querySelector('#collection-name'),name=input.value.trim(),d=libraryData();if(!name)return;if(d.collections.length>=40||d.collections.some(function(c){return c.name.toLowerCase()===name.toLowerCase();})){input.setCustomValidity('Такое имя уже есть или достигнут лимит 40 коллекций.');input.reportValidity();return;}d.collections.push({id:uid(),name:name});saveLibraryData(d);render();});
    bind('collection-name','input',function(e){e.target.setCustomValidity('');});
    each('[data-collection-rename]','click',function(el){var id=el.dataset.collectionRename,d=libraryData(),input=Array.from(app.querySelectorAll('[data-collection-name]')).find(function(x){return x.dataset.collectionName===id;}),name=input.value.trim();if(!name||d.collections.some(function(c){return c.id!==id&&c.name.toLowerCase()===name.toLowerCase();})){input.setCustomValidity('Укажи непустое уникальное имя.');input.reportValidity();return;}d.collections.find(function(c){return c.id===id;}).name=name;saveLibraryData(d);render();});
    each('[data-collection-name]','input',function(el){el.setCustomValidity('');});
    each('[data-collection-delete]','click',function(el){if(!window.confirm('Удалить коллекцию? Сами тайтлы останутся в библиотеке.'))return;var id=el.dataset.collectionDelete,d=libraryData();d.collections=d.collections.filter(function(c){return c.id!==id;});state.manhwas.forEach(function(m){m.collectionIds=(m.collectionIds||[]).filter(function(c){return c!==id;});});if(libraryUI.collection===id)libraryUI.collection='';saveLibraryData(d);save();render();});
    each('[data-title-collection]','change',function(el){var m=findManhwa(el.dataset.titleId);if(!m)return;var ids=new Set(m.collectionIds||[]);if(el.checked)ids.add(el.dataset.titleCollection);else ids.delete(el.dataset.titleCollection);m.collectionIds=Array.from(ids);save();});
    bind('bulk-toggle','click',function(){libraryUI.bulk=!libraryUI.bulk;libraryUI.menuOpen=false;libraryUI.bulkOpen=false;if(!libraryUI.bulk)libraryUI.selected=[];render();});
    each('[data-select-title]','click',function(el){var id=el.dataset.selectTitle;libraryUI.selected=libraryUI.selected.includes(id)?libraryUI.selected.filter(function(x){return x!==id;}):libraryUI.selected.concat(id);render();});
    bind('bulk-all','click',function(){libraryUI.selected=sortedManhwas().filter(function(m){return !libraryUI.collection||(m.collectionIds||[]).includes(libraryUI.collection);}).map(function(m){return m.id;});render();});
    bind('bulk-none','click',function(){libraryUI.selected=[];render();});
    bind('bulk-status-apply','click',function(){var value=app.querySelector('#bulk-status').value,items=selected();if(!items.length)return;if(!window.confirm('Изменить статус у '+items.length+' тайтлов?'))return;items.forEach(function(m){if(m.status===value)return;m.status=value;if(value==='done'){m.completedAt=Date.now();}m.updatedAt=Date.now();logActivity('status',m.id,displayTitle(m),{status:value});});save();render();});
    bind('bulk-genre-apply','click',function(){var g=app.querySelector('#bulk-genre').value.trim();if(!g||!selected().length)return;selected().forEach(function(m){m.genres=Array.from(new Set((m.genres||[]).concat(g)));});save();render();});
    ['add','remove'].forEach(function(action){bind('bulk-collection-'+action,'click',function(){var id=app.querySelector('#bulk-collection').value;if(!id||!selected().length)return;selected().forEach(function(m){m.collectionIds=action==='add'?Array.from(new Set((m.collectionIds||[]).concat(id))):(m.collectionIds||[]).filter(function(x){return x!==id;});});save();render();});});
    bind('bulk-trash','click',function(){var ids=selected().map(function(m){return m.id;});if(!ids.length||!window.confirm('Переместить '+ids.length+' тайтлов в корзину?'))return;if(moveToTrash(ids)){ids.forEach(function(id){cancelRerating(id);purgeAwardReferences(id);});state.manhwas=state.manhwas.filter(function(m){return !ids.includes(m.id);});libraryUI.selected=[];save();}render();});
    each('[data-trash-restore]','click',function(el){restoreTitles([el.dataset.trashRestore]);});
    each('[data-trash-delete]','click',function(el){if(!window.confirm('Удалить этот тайтл из корзины навсегда? Восстановление будет невозможно.'))return;var d=libraryData();d.trash=d.trash.filter(function(t){return t.title.id!==el.dataset.trashDelete;});saveLibraryData(d);if(lastUndo&&lastUndo.kind==='titles')lastUndo=null;render();});
    bind('extras-dismiss','click',function(){lastUndo=null;render();});
    each('[data-old-entry]','click',function(el){var m=findManhwa(el.dataset.oldTitle),entry=m&&Features.journal(m.journal).find(function(e){return e.id===el.dataset.oldEntry;});if(!entry||!window.confirm('Удалить запись из предыдущего прочтения?'))return;lastUndo={kind:'journal',id:m.id,entry:entry};m.journal=Features.journal(m.journal).filter(function(e){return e.id!==entry.id;});save();render();});
    bind('extras-undo','click',function(){if(!lastUndo)return;
      if(lastUndo.kind==='genre'){
        var title=editableManhwa(lastUndo.id);
        if(title&&title.genres&&!title.genres.includes(lastUndo.genre)){
          title.genres.splice(lastUndo.index,0,lastUndo.genre);
          save();
        }
        lastUndo=null;render();return;
      }
      if(lastUndo.kind==='titles'){restoreTitles(lastUndo.ids);return;}var m=findManhwa(lastUndo.id),entry=lastUndo.entry;if(!m){lastUndo=null;render();return;}if(entry.rating&&runJournal(m,entry.run||1).some(function(e){return e.chapter===entry.chapter&&e.rating;})){state.error='У этой главы уже есть новая оценка. Удали её перед восстановлением прежней.';render();return;}if(!Features.journal(m.journal).some(function(e){return e.id===entry.id;}))m.journal=Features.journal(m.journal).concat(entry);lastUndo=null;save();render();});
    function compareSelected(){
      libraryUI.compare=true;libraryUI.menuOpen=false;libraryUI.compareIds=libraryUI.selected.slice(0,2);render();window.scrollTo(0,0);
    }
    bind('compare-open','click',compareSelected);
    bind('bulk-compare','click',compareSelected);
    bind('compare-close','click',function(){libraryUI.compare=false;render();});
    each('[data-compare-pick]','change',function(el){libraryUI.compareIds[Number(el.dataset.comparePick)]=el.value;render();});
    each('[data-reread]','click',function(el){var m=findManhwa(el.dataset.reread);if(!m||currentRun(m)>=10000)return;if(!window.confirm('Начать новое прочтение? Прогресс начнётся с 0, прежние записи и оценки останутся в истории.'))return;var run=currentRun(m),p=Features.readingProgress(m);m.readingRuns=(m.readingRuns||[]).concat({run:run,ended:Date.now(),chapter:p.chapter,score:ratedScore(m)}).slice(-100);m.readingRun=run+1;m.reading={chapter:0,url:p.url,updatedAt:Date.now()};m.status='reading';delete chapterDrafts[m.id];persistChapterDrafts();journalView[m.id]={query:'',sort:'recent'};save();render();});
  }
  var goalsRevision = 0;
  var goalsProcessedRevision = -1;
  function journeyData() { return Features.cleanJourney(state.profile.journey); }
  function goalScoreOf(m){return average(m.criteria);}
  function updateGoals() {
    // Rendering happens after many UI-only actions. Re-scan the library only
    // after a title, goal configuration or achievement actually changes.
    if (goalsProcessedRevision === goalsRevision) return;
    goalsProcessedRevision = goalsRevision;
    var data=journeyData(), changed=false;
    data.personal.forEach(function(g){
      if(g.earned.length>=g.target)return;
      var known=new Set(g.baseline.concat(g.earned));
      Features.goalKeys(state.manhwas,g.metric,goalScoreOf).forEach(function(k){
        if(!known.has(k)&&g.earned.length<g.target){known.add(k);g.earned.push(k);changed=true;}
      });
      if(g.earned.length>=g.target){
        g.baseline=[];
        setTimeout(function(){showToast('Личная цель выполнена!');},350);
      }
    });
    data.goals.forEach(function(g){var o=Features.goalOptions.find(function(o){return o.id===g.id;});
      if(Features.goalDone(g,o,state.unlockedAchievements))return;
      var keys=Features.goalKeys(state.manhwas,o.metric,goalScoreOf).filter(function(k){return !g.baseline.includes(k);});
      keys.forEach(function(k){if(!g.earned.includes(k)){g.earned.push(k);changed=true;}});
    });
    if(changed){state.profile.journey=data;saveProfile();}
    if(data.goals.some(function(g){var o=Features.goalOptions.find(function(o){return o.id===g.id;});return new Set(g.earned).size>=o.target&&!state.unlockedAchievements['goal_reward_'+g.id];})){
      var finished=checkAchievements().filter(function(a){return a.id.indexOf('goal_reward_')===0;});
      if(finished.length)setTimeout(function(){showToast(finished.length===1?'Цель выполнена: '+finished[0].name:'Выполнено целей: '+finished.length);},350);
    }
  }
  // Slots and lists shared by the goals screen and the notifications.
  function goalState(){
    var data=journeyData(),byId={},done=new Set(),active=[];
    Features.goalOptions.forEach(function(o){byId[o.id]=o;if(state.unlockedAchievements['goal_reward_'+o.id])done.add(o.id);});
    data.goals.forEach(function(g){var o=byId[g.id];if(!o)return;if(Features.goalDone(g,o,state.unlockedAchievements))done.add(o.id);else active.push({g:g,o:o});});
    data.personal.forEach(function(g){
      if(g.earned.length>=g.target)done.add(g.id);
      else active.push({g:g,o:{id:g.id,name:g.name,text:Features.personalMetrics[g.metric],target:g.target,personal:true}});
    });
    var activeIds=new Set(active.map(function(x){return x.o.id;}));
    var left=Features.goalOptions.filter(function(o){return !done.has(o.id)&&!activeIds.has(o.id);});
    return {personal:data.personal,active:active,done:done,activeIds:activeIds,left:left,free:Math.max(0,Features.GOAL_LIMIT-active.length)};
  }
  function renderGoals(){
    var ui=state.journeyUI,gs=goalState(),group=ui.goalGroup||'all',LIMIT=Features.GOAL_LIMIT,total=Features.goalOptions.length+gs.personal.length;
    var winter=winterAppearance(),rewardFirst=winter&&ui.goalRewardFirst;
    var pips='';for(var i=0;i<LIMIT;i++)pips+='<i class="mt-goal-pip'+(i<gs.active.length?' on':'')+'"></i>';
    var html='<section class="mt-journey-panel mt-goal-overview"><h2>Мои цели</h2><details class="mt-goal-help"><summary>Как это работает</summary><p>Выбери до '+LIMIT+' целей одновременно. Когда цель выполнена, она уходит в список выполненных, а на её место можно взять новую. Учитываются новые результаты после выбора, без дедлайнов. Награда за каждую цель выдаётся один раз.</p></details>'+
      '<div class="mt-goal-slots" role="status"><span class="mt-goal-pips" aria-hidden="true">'+pips+'</span><strong>'+(gs.active.length>LIMIT?'Активных: '+gs.active.length+' (лимит — '+LIMIT+')':'Активных: '+gs.active.length+' / '+LIMIT)+'</strong><span>Выполнено: '+gs.done.size+' из '+total+'</span></div>';
    if(winter)html+='<progress class="mt-goal-total" aria-label="Выполненные цели" value="'+gs.done.size+'" max="'+total+'"></progress>';
    if(gs.active.length){
      html+='<div class="mt-goal-grid">'+gs.active.map(function(x){var g=x.g,o=x.o,n=Math.min(o.target,new Set(g.earned).size);return '<article class="mt-goal-card selected"><div class="mt-goal-compact-top"><span class="mt-section-eyebrow">'+(n===o.target?'ЦЕЛЬ ДОСТИГНУТА ✓':'В ПУТИ')+'</span><span class="mt-goal-compact-reward">'+(o.personal?'Личная цель':'+'+o.reward+' XP · +'+o.reward+' монет')+'</span></div><h3>'+escapeHtml(o.name)+'</h3><p>'+o.text+'</p><div class="mt-goal-count">'+n+' <span>/ '+o.target+'</span><strong>'+Math.floor(100*n/o.target)+'%</strong></div><progress value="'+n+'" max="'+o.target+'" aria-label="'+o.text+'"></progress><button class="mt-ghost-btn" data-goal-remove="'+o.id+'">Убрать цель</button></article>';}).join('')+'</div>';
    }
    if(gs.free>0)html+='<button type="button" class="mt-ghost-btn" id="personal-goal-new">＋ Создать свою цель</button>';
    if(gs.free>0&&gs.left.length)html+='<div class="mt-goal-free" role="status"><strong>'+(gs.free===1?'Есть 1 свободное место':'Свободных мест: '+gs.free)+'</strong><span>Выбери новую цель из списка ниже.</span></div>';
    html+='</section>';
    html+='<section class="mt-journey-panel mt-goal-library"><h2>Новые цели</h2>';
    if(!gs.left.length){
      html+='<div class="mt-event-empty"><strong>Ты выполнил все цели!</strong><p>Новые цели появятся в следующих обновлениях.</p></div>';
    }else{
      var groups=[{id:'all',name:'Все'}].concat(Features.goalGroups.filter(function(gr){return gs.left.some(function(o){return o.group===gr.id;});}));
      if(!groups.some(function(gr){return gr.id===group;}))group='all';
      html+='<div class="mt-goal-groups" role="group" aria-label="Тип цели">'+groups.map(function(gr){var n=gr.id==='all'?gs.left.length:gs.left.filter(function(o){return o.group===gr.id;}).length;return '<button data-goal-group="'+gr.id+'" aria-pressed="'+(group===gr.id)+'">'+gr.name+' <small>'+n+'</small></button>';}).join('')+'</div>';
      var shown=gs.left.filter(function(o){return group==='all'||o.group===group;}),hidden=0;
      if(winter){
        html+='<button type="button" id="goal-reward-sort" aria-pressed="'+!!rewardFirst+'">'+winterIcon('coins')+' '+(rewardFirst?'Сначала крупные награды':'По умолчанию')+' <span>'+(rewardFirst?'✓':'↓')+'</span></button>';
        if(rewardFirst)shown.sort(function(a,b){return b.reward-a.reward;});
      }
      if(group==='all'&&!ui.goalAll){if(!rewardFirst)shown.sort(function(a,b){return a.reward-b.reward;});hidden=Math.max(0,shown.length-6);shown=shown.slice(0,6);}
      html+='<div class="mt-goal-list">'+shown.map(function(o){
        var grp=Features.goalGroups.find(function(gr){return gr.id===o.group;});
        return '<article class="mt-goal-card compact"><div class="mt-goal-compact-top"><span class="mt-section-eyebrow">'+(winter?winterIcon(({read:'book',rate:'star',diary:'calendar',library:'bag',taste:'theme'})[o.group]):'')+(grp?grp.name.toUpperCase():'')+'</span><span class="mt-goal-compact-reward">+'+o.reward+' XP · +'+o.reward+' монет</span></div><h3>'+o.name+'</h3><p>'+o.text+'</p>'+
          (gs.free>0?'<button class="mt-ghost-btn" data-goal-add="'+o.id+'">Выбрать цель</button>':'<button class="mt-ghost-btn" disabled aria-disabled="true">Нет свободных мест</button>')+'</article>';}).join('')+'</div>'+
        (hidden?'<button class="mt-ghost-btn mt-goal-more" data-goal-all="1">Показать все цели · ещё '+hidden+'</button>':(group==='all'&&ui.goalAll&&gs.left.length>6?'<button class="mt-ghost-btn mt-goal-more" data-goal-all="0">Свернуть список</button>':''));
    }
    html+='</section>';
    if(gs.done.size){
      html+='<details class="mt-journey-panel mt-goal-done"><summary>Выполненные цели · '+gs.done.size+'</summary><ul>'+
        gs.personal.filter(function(g){return gs.done.has(g.id);}).map(function(g){
          return '<li>✓ <div><strong>'+escapeHtml(g.name)+'</strong><small>'+Features.personalMetrics[g.metric]+' · '+g.target+'</small></div></li>';
        }).join('')+Features.goalOptions.filter(function(o){return gs.done.has(o.id);}).map(function(o){return '<li><span aria-hidden="true">✓</span><div><strong>'+o.name+'</strong><small>'+o.text+' · +'+o.reward+' XP</small></div></li>';}).join('')+'</ul></details>';
    }
    return html;
  }
  function journeyCover(m) {return m.coverUrl ? '<img loading="lazy" src="'+escapeHtml(m.coverUrl)+'" alt="" />' : winterAppearance()&&m.id?'<span class="mt-journey-placeholder mt-winter-book">'+coverArtPlaceholder(m)+'</span>':'<span class="mt-journey-placeholder">AM</span>';}
  /* ---------- seasonal events: live tab while running, archive afterwards ---------- */
  var EVENT_REGISTRY=[{
    id:'halloween',name:'Ночь историй',season:'Хэллоуин 2026',icon:'☾',dates:'18 октября — 2 ноября 2026',
    reward:'До 800 XP и 800 монет · 7 эксклюзивных украшений',total:7,
    windowAt:function(t){return Features.halloweenWindow(t);},
    earned:function(){return Features.halloweenQuests.filter(function(q){return state.unlockedAchievements[q.id];});},
    render:function(){return renderHalloween();}
  },{
    id:'winter',name:'Зимняя сказка',season:'Новый год 2026',icon:'❄',dates:'1 — 31 декабря 2026',
    reward:'До 1600 XP и 1600 монет · 16 эксклюзивов',total:7,
    windowAt:function(t){var w=Features.winterWindow(t);return {active:w.active||Features.winterFinalWindow(t).active,upcoming:w.upcoming};},
    earned:function(){return Features.winterQuests.filter(function(q){return state.unlockedAchievements[q.id];});},
    render:function(){return renderWinter();}
  }];
  function liveEvent(){return EVENT_REGISTRY.find(function(e){var w=e.windowAt(Date.now());return w.active||w.upcoming;})||null;}
  function endedEvents(){return EVENT_REGISTRY.filter(function(e){var w=e.windowAt(Date.now());return !w.active&&!w.upcoming;});}
  function renderEventArchive(){
    var ui=state.journeyUI,ended=endedEvents(),open=ui.archiveEvent&&EVENT_REGISTRY.find(function(e){return e.id===ui.archiveEvent;});
    if(open)return '<button class="mt-ghost-btn mt-archive-back" data-archive-back>← Архив событий</button>'+open.render();
    var cards=ended.map(function(e){
      var got=e.earned(),xp=got.reduce(function(sum,q){return sum+q.xp;},0);
      return '<article class="mt-event-card"><div class="mt-event-card-top"><span class="mt-event-icon" aria-hidden="true">'+e.icon+'</span><div><small>'+e.season+'</small><h3>'+e.name+'</h3></div></div>'+
        '<p class="mt-event-dates">'+e.dates+' · завершено</p>'+
        '<div class="mt-event-stats"><strong>'+got.length+' / '+e.total+'</strong><span>наград в твоей коллекции'+(xp?' · +'+xp+' XP':'')+'</span></div>'+
        '<progress max="'+e.total+'" value="'+got.length+'" aria-label="Награды события «'+e.name+'»"></progress>'+
        '<button class="mt-primary-btn" data-archive-open="'+e.id+'">Открыть событие</button></article>';
    }).join('');
    return '<section class="mt-journey-panel mt-event-archive"><div class="mt-section-eyebrow">АРХИВ СОБЫТИЙ</div><h2>Прошедшие события</h2>'+
      '<p>Завершённые события и твои результаты в них. Полученные награды остаются в профиле навсегда.</p>'+
      (cards?'<div class="mt-event-list">'+cards+'</div>':'<div class="mt-event-empty"><strong>Пока пусто</strong><p>Когда сезонное событие закончится, оно появится здесь.</p></div>')+'</section>';
  }

  var halloweenPreview='harvest';
  function renderHalloween(){
    var w=Features.halloweenWindow(Date.now()),p=Features.halloweenProgress(state.manhwas,state.activityLog,state.unlockedAchievements,Date.now()),quests=Features.halloweenQuests;
    var claimed=quests.filter(function(q){return state.unlockedAchievements[q.id];}).length;
    var style=halloweenPreview==='harvest'?{theme:'theme-h26-harvest',frame:'frame-h26-thorns',badge:'badge-h26-pumpkin'}:{theme:'theme-h26-manor',frame:'frame-h26-spectral',badge:'badge-h26-keeper'};
    return '<section class="mt-halloween"><header class="mt-halloween-hero"><span class="mt-section-eyebrow">СЕЗОННОЕ СОБЫТИЕ · 2026</span><span class="mt-halloween-moon" aria-hidden="true">✦</span><h2>Ночь<br><em>историй.</em></h2><p>Зажги фонари своей библиотеки.<br>У каждой истории есть светлая сторона.</p><span class="mt-halloween-date">18 октября — 2 ноября · '+(w.active?'Событие идёт':w.upcoming?'Скоро открытие':'Событие завершено')+'</span></header><div class="mt-halloween-progress"><div><strong>'+claimed+' / 7</strong><span>наград в твоей коллекции</span></div><progress max="7" value="'+claimed+'" aria-label="Полученные награды события"></progress><p>До 800 XP и 800 монет · 7 эксклюзивных украшений</p></div><div class="mt-halloween-intro"><h3>'+(w.active||w.upcoming?'Собери свою ночь':'Ночь позади')+'</h3><p>'+(w.active||w.upcoming?'Задания выполняются автоматически по действиям с 18 октября. Награды выдаются один раз и остаются навсегда. Применить их можно в редакторе профиля.':'Событие закончилось: задания закрыты, а полученные награды остались у тебя навсегда. Применить их можно в редакторе профиля.')+'</p></div><div class="mt-halloween-preview-tabs"><button class="mt-ghost-btn" data-halloween-preview="harvest" aria-pressed="'+(halloweenPreview==='harvest')+'">Тыквенная долина</button><button class="mt-ghost-btn" data-halloween-preview="manor" aria-pressed="'+(halloweenPreview==='manor')+'">Лунный особняк</button></div><div class="mt-shop-preview'+styleClasses(style)+'"><span class="mt-section-eyebrow">ПРИМЕРКА НАГРАД СОБЫТИЯ</span><div class="mt-shop-preview-person"><div class="mt-shop-avatar">'+avatarHtml(state.profile)+'</div><div><strong>'+escapeHtml(displayNick())+'</strong>'+styleBadge(style)+'<p>Твоя история продолжается после полуночи.</p></div></div></div><button class="mt-ghost-btn" id="halloween-wardrobe">Мои украшения →</button><div class="mt-halloween-quests">'+quests.map(function(q,i){var earned=!!state.unlockedAchievements[q.id],n=earned?q.target:Math.min(p[q.metric],q.target),item=Features.shopItem(q.reward);return '<article class="mt-halloween-quest'+(earned?' earned':'')+(i===6?' finale':'')+'"><div class="mt-halloween-quest-top"><span aria-hidden="true">'+q.icon+'</span><small>'+(i===6?'ФИНАЛЬНАЯ НАГРАДА':'ЗАДАНИЕ 0'+(i+1))+'</small><b>'+(earned?'✓ Получено':!w.active?'Закрыто':n+' / '+q.target)+'</b></div><h3>'+q.name+'</h3><p>'+q.text+'</p><progress max="'+q.target+'" value="'+n+'" aria-label="'+q.name+'"></progress><div class="mt-halloween-reward"><span>'+({theme:'Тема',frame:'Рамка',badge:'Значок'})[item.kind]+' · '+item.name+'</span><strong>+'+q.xp+' XP · '+q.xp+' ◈</strong></div>'+(!earned&&w.active&&i<6?'<button class="mt-ghost-btn" data-halloween-go="'+(q.metric==='dark'?'catalog':'library')+'">'+(q.metric==='dark'?'Найти мрачную историю ↗':'К моей библиотеке →')+'</button>':'')+'</article>';}).join('')+'</div><details class="mt-halloween-rules"><summary>Как считается прогресс</summary><p>Событие идёт до конца 2 ноября 2026 года по времени устройства. Для заданий по главам учитываются разные главы; повторная запись той же главы не увеличивает счётчик. Дни считаются по записям дневника, оценкам тайтлов и завершениям — просто открывать приложение недостаточно.</p><p>До получения награды прогресс зависит от сохранённых записей. Удалённые данные могут уменьшить его. Полученные награды сохраняются при синхронизации и в резервной копии, даже после завершения события. Новые награды после закрытия события не выдаются.</p></details></section>';
  }

  var winterPreview='valley';
  function grantWinterXp(xp,coins){
    xp=Math.max(0,Math.floor(Number(xp)||0));coins=Math.max(0,Math.floor(Number(coins)||0));
    if(xp){state.totalXp+=xp;saveXp();}
    if(coins){state.winter.coins=(state.winter.coins||0)+coins;saveWinter();}
    state.winter.stats=state.winter.stats||{xp:0,coins:0};
    state.winter.stats.xp=(state.winter.stats.xp||0)+xp;
    state.winter.stats.coins=(state.winter.stats.coins||0)+coins;
  }
  var winterHistorySequence=0;
  function recordWinterHistory(type,title,values,item,id){
    values=values||{};var history=state.winter.history=Array.isArray(state.winter.history)?state.winter.history:[];
    var key=id||('w26-'+Date.now()+'-'+(++winterHistorySequence));if(history.some(function(e){return e.id===key;}))return;
    var flakes=Math.floor(Number(values.flakes)||0),xp=Math.floor(Number(values.xp)||0),coins=Math.floor(Number(values.coins)||0);
    var earned=Number.isFinite(Number(values.earned))?Math.max(0,Math.floor(Number(values.earned))):Math.max(0,flakes),spent=Number.isFinite(Number(values.spent))?Math.max(0,Math.floor(Number(values.spent))):Math.max(0,-flakes);
    if(!flakes&&!xp&&!coins&&!item&&!earned&&!spent)return;
    history.push({id:key,ts:Date.now(),type:type||'reward',title:String(title||'Зимняя награда').slice(0,140),flakes:flakes,earned:earned,spent:spent,xp:Math.max(0,xp),coins:coins,item:item||''});
    if(history.length>500)history.splice(0,history.length-500);
  }
  function grantWinterItem(id){if(id&&Features.shopItem(id)&&!state.winter.owned.includes(id)){state.winter.owned.push(id);return true;}return false;}
  function winterAdventEntry(day){
    return (state.winter.history||[]).find(function(entry){return entry.id==='advent:'+day;});
  }
  function renderWinterRewardDetails(entry){
    if(!entry)return '<p class="mt-winter-reveal-note">Детали подарка не сохранились в истории.</p>';
    var flakes=Number.isFinite(entry.earned)?entry.earned:Math.max(0,entry.flakes||0);
    var rewards=[
      [entry.xp,'star',' XP','Опыт'],
      [entry.coins,'coins',' монет','Монеты'],
      [flakes,'snow',' снежинок','Снежинки']
    ].filter(function(reward){return reward[0]>0;}).map(function(reward){
      return '<div class="mt-winter-reveal-reward"><span>'+winterIcon(reward[1])+'</span><div><strong>+'+
        reward[0]+reward[2]+'</strong><small>'+reward[3]+'</small></div></div>';
    });
    var item=(entry.item||'').replace(/(?: · )?Заморозка · −\d+ ❄$/,'');
    var special=item?'<div class="mt-winter-reveal-special"><span>'+winterIcon('gift')+'</span><div><small>Особая награда</small><strong>'+escapeHtml(item)+'</strong></div></div>':'';
    var freeze=entry.spent>0?'<p class="mt-winter-reveal-note">'+winterIcon('snow')+' Использована заморозка · −'+entry.spent+' ❄</p>':'';
    return (rewards.length?'<div class="mt-winter-reveal-grid">'+rewards.join('')+'</div>':'')+special+freeze;
  }
  function renderWinterRewardHeader(id,title,date,icon,closeAttributes){
    return '<header class="mt-winter-reveal-header"><button type="button" class="mt-winter-reveal-close" aria-label="Закрыть" '+closeAttributes+'>'+
      winterIcon('missed')+'</button><div class="mt-winter-reveal-art">'+winterIcon(icon)+'</div>'+
      (date?'<p class="mt-winter-reveal-subtitle">'+date+'</p>':'')+'<h2 id="'+id+'">'+title+'</h2></header>';
  }
  function renderWinterRewardReveal(day){
    var entry=winterAdventEntry(day);
    if(!entry)return '';
    return renderWinterRewardHeader('winter-reveal-title','Подарок открыт!',day+' декабря','gift','data-winter-reward-dismiss')+
      '<div class="mt-winter-reveal-body">'+renderWinterRewardDetails(entry)+
      '<button type="button" class="mt-primary-btn mt-winter-reveal-action" data-winter-reward-close autofocus>Отлично!</button></div>';
  }
  function showWinterRewardReveal(day){
    var content=renderWinterRewardReveal(day);if(!content)return;
    var old=document.getElementById('winter-reward-reveal');if(old)old.remove();
    var dialog=document.createElement('dialog');dialog.id='winter-reward-reveal';dialog.className='mt-winter-reward-dialog mt-winter-reward-fresh';
    dialog.setAttribute('aria-labelledby','winter-reveal-title');dialog.innerHTML=content;document.body.appendChild(dialog);
    function remove(){
      dialog.remove();
      var dayButton=document.querySelector('[data-advent-day="'+day+'"]');
      if(dayButton)dayButton.focus({preventScroll:true});
    }
    function close(){
      if(typeof dialog.close==='function')dialog.close();
      else remove();
    }
    dialog.addEventListener('close',remove,{once:true});
    dialog.querySelectorAll('[data-winter-reward-close],[data-winter-reward-dismiss]').forEach(function(button){
      button.addEventListener('click',close);
    });
    dialog.addEventListener('click',function(e){if(e.target===dialog)close();});
    if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');
  }
  function playWinterChime(freq){
    if(!uiSettings.eventEffects||uiSettings.reduceMotion||window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    try{var Ctx=window.AudioContext||window.webkitAudioContext;if(!Ctx)return;var ctx=new Ctx(),osc=ctx.createOscillator(),gain=ctx.createGain();osc.type='sine';osc.frequency.value=freq||880;gain.gain.setValueAtTime(.0001,ctx.currentTime);gain.gain.exponentialRampToValueAtTime(.045,ctx.currentTime+.025);gain.gain.exponentialRampToValueAtTime(.0001,ctx.currentTime+.55);osc.connect(gain);gain.connect(ctx.destination);osc.start();osc.stop(ctx.currentTime+.58);osc.onended=function(){ctx.close();};}catch(e){}
  }
  function playWinterAdventSound(){
    if(!uiSettings.eventEffects)return;
    try{
      var Ctx=window.AudioContext||window.webkitAudioContext;if(!Ctx)return;
      var ctx=new Ctx(),notes=[659.25,783.99,987.77,1318.51],start=ctx.currentTime+.02;
      if(ctx.state==='suspended'&&ctx.resume)ctx.resume();
      notes.forEach(function(freq,i){
        var osc=ctx.createOscillator(),gain=ctx.createGain(),at=start+i*.13;
        osc.type='sine';osc.frequency.setValueAtTime(freq,at);
        gain.gain.setValueAtTime(.0001,at);gain.gain.exponentialRampToValueAtTime(.035,at+.025);gain.gain.exponentialRampToValueAtTime(.0001,at+.42);
        osc.connect(gain);gain.connect(ctx.destination);osc.start(at);osc.stop(at+.44);
      });
      setTimeout(function(){ctx.close().catch(function(){});},1100);
    }catch(e){}
  }

  function winterXpMultiplier(){var now=Date.now(),active=(state.winter.boosts||[]).filter(function(b){return b.expires>now;});state.winter.boosts=active;return active.reduce(function(max,b){return Math.max(max,1+(Number(b.pct)||0)/100);},1);}
  function winterDayKey(date){
    return date.getFullYear()+'-'+pad2(date.getMonth()+1)+'-'+pad2(date.getDate());
  }
  function updateWinterStreak(){
    if(!Features.winterWindow(Date.now()).active)return;
    var now=new Date(),today=winterDayKey(now),v=state.winter;
    if(!Array.isArray(v.freezeGrants)){
      v.freezeBase=v.freezes||0;
      v.freezes=v.freezeBase;
      v.freezeGrants=[];
      v.freezeUses=[];
      if(v.freezes<3){v.freezeGrants.push(0);v.freezes++;}
      if(v.lastDay===today)saveWinter();
    }
    if(v.lastDay===today)return;
    var prev=v.lastDay?new Date(v.lastDay.replace(/-/g,'/')):null;
    var gap=prev?Math.round((new Date(now.getFullYear(),now.getMonth(),now.getDate())-new Date(prev.getFullYear(),prev.getMonth(),prev.getDate()))/86400000):0;
    if(prev&&gap<=0)return;
    var yesterday=new Date(now.getFullYear(),now.getMonth(),now.getDate()-1).getDate();if(v.lastDay&&yesterday>=1&&!v.opened.includes(yesterday)&&!v.freezeGrants.includes(yesterday)&&(v.freezes||0)<3){v.freezeGrants.push(yesterday);v.freezes++;}
    v.streak=gap===1?(v.streak||0)+1:1;v.maxStreak=Math.max(v.maxStreak||0,v.streak);v.lastDay=today;
    var bonus=({1:2,3:4,7:8,14:12,21:16,30:20})[v.streak]||0;
    v.flakes=(v.flakes||0)+5+bonus;v.collected=(v.collected||0)+5+bonus;recordWinterHistory('reward','Ежедневный бонус · серия '+v.streak+' дн.',{flakes:5+bonus},'','streak:'+today);saveWinter();
  }
  function spawnWinterSnowflake(){
    if(!Features.winterWindow(Date.now()).active||Math.random()>.4)return;
    var v=state.winter,dayKey=winterDayKey(new Date());
    if(v.randomDay!==dayKey){v.randomDay=dayKey;v.randomToday=0;}
    if((v.randomToday||0)>=15||Date.now()-(v.lastSpawn||0)<15000)return;
    v.lastSpawn=Date.now();var old=document.getElementById('winter-floating-flake');if(old)old.remove();
    var el=document.createElement('button');el.id='winter-floating-flake';el.type='button';el.textContent='❄';el.setAttribute('aria-label','Собрать снежинки');
    el.style.cssText='position:fixed;z-index:9999;left:'+(12+Math.random()*76)+'%;top:'+(18+Math.random()*62)+'%;font-size:30px;color:#d9f2ff;text-shadow:0 0 16px #7fb8d8;animation:mtWinterFloat 2.8s ease-in-out infinite;background:transparent;border:0;padding:12px;cursor:pointer';
    document.body.appendChild(el);var timer=setTimeout(function(){el.remove();},10000);
    el.addEventListener('click',function(){clearTimeout(timer);var amount=Math.min(1+Math.floor(Math.random()*5),15-(v.randomToday||0));v.flakes+=amount;v.collected=(v.collected||0)+amount;v.randomToday=(v.randomToday||0)+amount;recordWinterHistory('bonus','Найденная снежинка',{flakes:amount});saveWinter();playWinterChime(990);el.classList.add('collected');el.textContent='+'+amount+' ❄';el.disabled=true;setTimeout(function(){el.remove();},650);});
  }
  function openWinterAdvent(day){
    var w=Features.winterWindow(Date.now()),today=w.active?new Date().getDate():0,r=Features.adventRewards.find(function(x){return x.day===day;});
    if(!r||!w.active||day>today||state.winter.opened.includes(day))return false;
    if(day<today){
      updateWinterStreak();
      if(!(state.winter.freezes>0)||state.winter.flakes<2)return false;
      state.winter.freezeUses.push(day);
      state.winter.freezes--;
      state.winter.flakes-=2;
      state.winter.spent=(state.winter.spent||0)+2;
    }
    var doubled=state.winter.doubleNext&&!state.winter.doubleUsed;
    var mult=doubled?2:1;
    if(doubled)state.winter.doubleUsed=true;
    state.winter.doubleNext=false;
    var xp=(r.xp||0)*mult,coins=(r.coins||0)*mult,flakes=(r.snowflakes||0)*mult;var historyCoins=coins,historyXp=xp,historyFlakes=flakes,historyItem='';
    if(r.type==='double'){state.winter.doubleNext=true;historyItem='Следующий подарок будет удвоен';}
    if(r.type==='boost'||r.type==='finale'){state.winter.boosts.push({pct:r.boost||50,expires:Date.now()+(r.duration||24)*3600000});historyItem='Бонус +'+(r.boost||50)+'% XP · '+(r.duration||24)+' ч.';}
    if(r.type==='surprise'){var n=Math.floor(Math.random()*4);if(n===0)xp+=40*mult;else if(n===1)coins+=60*mult;else if(n===2)flakes+=5*mult;else if(!grantWinterItem('badge-w26-advent-snow')){flakes+=5*mult;historyItem='Повторный предмет · компенсация +'+(5*mult)+' ❄';}else historyItem=Features.shopItem('badge-w26-advent-snow').name;}
    historyFlakes=flakes;historyXp=xp;historyCoins=coins;
    grantWinterXp(xp,coins);state.winter.flakes+=flakes;state.winter.collected=(state.winter.collected||0)+flakes;
    if(r.reward){grantWinterItem(r.reward);historyItem=Features.shopItem(r.reward).name;}(r.items||[]).forEach(function(id){grantWinterItem(id);var it=Features.shopItem(id);if(it)historyItem+=(historyItem?', ':'')+it.name;});
    if(day<today){historyFlakes-=2;historyItem+=(historyItem?' · ':'')+'Заморозка · −2 ❄';}
    recordWinterHistory('reward','Подарок адвента · день '+day,{flakes:historyFlakes,earned:flakes,spent:day<today?2:0,xp:historyXp,coins:historyCoins},historyItem,'advent:'+day);
    state.winter.opened.push(day);state.winter.opened.sort(function(x,y){return x-y;});
    saveWinter();playWinterAdventSound();return true;
  }
  function winterPurchaseKey(id,period){
    if(period==='week'){var d=new Date(),start=new Date(d.getFullYear(),0,1),week=Math.floor(((d-start)/86400000+start.getDay())/7);return id+':'+d.getFullYear()+'-w'+week;}
    return id+':'+(period==='event'?'event':'all');
  }
  function buyWinterItem(id,final){
    var list=final?Features.winterFinalShopItems:Features.winterShopItems,it=list.find(function(x){return x.id===id;});
    var now=Date.now(),w=Features.winterWindow(now),finalWindow=Features.winterFinalWindow(now);
    if(!it||state.winter.converted||!(final?finalWindow.active:w.active)||state.winter.flakes<(it.price||0))return false;
    var contents=winterShopContents(it);
    if(contents.length&&contents.every(function(item){return state.winter.owned.includes(item);}))return false;
    var purchaseKey=winterPurchaseKey(id,it.period),used=state.winter.purchases[purchaseKey]||0,purchaseXp=0,purchaseCoins=0,purchaseFlakes=0,purchaseItem='';
    if(it.type==='snowflake'){
      if(id==='free_pouch'){var pouchWait=state.winter.pouchClaimedAt?Date.now()-state.winter.pouchClaimedAt<259200000:state.winter.pouchDay!=null&&new Date().getDate()-state.winter.pouchDay<3;if(pouchWait)return false;}
      if(id==='final_gift'&&state.winter.finalGift)return false;
      if(id==='free_pouch')state.winter.pouchDay=new Date().getDate();else state.winter.finalGift=true;
      state.winter.flakes+=(id==='final_gift'?10:5);state.winter.collected=(state.winter.collected||0)+(id==='final_gift'?10:5);if(id==='free_pouch'){state.winter.pouchClaimedAt=Date.now();state.winter.pouchDay=new Date().getDate();}recordWinterHistory('bonus',it.name,{flakes:id==='final_gift'?10:5,earned:id==='final_gift'?10:5},'','pouch:'+id+':'+Date.now());
    } else {
      if(it.limit&&used>=it.limit)return false;
      state.winter.flakes-=it.price;state.winter.spent=(state.winter.spent||0)+it.price;state.winter.purchases[purchaseKey]=used+1;
      if(it.item){grantWinterItem(it.item);var purchasedItem=Features.shopItem(it.item);purchaseItem=purchasedItem?purchasedItem.name:'';}
      if(id==='winter-queen-set'){['theme-winter-queen','frame-winter-rose','badge-winter-flower'].forEach(grantWinterItem);purchaseItem='Комплект «Зимняя королева»';}
      if(id==='midnight_set'){['theme-winter-fireworks','frame-winter-sparkler','badge-winter-newyear-night'].forEach(grantWinterItem);purchaseItem='Комплект «Новогодняя ночь»';}
      if(it.type==='boost')state.winter.boosts.push({pct:id==='boost200'?200:id==='boost100'?100:50,expires:Date.now()+(id==='boost100'||id==='boost200'?12:24)*3600000});
      if(it.type==='convert'){if(id==='convert_xp'||id==='final_xp'){purchaseXp=id==='convert_xp'?200:150;grantWinterXp(purchaseXp,0);}else{purchaseCoins=id==='convert_coins'?200:150;grantWinterXp(0,purchaseCoins);}}
      if(it.type==='boost')purchaseItem=purchaseItem||'Бонус опыта на ограниченное время';
      if(it.type==='surprise'){if(it.big){var rare=id==='mega_chest'?['theme-winter-fireworks','frame-winter-sparkler','badge-winter-newyear-night']:['theme-winter-aurora','frame-winter-throne','badge-winter-bars'],availableRare=rare.filter(function(itemId){return !state.winter.owned.includes(itemId);});if(availableRare.length){var rareId=availableRare[Math.floor(Math.random()*availableRare.length)];grantWinterItem(rareId);purchaseItem=Features.shopItem(rareId).name;}else{purchaseFlakes=id==='mega_chest'?30:15;state.winter.flakes+=purchaseFlakes;state.winter.collected=(state.winter.collected||0)+purchaseFlakes;purchaseItem='Коллекция собрана · компенсация +'+purchaseFlakes+' ❄';}}else{var n=Math.floor(Math.random()*4);if(n===0){purchaseXp=60;grantWinterXp(purchaseXp,0);}else if(n===1){purchaseCoins=80;grantWinterXp(0,purchaseCoins);}else if(n===2){purchaseFlakes=8;state.winter.flakes+=8;state.winter.collected=(state.winter.collected||0)+8;}else if(!grantWinterItem('badge-w26-advent-star')){purchaseFlakes=8;state.winter.flakes+=8;state.winter.collected=(state.winter.collected||0)+8;purchaseItem='Повторный значок · компенсация +8 ❄';}else purchaseItem=Features.shopItem('badge-w26-advent-star').name;}}
    }
    if(it.type!=='snowflake')recordWinterHistory('purchase','Покупка · '+it.name,{flakes:-it.price+purchaseFlakes,earned:purchaseFlakes,spent:it.price,xp:purchaseXp,coins:purchaseCoins},purchaseItem,'purchase:'+purchaseKey+':'+(used+1)+':'+Date.now());
    saveWinter();playWinterChime(820);return true;
  }
  var winterShopFilter='all';
  function winterShopCategory(it){if(['theme','frame','badge','bundle'].includes(it.type))return 'cosmetics';if(it.type==='boost'||it.type==='snowflake')return 'boosts';if(it.type==='surprise')return 'chests';if(it.type==='convert')return 'exchange';return 'all';}
  function winterShopDetails(it){
    if(it.id==='chest')return 'Шансы: 25% · +60 XP, 25% · +80 монет, 25% · +8 ❄, 25% · значок. Повторный значок заменяется на +8 ❄.';
    if(it.id==='big_chest')return 'Гарантированно один из 3 эксклюзивов: Северное сияние, Морозный трон или Снежный барс. Уже полученные предметы исключаются; за полную коллекцию — +15 ❄.';
    if(it.id==='mega_chest')return 'Гарантированно один из 3 предметов финальной витрины. Дубликаты исключаются; за полную коллекцию — +30 ❄.';
    if(it.id==='free_pouch')return 'Можно забрать бесплатно один раз в 3 дня. Следующая доступность считается по времени получения.';
    if(it.id==='final_gift')return 'Однократный подарок финальной витрины.';
    if(it.type==='convert')return 'Лимит: '+(it.limit||0)+' обменов за '+(it.period==='week'?'неделю':'событие')+'.';
    if(it.type==='boost')return 'Буст действует ограниченное время. Одновременно применяется самый сильный активный множитель.';
    if(it.type==='bundle')return 'В коллекцию добавятся недостающие украшения.';
    return it.desc||'Награда за снежинки.';
  }
  function winterShopContents(it){
    if(it.item)return [it.item];
    if(it.id==='winter-queen-set')return ['theme-winter-queen','frame-winter-rose','badge-winter-flower'];
    if(it.id==='midnight_set')return ['theme-winter-fireworks','frame-winter-sparkler','badge-winter-newyear-night'];
    return [];
  }
  function renderWinterBundleSummary(it,items,now){
    var missing=items.filter(function(item){return !ownsStyle(item.id);});
    var list='<ul class="mt-winter-bundle">'+items.map(function(item){
      var owned=ownsStyle(item.id);
      return '<li><span>'+escapeHtml(item.name)+'</span><strong class="'+(owned?'is-owned':'')+'">'+(owned?'Уже есть':'Добавится')+'</strong></li>';
    }).join('')+'</ul>';
    if(!missing.length)return list;
    var activeOffers=(Features.winterWindow(now).active?Features.winterShopItems:[]).concat(
      Features.winterFinalWindow(now).active?Features.winterFinalShopItems:[]);
    var prices=missing.map(function(item){
      var offer=activeOffers.find(function(product){return product.item===item.id;});
      return offer&&offer.price;
    });
    if(!prices.every(Number.isFinite))return list+'<p class="mt-winter-bundle-price">Часть недостающих предметов сейчас нельзя купить отдельно.</p>';
    var separate=prices.reduce(function(sum,price){return sum+price;},0),difference=separate-it.price;
    return list+'<p class="mt-winter-bundle-price">По отдельности: '+winterFlakes(separate)+' · '+
      (difference>0?'набор дешевле на '+winterFlakes(difference):difference<0?'по отдельности дешевле на '+winterFlakes(-difference):'цена одинаковая')+'</p>';
  }
  function allWinterShopItems(){return Features.winterShopItems.concat(Features.winterFinalShopItems);}
  function winterShopGoal(){
    var id=state.winter.shopGoal&&state.winter.shopGoal.id;
    return allWinterShopItems().find(function(it){return it.id===id;});
  }
  function renderWinterShopGoal(){
    var goal=winterShopGoal();
    if(!goal)return '';
    var owned=winterShopContents(goal).every(function(id){return state.winter.owned.includes(id);});
    var saved=Math.min(goal.price,state.winter.flakes),missing=goal.price-saved;
    var now=Date.now(),final=Features.winterFinalShopItems.includes(goal);
    var available=final?Features.winterFinalWindow(now).active:Features.winterWindow(now).active;
    var status=owned?'Награда получена':!available?'Витрина сейчас закрыта':missing?'Осталось '+missing+' ❄':'Снежинок хватает';
    return '<aside class="mt-winter-saving"><div><small>Цель накопления</small><strong>'+escapeHtml(goal.name)+'</strong><span>'+status+'</span></div><progress max="'+goal.price+'" value="'+(owned?goal.price:saved)+'" aria-label="Накоплено снежинок на цель"></progress><button type="button" class="mt-ghost-btn" data-winter-goal="" aria-label="Убрать цель накопления">Убрать цель</button></aside>';
  }
  function showWinterShopPreview(it,trigger){
    var items=winterShopContents(it).map(Features.shopItem).filter(Boolean);
    if(!items.length)return;
    var style=activeStyle();
    items.forEach(function(item){style[item.kind]=item.id;});
    var dialog=document.createElement('dialog');
    dialog.className='mt-winter-entry-dialog mt-winter-shop-preview';
    dialog.setAttribute('aria-labelledby','winter-shop-preview-title');
    dialog.innerHTML='<form method="dialog"><h2 id="winter-shop-preview-title">'+escapeHtml(it.name)+'</h2><div class="mt-shop-preview'+styleClasses(style)+'"><div class="mt-shop-preview-person"><div class="mt-shop-avatar">'+avatarHtml(state.profile)+'</div><div><strong>'+escapeHtml(displayNick())+'</strong>'+styleBadge(style)+'</div></div></div><ul>'+items.map(function(item){return '<li>'+escapeHtml(item.name)+'</li>';}).join('')+'</ul><button class="mt-ghost-btn" autofocus>Закрыть примерку</button></form>';
    document.body.appendChild(dialog);
    dialog.addEventListener('close',function(){dialog.remove();if(trigger.isConnected)trigger.focus({preventScroll:true});});
    dialog.showModal();
  }
  function renderWinterShop(forceFinal){
    var now=Date.now(),w=Features.winterWindow(now),finalWindow=Features.winterFinalWindow(now);
    var list=forceFinal?Features.winterFinalShopItems:Features.winterShopItems,canBuy=forceFinal?finalWindow.active:w.active;
    var filters=[['all','Всё','bag'],['cosmetics','Украшения','star'],['boosts','Бонусы','flame'],['chests','Сундуки','gift'],['exchange','Обмен','swap']];
    var visible=list.filter(function(it){return winterShopFilter==='all'||winterShopCategory(it)===winterShopFilter;});
    visible.sort(function(a,b){return Number(b.price===0)-Number(a.price===0);});
    var rows=visible.map(function(it){return renderWinterShopCard(it,forceFinal,canBuy,now);}).join('');
    var earned=Number(state.winter.collected)||0,spent=Number(state.winter.spent)||0;
    var coins=Features.coinBalance(state.totalXp,state.shop,state.winter.coins);
    return '<section class="mt-winter-shop mt-winter-shop-redesign" id="'+(forceFinal?'winter-final-shop':'winter-shop')+'" tabindex="-1"><header class="mt-winter-shop-head">'+
      '<div class="mt-winter-shop-links">'+renderWinterBack()+(!forceFinal&&finalWindow.active?'<button type="button" class="mt-winter-back" data-winter-jump="winter-final-shop">Новогодняя витрина <span aria-hidden="true">↘</span></button>':'')+'</div>'+
      '<h3>'+(forceFinal?'Новогодняя <em>витрина</em>':'Магазин <em>зимы</em>')+'</h3>'+
      '<div class="mt-winter-wallet-stats mt-winter-balances"><span><strong>Снежинки</strong><b>'+winterFlakes(state.winter.flakes)+'</b><small>Покупки здесь</small></span>'+
      '<span><strong>Монеты</strong><b>◈ '+coins.toLocaleString('ru-RU')+'</b><small>Покупки в магазине профиля</small></span></div>'+
      (forceFinal&&finalWindow.active?'<p>Витрина открыта до конца 3 января. Осталось <strong class="mt-winter-countdown" data-winter-countdown-mode="final" data-winter-countdown>--:--:--</strong></p>':'')+
      (!canBuy?'<p class="mt-winter-shop-closed">Витрина сейчас закрыта.</p>':'')+'</header>'+
      '<nav class="mt-winter-shop-filters" aria-label="Категории зимнего магазина">'+filters.map(function(x){
        return '<button type="button" data-winter-shop-filter="'+x[0]+'" aria-pressed="'+(winterShopFilter===x[0])+'">'+winterIcon(x[2])+x[1]+'</button>';
      }).join('')+'</nav><div class="mt-winter-shop-grid">'+(rows||'<p class="mt-winter-shop-empty">В этой категории пока нет товаров.</p>')+'</div>'+
      '<details class="mt-shop-info"><summary>Как получить снежинки</summary><p>Снежинки дают за подарки и задания. За активность можно находить до 15 дополнительных снежинок в день.</p>'+
      '<p>Получено '+earned+' ❄ · Потрачено '+spent+' ❄</p></details></section>';
  }
  function renderWinterShopCard(it,final,canBuy,now){
    var used=state.winter.purchases[winterPurchaseKey(it.id,it.period)]||0;
    var items=winterShopContents(it).map(Features.shopItem).filter(Boolean);
    var goalSelected=state.winter.shopGoal&&state.winter.shopGoal.id===it.id;
    var owned=(items.length&&items.every(function(item){return state.winter.owned.includes(item.id);}))||
      (it.type==='bundle'&&used>0)||(it.id==='final_gift'&&state.winter.finalGift);
    var cooldown=it.id==='free_pouch'?(state.winter.pouchClaimedAt?Math.max(0,259200000-(now-state.winter.pouchClaimedAt)):
      state.winter.pouchDay!=null?Math.max(0,(3-(new Date(now).getDate()-state.winter.pouchDay))*86400000):0):0;
    var limitReached=!!(it.limit&&used>=it.limit),missing=Math.max(0,it.price-state.winter.flakes),closed=!canBuy||state.winter.converted;
    var unavailable=owned?'Получено':closed?'Покупки закрыты':cooldown?'Через '+Math.ceil(cooldown/86400000)+' дн.':
      limitReached?'Лимит исчерпан':missing?'Не хватает '+winterFlakes(missing):'';
    var details=winterShopDetails(it);
    var info=(details!==it.desc&&details!=='Награда за снежинки.'?'<p>'+escapeHtml(details)+'</p>':'')+
      (items.length>1?renderWinterBundleSummary(it,items,now):'');
    var itemTypes={theme:'Тема',frame:'Рамка',badge:'Значок',bundle:'Набор',boost:'Бонус',surprise:'Сундук',convert:'Обмен',snowflake:'Подарок'};
    var kindIcon={theme:'theme',frame:'frame',badge:'star',bundle:'gift',boost:'flame',surprise:'lock',convert:'swap',snowflake:'gift'};
    var art=items[0]&&items[0].image;
    return '<article class="mt-winter-shop-item'+(owned?' is-owned':'')+'" data-winter-kind="'+it.type+'"><div class="mt-winter-shop-product">'+
      '<div class="mt-winter-product-art'+(items[0]?' mt-'+items[0].id:'')+'">'+(art?'<img src="'+escapeHtml(art)+'" alt="" loading="lazy">':winterIcon(kindIcon[it.type]))+'</div>'+
      '<div class="mt-winter-shop-item-main"><small>'+itemTypes[it.type]+'</small><h4>'+escapeHtml(it.name)+'</h4>'+
      (it.desc?'<p>'+escapeHtml(it.desc)+'</p>':'')+(it.limit?'<small class="mt-winter-shop-limit">Использовано '+used+' из '+it.limit+'</small>':'')+'</div></div>'+
      (info?'<details class="mt-winter-product-info"><summary>'+(items.length>1?'Состав набора':it.type==='surprise'?'Что внутри':'Условия')+'</summary>'+info+'</details>':'')+
      '<div class="mt-winter-shop-action"><b>'+(it.price?winterFlakes(it.price):'Бесплатно')+'</b>'+
      '<button type="button" class="'+(unavailable?'mt-ghost-btn':'mt-primary-btn')+'" data-winter-buy="'+it.id+'" data-winter-final="'+(final?'1':'0')+'"'+purchaseAttributes(!!unavailable)+'>'+
      (unavailable||(it.price?(it.type==='convert'?'Обменять':'Купить'):'Забрать'))+'</button></div>'+
      (items.length?'<div class="mt-winter-cosmetic-actions"><button type="button" class="mt-ghost-btn" data-winter-try="'+it.id+'">Примерить</button>'+
        (!owned&&!closed?'<button type="button" class="mt-ghost-btn" data-winter-goal="'+it.id+'" aria-pressed="'+!!goalSelected+'">'+(goalSelected?'В цели':'Копить')+'</button>':'')+'</div>':'')+'</article>';
  }
  function renderWinterFinalShop(){return renderWinterShop(true);}

  function finalizeWinterEvent(choice){
    if(!Features.winterFinalWindow(Date.now()).ended||state.winter.converted||!state.winter.flakes||!['xp','coins'].includes(choice))return false;
    var bank=Math.min(500,Math.max(0,Number(state.winter.flakes)||0)),remainder=Math.max(0,(Number(state.winter.flakes)||0)-bank),amount=bank*5;
    var xp=choice==='xp'?amount:0,coins=choice==='coins'?Math.floor(bank*7.5):0;
    if(bank){grantWinterXp(xp,coins);recordWinterHistory('convert','Конвертация остатка снежинок',{flakes:-bank,spent:bank,xp:xp,coins:coins},'','winter-convert');}
    state.winter.bank=(state.winter.bank||0)+remainder;state.winter.spent=(state.winter.spent||0)+bank;
    state.winter.converted=true;state.winter.convertedAmount=bank;state.winter.conversionChoice=choice;state.winter.flakes=0;state.winter.streak=0;state.winter.freezes=0;saveWinter();return true;
  }
  function renderWinterConversion(){
    if(!Features.winterFinalWindow(Date.now()).ended||state.winter.converted||!state.winter.flakes)return '';
    var flakes=Math.max(0,Number(state.winter.flakes)||0),bank=Math.min(500,flakes),reward=bank*5,coinReward=Math.floor(bank*7.5),remainder=Math.max(0,flakes-bank);
    return '<section class="mt-winter-conversion" tabindex="-1"><span class="mt-section-eyebrow">ПОСЛЕДНИЙ ЗИМНИЙ БОНУС</span><h3>Куда направить снежинки?</h3><p>У тебя осталось <strong>'+flakes+' ❄</strong>. Обменять можно до 500 ❄. Выбор доступен один раз.</p><div class="mt-winter-conversion-options"><button type="button" class="mt-primary-btn" data-winter-convert="xp" >Получить '+reward+' XP и '+reward+' к балансу магазина</button><button type="button" class="mt-ghost-btn" data-winter-convert="coins" >Получить '+coinReward+' монет без XP</button></div>'+(remainder?'<small>'+remainder+' ❄ сверх лимита останутся в зимнем банке до следующего события.</small>':'<small>Выбор можно сделать только один раз.</small>')+'</section>';
  }
  function isWinterDecoration(item){return /^(w26_|advent_|winter-shop$)/.test(item.eventOnly||'');}
  function renderWinterStats(){
    if(!Features.winterWindow(Date.now()).ended)return '';
    var q=Features.winterQuests.filter(function(x){return !!state.unlockedAchievements[x.id];}),decorations=Features.shopItems.filter(isWinterDecoration);
    var owned=decorations.filter(function(item){return ownsStyle(item.id);}).length;
    var st=state.winter.stats||{},vals=[[state.winter.opened.length+'/31','Ячеек адвента'],[state.winter.collected||0,'Собрано ❄'],[state.winter.spent||0,'Потрачено ❄'],[q.length+'/7','Квестов выполнено'],[owned+'/'+decorations.length,'Эксклюзивов получено'],[state.winter.maxStreak||0,'Максимальный стрик'],[st.xp||0,'XP от события'],[st.coins||0,'Монет от события']];
    return renderWinterConversion()+'<section class="mt-winter-stats"><h3>Итоги «Зимней сказки»</h3><div class="mt-winter-stats-grid">'+vals.map(function(v){return '<div class="mt-winter-stat"><b>'+v[0]+'</b><span>'+v[1]+'</span></div>';}).join('')+'</div></section>';
  }
  var WINTER_LATER_KEY='mt-winter-advent-later';
  var winterEntryPromptShown='';
  function winterPromptDeferred(date){
    try{return appLocalStorage().getItem(WINTER_LATER_KEY)===winterDayKey(date);}
    catch(e){return false;}
  }
  function maybeShowWinterAdventPrompt(){
    if(document.documentElement.classList.contains('am-launch-active'))return;
    if(state.selectedId||catalog.detail||document.querySelector('dialog[open]'))return;
    var now=new Date(),w=Features.winterWindow(now.getTime()),day=now.getDate(),dayKey=winterDayKey(now);
    if(!uiSettings.giftStartup||!w.active||winterEntryPromptShown===dayKey||winterPromptDeferred(now)||(state.winter.opened||[]).includes(day))return;
    winterEntryPromptShown=dayKey;
    var existing=document.getElementById('winter-entry-advent');if(existing)existing.remove();
    var dialog=document.createElement('dialog');dialog.id='winter-entry-advent';dialog.className='mt-winter-entry-dialog';
    dialog.innerHTML='<div class="mt-winter-entry-art" aria-hidden="true">🎁</div><span class="mt-section-eyebrow">ЗИМНЯЯ СКАЗКА · АДВЕНТ</span><h2>Твой подарок<br><em>на сегодня</em></h2><p>Окошко №'+day+' уже ждёт. Внутри — маленький зимний сюрприз.</p><button type="button" class="mt-primary-btn" data-winter-entry-claim>Забрать награду</button><button type="button" class="mt-winter-entry-later" data-winter-entry-close>Позже</button>';
    document.body.appendChild(dialog);
    if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');
    var close=function(){if(dialog.open&&typeof dialog.close==='function')dialog.close();dialog.remove();};
    var later=function(){try{appLocalStorage().setItem(WINTER_LATER_KEY,dayKey);}catch(e){}close();};
    dialog.querySelector('[data-winter-entry-close]').addEventListener('click',later);
    dialog.addEventListener('cancel',function(e){e.preventDefault();later();});
    dialog.querySelector('[data-winter-entry-claim]').addEventListener('click',function(){
      if(winterDayKey(new Date())!==dayKey){close();maybeShowWinterAdventPrompt();return;}
      if(!openWinterAdvent(day))return;
      checkAchievements();close();render();showWinterRewardReveal(day);
    });
    dialog.addEventListener('click',function(e){if(e.target===dialog)later();});
  }

  function winterEventProgressData(){
    var opened=Array.from(new Set((state.winter.opened||[]).filter(function(day){return Number.isInteger(day)&&day>=1&&day<=31;})));
    var coreQuests=Features.winterQuests.slice(0,6).filter(function(q){return !!state.unlockedAchievements[q.id];}).length;
    var total=37,completed=Math.min(total,opened.length+coreQuests),percent=Math.floor(completed/total*100);
    return {opened:opened.length,quests:coreQuests,total:total,completed:completed,percent:percent,
      milestones:[{at:25,flakes:5,label:'Первая искра'},{at:50,flakes:8,label:'Половина пути'},{at:75,flakes:12,label:'Почти чудо'},{at:100,flakes:20,label:'Зимняя легенда'}]};
  }
  function updateWinterMilestones(progress){
    if(!Features.winterWindow(Date.now()).active)return [];
    state.winter.milestones=Array.isArray(state.winter.milestones)?state.winter.milestones:[];
    var newly=[];
    progress.milestones.forEach(function(m){
      if(progress.percent>=m.at&&!state.winter.milestones.includes(m.at)){
        state.winter.milestones.push(m.at);state.winter.flakes=(state.winter.flakes||0)+m.flakes;
        state.winter.collected=(state.winter.collected||0)+m.flakes;recordWinterHistory('reward','Этап «'+m.label+'»',{flakes:m.flakes},'','milestone:'+m.at);newly.push(m);
      }
    });
    if(newly.length){state.winter.milestones.sort(function(a,b){return a-b;});saveWinter();
      showToast('Этап прогресса достигнут: '+newly.map(function(m){return m.label+' · +'+m.flakes+' ❄';}).join(' · '));
    }
    return newly;
  }
  function renderWinterOverallProgress(progress){
    var claimed=Array.isArray(state.winter.milestones)?state.winter.milestones:[];
    var next=progress.milestones.find(function(m){return progress.percent<m.at;});
    var left=next?Math.ceil(progress.total*next.at/100)-progress.completed:0;
    var stages=progress.milestones.map(function(m,index){
      var reached=progress.percent>=m.at,paid=claimed.includes(m.at),isNext=next&&next.at===m.at;
      var status=paid?'Награда получена':reached?'Этап достигнут':isNext?'Следующий этап':'Впереди';
      return '<div class="mt-winter-milestone'+(reached?' reached':'')+(paid?' claimed':'')+(isNext?' next':'')+'" data-winter-stage="'+m.at+'"><span>'+(paid?'✓':index+1)+'</span><div><small>'+m.label+'</small><b>'+m.at+'% · +'+winterFlakes(m.flakes)+'</b></div><em role="img" title="'+status+'" aria-label="'+status+'">'+(paid?'✓':reached?'✦':winterIcon('lock'))+'</em></div>';
    }).join('');
    return '<section class="mt-winter-overall" aria-label="Общий прогресс события">'+
      '<div class="mt-winter-overall-head"><div><span class="mt-section-eyebrow">ПУТЬ ЗИМНЕЙ СКАЗКИ</span><h3>'+progress.completed+' из '+progress.total+' целей</h3></div><strong>'+progress.percent+'%</strong></div>'+
      '<div class="mt-winter-overall-track" role="progressbar" aria-label="Общий прогресс зимнего события" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'+progress.percent+'"><span style="width:'+progress.percent+'%"></span></div>'+
      '<p class="mt-winter-path-counts">Подарки '+progress.opened+'/31 <span aria-hidden="true">·</span> Задания '+progress.quests+'/6</p>'+
      '<details class="mt-winter-path-details"><summary>'+(next?'До '+next.at+'% ещё '+left+' '+(left===1?'цель':left<5?'цели':'целей')+' · +'+winterFlakes(next.flakes):'Все этапы')+'</summary><div class="mt-winter-milestones">'+stages+'</div><p>Награды выдаются один раз. «Хранитель Зимы» считается отдельно.</p></details></section>';
  }
  function renderWinterUpcoming(now,w){
    var preview=winterPreview==='valley'?{name:'Снежная долина',theme:'theme-w26-winter',frame:'frame-w26-frost',badge:'badge-w26-snowflake'}:{name:'Новогодняя ночь',theme:'theme-w26-newyear',frame:'frame-w26-garland',badge:'badge-w26-keeper'};
    var milestones=[{at:25,flakes:5,label:'Первая искра'},{at:50,flakes:8,label:'Половина пути'},{at:75,flakes:12,label:'Почти чудо'},{at:100,flakes:20,label:'Зимняя легенда'}];
    var stages=milestones.map(function(m){return '<div class="mt-winter-milestone preview"><span>'+m.at+'%</span><small>'+m.label+'</small><b>+'+m.flakes+' ❄</b><em>После старта</em></div>';}).join('');
    return '<section class="mt-winter mt-winter-upcoming">'+
      '<header class="mt-winter-hero"><span class="mt-section-eyebrow">СЕЗОННОЕ СОБЫТИЕ · 2026</span><h2>Зимняя<br><em>сказка.</em></h2><p>Свет в снегу. Совсем скоро твоя библиотека станет частью зимней истории.</p><span class="mt-winter-date">1 — 31 декабря · скоро открытие</span></header>'+
      '<section class="mt-winter-countdown-card"><span class="mt-section-eyebrow">ДО НАЧАЛА СОБЫТИЯ</span><div class="mt-winter-countdown" data-winter-countdown-mode="start" data-winter-countdown aria-label="Обратный отсчёт до начала события"><div class="mt-winter-countdown-unit"><span data-countdown-value="days">--</span><small>дней</small></div><i aria-hidden="true">:</i><div class="mt-winter-countdown-unit"><span data-countdown-value="hours">00</span><small>часов</small></div><i aria-hidden="true">:</i><div class="mt-winter-countdown-unit"><span data-countdown-value="minutes">00</span><small>минут</small></div><i aria-hidden="true">:</i><div class="mt-winter-countdown-unit"><span data-countdown-value="seconds">00</span><small>секунд</small></div></div><p>Открытие 1 декабря в 00:00 по местному времени</p></section>'+
      '<section class="mt-winter-overall mt-winter-overall-preview" aria-label="Предварительный общий прогресс"><div class="mt-winter-overall-head"><div><span class="mt-section-eyebrow">ТВОЙ БУДУЩИЙ ПУТЬ · 37 ЦЕЛЕЙ</span><h3>Путь зимней сказки</h3></div><strong>0%</strong></div><div class="mt-winter-overall-count"><b>0 / 37</b><span>событие ещё не началось</span></div><div class="mt-winter-overall-track" role="progressbar" aria-label="Предварительный прогресс зимнего события" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span style="width:0%"></span></div>'+
      '<div class="mt-winter-progress-sources"><div><span>🎁</span><small>Адвент-календарь</small><b>0 / 31</b></div><div><span>✦</span><small>Основные задания</small><b>0 / 6</b></div></div>'+
      '<div class="mt-winter-milestone-heading"><span class="mt-section-eyebrow">ЧЕТЫРЕ ВЕХИ ЗИМНЕЙ СКАЗКИ</span><small>Дополнительные награды за прогресс</small></div><div class="mt-winter-milestones">'+stages+'</div>'+
      '<p>Общий результат складывается из открытых подарков и выполненных основных заданий. Финальное достижение учитывается отдельно.</p></section>'+
      '<div class="mt-winter-upcoming-grid"><article><span>🎁</span><b>31 подарок</b><small>Адвент-календарь с ежедневными сюрпризами</small></article><article><span>✦</span><b>6 заданий</b><small>Прогресс засчитывается автоматически по твоим действиям</small></article><article><span>❄</span><b>Зимние награды</b><small>Четыре этапа принесут в общей сложности 45 снежинок</small></article></div>'+
      '<div class="mt-winter-intro"><h3>Загляни в зимнюю сказку</h3><p>Можно заранее посмотреть один из праздничных образов. Календарь, задания и награды станут доступны с началом события.</p><div class="mt-winter-preview-tabs"><button class="mt-ghost-btn" data-winter-preview="valley" aria-pressed="'+(winterPreview==='valley')+'">Снежная долина</button><button class="mt-ghost-btn" data-winter-preview="night" aria-pressed="'+(winterPreview==='night')+'">Новогодняя ночь</button></div><div class="mt-winter-preview"><strong>'+preview.name+'</strong><span>Тема · '+Features.shopItem(preview.theme).name+' / '+Features.shopItem(preview.frame).name+' / '+Features.shopItem(preview.badge).name+'</span></div></div>'+
      '<p class="mt-winter-upcoming-note">Событие начнётся автоматически. Твои обычные данные библиотеки останутся на месте.</p></section>';
  }

  var winterHistoryFilter='all',winterHistoryExpanded=false;
  function renderWinterHistory(){
    var all=(Array.isArray(state.winter.history)?state.winter.history:[]).slice().sort(function(a,b){return b.ts-a.ts;});
    var total=all.length,received=Math.max(0,Number(state.winter.collected)||0),spent=Math.max(0,Number(state.winter.spent)||0);
    var filtered=all.filter(function(e){return winterHistoryFilter==='all'||(winterHistoryFilter==='received'&&e.type!=='purchase'&&(e.flakes>0||e.xp>0||e.coins>0||e.item))||(winterHistoryFilter==='spent'&&(e.type==='purchase'||e.flakes<0||e.coins<0))||(winterHistoryFilter==='other'&&e.flakes===0&&(e.xp>0||e.coins>0||e.item));});
    var shown=winterHistoryExpanded?filtered:filtered.slice(0,12);
    var rows=shown.map(function(e){var date=new Date(e.ts),day=date.toLocaleDateString('ru-RU',{day:'numeric',month:'long'}),time=date.toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}),delta=[];if(e.flakes)delta.push((e.flakes>0?'+':'')+e.flakes+' '+winterIcon('snow'));if(e.xp)delta.push('+'+e.xp+' XP');if(e.coins)delta.push((e.coins>0?'+':'')+e.coins+' ◈');return '<article class="mt-winter-history-row"><span class="mt-winter-history-icon">'+winterIcon(({purchase:'bag',xp:'star',convert:'swap',bonus:'snow'})[e.type]||'gift')+'</span><div class="mt-winter-history-copy"><strong>'+escapeHtml(e.title)+'</strong>'+(e.item?'<small>'+escapeHtml(e.item)+'</small>':'')+((e.spent>0&&e.earned>0)?'<small>Расход '+winterFlakes(e.spent)+' · получено '+winterFlakes(e.earned)+'</small>':'')+'<time>'+day+' · '+time+'</time></div><b class="'+(e.flakes<0?'negative':'positive')+'">'+(delta.join(' · ')||'Предмет')+'</b></article>';}).join('');
    return '<section class="mt-winter-history" id="winter-history" tabindex="-1"><header><div><span class="mt-section-eyebrow">ТВОЯ ЗИМНЯЯ КОЛЛЕКЦИЯ</span><h3>История наград</h3></div><span class="mt-winter-history-total">'+total+' '+(total%10===1&&total%100!==11?'операция':total%10>=2&&total%10<=4&&!(total%100>=12&&total%100<=14)?'операции':'операций')+'</span></header>'+renderWinterBack()+'<div class="mt-winter-history-summary"><div><b>+'+received+winterIcon('snow')+'</b><small>Получено</small></div><div><b>−'+spent+winterIcon('snow')+'</b><small>Потрачено</small></div></div><nav class="mt-winter-history-filters" aria-label="Фильтр истории наград">'+[['all','Все'],['received','Получено'],['spent','Потрачено'],['other','XP и предметы']].map(function(x){return '<button type="button" data-winter-history-filter="'+x[0]+'" aria-pressed="'+(winterHistoryFilter===x[0])+'">'+x[1]+'</button>';}).join('')+'</nav>'+(rows?'<div class="mt-winter-history-list">'+rows+'</div>':'<div class="mt-winter-history-empty"><span>'+winterIcon('snow')+'</span><strong>История пока пуста</strong><p>Здесь появятся реальные операции с наградами и снежинками.</p></div>')+(filtered.length>12?'<button type="button" class="mt-ghost-btn mt-winter-history-more" data-winter-history-more>'+(winterHistoryExpanded?'Свернуть историю':'Показать ещё · '+(filtered.length-12))+'</button>':'')+'</section>';
  }
  function winterAdventStatus(day,today,active,done){
    if(done)return 'Подарок открыт';
    if(!active)return 'Календарь закрыт';
    if(day>today)return 'Откроется '+day+' декабря';
    if(day===today)return 'Подарок за сегодня';
    if(!state.winter.freezes&&state.winter.flakes<2)return 'Нужны заморозка и 2 снежинки';
    if(!state.winter.freezes)return 'Нужна заморозка';
    if(state.winter.flakes<2)return 'Не хватает '+(2-state.winter.flakes)+' снежинок';
    return 'Открыть за 1 заморозку и 2 снежинки';
  }
  function winterNavIcon(path){
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+path+'"/></svg>';
  }
  function renderWinterShortcuts(shopId,giftAvailable){
    var destinations=[
      [shopId,'Магазин','M5 8h14l1 13H4L5 8Zm4 2V6a3 3 0 1 1 6 0v4'],
      ['winter-quests','Задания','m3 7 2 2 4-4m-6 10 2 2 4-4m4-6h8m-8 8h8'],
      ['winter-history','История наград','M3 11a9 9 0 1 1 2.5 7m-2.5-7V5m0 6h6m3-4v5l3 2'],
      ['winter-calendar','Календарь','M4 5h16v16H4zm0 5h16M8 3v4m8-4v4m-7 7h1m4 0h1m-6 3h1m4 0h1']
    ];
    var arrow=winterNavIcon('M6 6l12 12M9 18h9V9');
    return '<nav class="mt-winter-shortcuts" aria-label="Быстрые переходы">'+destinations.map(function(item){
      return '<button type="button" class="mt-winter-shortcut"'+(giftAvailable&&item[0]==='winter-calendar'?' data-gift-available':'')+' data-winter-jump="'+item[0]+'"><span class="mt-winter-shortcut-icon">'+winterNavIcon(item[2])+'</span><span>'+item[1]+'</span>'+arrow+'</button>';
    }).join('')+'</nav>';
  }
  function renderWinterBack(showInSubview){
    if(winterSubview&&!showInSubview)return '';
    return '<button type="button" class="mt-winter-back" data-winter-jump="winter-top"><span aria-hidden="true">↑</span> К началу ивента</button>';
  }
  var WINTER_ICON_PATHS={
    "calendar": "M4 5h16v16H4zm0 5h16M8 3v4m8-4v4M8 14h2m4 0h2m-8 3h2",
    "snow": "M12 2v20M3.3 7l17.4 10M3.3 17 20.7 7M9 4l3 3 3-3M9 20l3-3 3 3M4 10l4-.7L7 5m10 14-1-4.3 4-.7M4 14l4 .7L7 19M17 5l-1 4.3 4 .7",
    "gift": "M5 10h14v11H5zM3 6h18v4H3zm9 0v15m0-15H8a2 2 0 1 1 2-2l2 2h4a2 2 0 1 0-2-2l-2 2",
    "coins": "M15 8a5 5 0 1 1-10 0 5 5 0 0 1 10 0zm1 4a5 5 0 1 1-5 5m-1-11v4m6 5-2 3",
    "flame": "M12 2c1 5 5 6 6 10a6 6 0 1 1-12 0c0-2 1-4 3-6 0 3 2 3 2 3s2-2 1-7z",
    "trophy": "M8 3h8v6a4 4 0 0 1-8 0V3Zm0 2H4v3a4 4 0 0 0 4 4m8-7h4v3a4 4 0 0 1-4 4M12 13v6m-4 0h8",
    "target": "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0zm-4 0a6 6 0 1 1-12 0 6 6 0 0 1 12 0zm-4 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0z",
    "settings": "M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM10 3h4l.7 2.4 2 .9 2.4-.7 2 3.5-1.6 1.8v2.2l1.6 1.8-2 3.5-2.4-.7-2 .9L14 21h-4l-.7-2.4-2-.9-2.4.7-2-3.5 1.6-1.8v-2.2L2.9 9.1l2-3.5 2.4.7 2-.9z",
    "progress": "M4 4v16h16M8 16v-4m4 4V7m4 9v-6",
    "lock": "M6 10h12v10H6zm2 0V7a4 4 0 0 1 8 0v3",
    "check": "m5 12 4 4L19 6",
    "missed": "m7 7 10 10M17 7 7 17",
    "book": "M3 5h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5v14h-5a4 4 0 0 0-4 2 4 4 0 0 0-4-2H3zm9 4v12",
    "star": "m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z",
    "swap": "M4 8h16l-4-4m4 12H4l4 4",
    "bag": "M5 8h14l1 13H4L5 8Zm4 2V6a3 3 0 1 1 6 0v4",
    "theme": "M12 3a9 9 0 1 0 0 18h1.5a1.5 1.5 0 0 0 0-3 1.5 1.5 0 0 1 0-3H17a4 4 0 0 0 4-4c0-4.4-4-8-9-8zM7 11h.01M10 7h.01M15 7h.01M18 10h.01",
    "frame": "M4 4h16v16H4zm4 4h8v8H8z"
  };
  function winterIcon(name){return winterNavIcon(WINTER_ICON_PATHS[name]);}
  function winterFlakes(amount){return '<span class="mt-winter-flakes">'+amount+winterIcon('snow')+'<span class="mt-sr-only"> снежинок</span></span>';}
  function renderWinterActions(day,progress){
    if(!day)return '';
    var options=Features.winterQuests.slice(0,6).filter(function(q){return !state.unlockedAchievements[q.id];});
    options.sort(function(a,b){return (progress[b.metric]||0)/b.target-(progress[a.metric]||0)/a.target;});
    var next=options[0]||Features.winterQuests.slice(6).find(function(q){return !state.unlockedAchievements[q.id];});
    var n=next?Math.min(progress[next.metric]||0,next.target):0;
    var index=next?Features.winterQuests.indexOf(next):0;
    return '<section class="mt-winter-actions" aria-label="Что сделать сегодня">'+
      (next?'<article class="mt-winter-next-card"><div class="mt-winter-card-title"><span class="mt-section-eyebrow">БЛИЖАЙШЕЕ ЗАДАНИЕ</span><span class="mt-winter-chip">'+(index===6?'Финал':'Задание '+(index+1)+' из 6')+'</span></div><h3><button type="button" class="mt-winter-text-link mt-winter-next-quest" data-winter-jump="winter-quest-'+next.id+'">'+escapeHtml(next.name)+'</button></h3><div class="mt-winter-next-progress"><progress value="'+n+'" max="'+next.target+'" aria-label="Прогресс ближайшего задания"></progress><small>'+n+' / '+next.target+'</small></div><div class="mt-winter-card-title"><strong>+'+next.xp+' XP · +'+next.xp+' ◈</strong><button type="button" class="mt-winter-text-link" data-winter-jump="winter-quests">Все задания <span aria-hidden="true">→</span></button></div></article>':'<div class="mt-winter-next-card mt-winter-finished">'+winterIcon('trophy')+'<strong>Все зимние задания выполнены</strong><button type="button" class="mt-winter-text-link" data-winter-jump="winter-quests">Мои задания →</button></div>')+'</section>';
  }
  function renderWinterHero(date,day,opened){
    var claimed=opened.includes(day);
    return '<header'+(state.journeyUI.section==='archive'?' id="winter-top" tabindex="-1"':'')+' class="mt-winter-hero mt-winter-hero-compact">'+
      '<div class="mt-winter-hero-copy"><span class="mt-section-eyebrow">'+date+'</span><h2>Зимняя <em>сказка</em></h2>'+
      '<p>31 подарок и 6 зимних заданий.</p>'+
      (day?'<button type="button" class="'+(claimed?'mt-ghost-btn':'mt-primary-btn')+' mt-winter-hero-gift" data-winter-open-today'+
        (claimed?'':' aria-label="Открыть подарок за сегодня"')+'>'+winterIcon('gift')+(claimed?'Моя награда':'Открыть подарок')+'</button>':'')+
      '</div><span class="mt-winter-snowglobe" aria-hidden="true"><img src="assets/winter-globe.svg" alt=""></span>'+
      renderWinterWallet()+'</header>';
  }
  function renderWinterSeason(now,overall,compact){
    var finalWindow=Features.winterFinalWindow(now);
    var link='';
    if(!compact&&finalWindow.active)link='<button class="mt-primary-btn" type="button" data-winter-jump="winter-final-shop">Открыть новогоднюю витрину</button>';
    if(compact)link='<button class="mt-primary-btn" type="button" data-winter-finale>'+(finalWindow.active?'К новогодней витрине':state.winter.converted?'Посмотреть итоги':'К обмену снежинок')+'</button>';
    var title=state.winter.converted?'Итоги зимы':finalWindow.ended?'Финал зимнего события':finalWindow.active?'Новогодняя витрина открыта':'Сроки зимнего события';
    var result=!compact&&state.winter.converted?'<p>Открыто подарков: '+overall.opened+'/31 · Выполнено заданий: '+overall.quests+'/6</p>'+
      '<p>Обменено '+winterFlakes(state.winter.convertedAmount||0)+(state.winter.bank?' · В зимнем банке '+winterFlakes(state.winter.bank):'')+'</p>'+
      '<button class="mt-ghost-btn" type="button" data-winter-wardrobe>Мои зимние украшения</button>':'';
    return '<section class="mt-winter-season-summary'+(compact?' mt-winter-season-compact':'')+'" id="winter-season-summary" tabindex="-1"><h3>'+title+'</h3>'+
      (compact?'':'<dl><div><dt>31 декабря</dt><dd>Последний день адвента и заданий</dd></div>'+
        '<div><dt>29 декабря — 3 января</dt><dd>Новогодняя витрина</dd></div>'+
        '<div><dt>С 4 января</dt><dd>Обмен остатка снежинок</dd></div></dl>')+link+result+'</section>';
  }
  function renderWinterWallet(){
    return '<div class="mt-winter-event-wallet" aria-label="Баланс события"><div><span class="mt-winter-icon-box">'+winterIcon('snow')+'</span><strong>Снежинки <b>'+state.winter.flakes.toLocaleString('ru-RU')+'</b></strong></div><div><span class="mt-winter-icon-box">'+winterIcon('coins')+'</span><strong>Монеты <b>'+Features.coinBalance(state.totalXp,state.shop,state.winter.coins).toLocaleString('ru-RU')+'</b></strong></div></div>';
  }
  var winterSubview='',winterSubviewOrigin='',winterOverviewScroll=0,winterDay=0;
  var WINTER_SUBVIEWS={
    'winter-shop':'Магазин зимы','winter-final-shop':'Новогодняя витрина',
    'winter-quests':'Задания зимы','winter-history':'История наград','winter-calendar':'Адвент-календарь'
  };
  function restoreWinterOverview(fromSubview){
    window.scrollTo(0,fromSubview?winterOverviewScroll:0);
    var origin=fromSubview&&Array.from(document.querySelectorAll('[data-winter-jump]')).find(function(button){return button.dataset.winterJump===winterSubviewOrigin;});
    var top=document.getElementById('winter-top');
    if(origin||top)(origin||top).focus({preventScroll:true});
  }
  function navigateWinter(target){
    if(target==='winter-top'){
      var fromSubview=!!winterSubview;
      if(fromSubview&&backToRoute(function(route){
        return route.tab==='journey'&&!route.winter&&route.section===state.journeyUI.section&&route.archive===state.journeyUI.archiveEvent;
      }))return;
      winterSubview='';
      winterDay=0;
      render();
      restoreWinterOverview(fromSubview);
      return;
    }
    var page=target.startsWith('winter-quest-')?'winter-quests':target;
    if(!WINTER_SUBVIEWS[page])return;
    if(!winterSubview){winterOverviewScroll=window.scrollY;winterSubviewOrigin=target;}
    winterSubview=page;
    render();
    var destination=document.getElementById(target)||document.getElementById(page);
    if(!destination)return;
    destination.focus({preventScroll:true});
    if(target===page)window.scrollTo(0,0);
    else {
      if(destination instanceof HTMLDetailsElement)destination.open=true;
      destination.scrollIntoView({block:'start'});
    }
  }
  function renderWinterDay(){
    var reward=Features.adventRewards.find(function(item){return item.day===winterDay;});
    if(!reward)return '';
    var now=Date.now(),today=new Date(now).getDate(),active=Features.winterWindow(now).active;
    var opened=state.winter.opened.includes(winterDay),missed=active&&winterDay<today;
    var canClaim=active&&!opened&&(winterDay===today||(missed&&state.winter.freezes>0&&state.winter.flakes>=2));
    var item=reward.reward&&Features.shopItem(reward.reward);
    var date=winterDay+' декабря';
    var header=renderWinterRewardHeader('winter-day-title',opened?'Подарок получен':date,opened?date:'',
      opened||canClaim?'gift':'lock','id="winter-day-close"'+(canClaim?'':' autofocus'));
    var content=opened?renderWinterRewardDetails(winterAdventEntry(winterDay)):
      '<p class="mt-winter-reveal-status">'+escapeHtml(winterAdventStatus(winterDay,today,active,false))+'</p>'+
      (item&&active&&winterDay<=today?'<p class="mt-winter-reveal-note">Особая награда: '+escapeHtml(item.name)+'</p>':'')+
      (missed?'<p class="mt-winter-reveal-note">В запасе: '+state.winter.freezes+' заморозок · '+winterFlakes(state.winter.flakes)+'.</p>':'');
    var action=canClaim?'<button type="button" class="mt-primary-btn mt-winter-reveal-action" id="winter-day-claim" autofocus>'+
      (missed?'Восстановить за 1 заморозку и 2 ❄':'Открыть подарок')+'</button>':
      '<button type="button" class="mt-ghost-btn mt-winter-reveal-action" data-winter-day-done>Закрыть</button>';
    return '<dialog id="winter-day-sheet" class="mt-winter-reward-dialog" aria-labelledby="winter-day-title">'+header+
      '<div class="mt-winter-reveal-body">'+content+action+'</div></dialog>';
  }
  function renderWinterCalendar(today,opened,full){
    var start=Math.max(1,Math.min(27,today-2));
    var rewards=full?Features.adventRewards:Features.adventRewards.slice(start-1,start+4);
    var cells=rewards.map(function(reward){
      var day=reward.day,done=opened.includes(day),current=day===today,missed=today>day&&!done;
      var available=!done&&(current||(missed&&state.winter.freezes>0&&state.winter.flakes>=2));
      var special=!!(reward.reward||['boost','surprise','double'].includes(reward.type));
      var stateIcon=done?'check':missed?'missed':current?'gift':special?'trophy':'gift';
      var status=winterAdventStatus(day,today,today>0,done)+(special&&!current&&!missed&&!done?' · Бонусный день':'');
      var classes=['mt-winter-cell',done?'opened':'',current?'current':'',missed?'missed':'',available?'available':'',special?'special':''].filter(Boolean).join(' ');
      return '<button type="button" class="'+classes+'" data-advent-day="'+day+'"'+(available?' data-can-claim="true"':'')+
        (current?' aria-current="date"':'')+' title="'+status+'" aria-label="День '+day+' · '+status+'"><span>'+day+'</span>'+winterIcon(stateIcon)+'</button>';
    }).join('');
    return '<section class="mt-winter-advent'+(full?' mt-winter-calendar-full':' mt-winter-calendar-preview')+'" id="winter-calendar" tabindex="-1">'+
      '<div class="mt-winter-section-head"><div><span class="mt-section-eyebrow">'+(full?'1–31 ДЕКАБРЯ':'АДВЕНТ-КАЛЕНДАРЬ')+'</span><h3>'+(full?'Адвент-календарь':'31 окно зимы')+'</h3></div><b class="mt-winter-chip" aria-label="Открыто '+opened.length+' из 31">'+opened.length+' / 31</b></div>'+
      '<div class="mt-winter-grid">'+cells+'</div>'+
      (full?'<ul class="mt-winter-legend">'+[['opened','check','Открыт'],['current','gift','Подарок сегодня'],['missed','missed','Пропущен'],['future','gift','Будущий'],['special','trophy','Бонусный день']].map(function(x){return '<li class="'+x[0]+'">'+winterIcon(x[1])+x[2]+'</li>';}).join('')+'</ul><details class="mt-winter-calendar-help"><summary>Как открыть пропущенный день</summary><p>Нужна 1 заморозка и 2 снежинки. Одна заморозка выдаётся в начале, в запасе можно держать до трёх.</p></details>':'')+
      '<footer class="mt-winter-calendar-foot"><span>'+winterIcon('snow')+' Заморозок: '+(state.winter.freezes||0)+' из 3</span>'+
      (!full?'<button type="button" class="mt-winter-text-link mt-winter-open-calendar" data-winter-jump="winter-calendar">Весь календарь →</button>':'')+'</footer></section>';
  }
  function renderWinterTaskList(quests,progress,active,earnedCount){
    var cards=quests.map(function(quest,index){
      var earned=!!state.unlockedAchievements[quest.id],value=earned?quest.target:Math.min(progress[quest.metric]||0,quest.target);
      var item=Features.shopItem(quest.reward);
      return '<details id="winter-quest-'+quest.id+'" tabindex="-1" class="mt-winter-quest'+(earned?' earned':'')+(index===6?' finale':'')+'">'+
        '<summary><span aria-hidden="true">'+winterIcon(['snow','book','star','gift','target','check','trophy'][index])+'</span><strong>'+quest.name+'</strong><b>'+(earned?'✓':!active?'Закрыто':value+' / '+quest.target)+'</b></summary>'+
        '<progress max="'+quest.target+'" value="'+value+'" aria-label="'+quest.name+'"></progress><p>'+quest.text+'</p>'+
        '<div class="mt-winter-reward"><span>'+item.name+'</span><strong>+'+quest.xp+' XP · +'+quest.xp+' ◈</strong></div></details>';
    }).join('');
    return '<div class="mt-winter-section-head" id="winter-quests" tabindex="-1"><div><span class="mt-section-eyebrow">'+earnedCount+' ИЗ 7 НАГРАД ПОЛУЧЕНО</span><h3>Задания зимы</h3></div></div><div class="mt-winter-quests">'+cards+'</div>';
  }
  function renderWinter(){
    var now=Date.now(),w=Features.winterWindow(now),day=w.active?new Date(now).getDate():0;
    if(w.upcoming)return renderWinterUpcoming(now,w);
    var finalWindow=Features.winterFinalWindow(now),showShop=w.active||finalWindow.ended;
    if(w.active)updateWinterStreak();
    var p=Features.winterProgress(state.manhwas,state.activityLog,state.unlockedAchievements,now),quests=Features.winterQuests;
    var got=quests.filter(function(q){return !!state.unlockedAchievements[q.id];}).length,opened=state.winter.opened||[];
    var overall=winterEventProgressData();updateWinterMilestones(overall);
    var preview=winterPreview==='valley'?{name:'Снежная долина',theme:'theme-w26-winter',frame:'frame-w26-frost',badge:'badge-w26-snowflake'}:{name:'Новогодняя ночь',theme:'theme-w26-newyear',frame:'frame-w26-garland',badge:'badge-w26-keeper'};
    var calendar=renderWinterCalendar(day,opened,winterSubview==='winter-calendar');
    var taskList=renderWinterTaskList(quests,p,w.active,got);
    var date=w.active?'1–31 ДЕКАБРЯ':finalWindow.active?'НОВОГОДНЯЯ ВИТРИНА ДО 3 ЯНВАРЯ':'СОБЫТИЕ ЗАВЕРШЕНО';
    var wardrobe='<div class="mt-winter-intro"><h3>Собери свою зиму</h3><p>Задания выполняются автоматически по твоим действиям с 1 декабря. Награды выдаются один раз и остаются навсегда. Применить их можно в редакторе профиля.</p><div class="mt-winter-preview-tabs"><button class="mt-ghost-btn" data-winter-preview="valley" aria-pressed="'+(winterPreview==='valley')+'">Снежная долина</button><button class="mt-ghost-btn" data-winter-preview="night" aria-pressed="'+(winterPreview==='night')+'">Новогодняя ночь</button></div><div class="mt-winter-preview"><strong>'+preview.name+'</strong><span>Тема · '+Features.shopItem(preview.theme).name+' / '+Features.shopItem(preview.frame).name+' / '+Features.shopItem(preview.badge).name+'</span></div><button class="mt-ghost-btn" id="winter-wardrobe">Мои украшения →</button></div>';
    var rules='<details class="mt-winter-rules"><summary>Правила события</summary><p>Событие проходит с 1 по 31 декабря 2026 года по местному времени. Прогресс рассчитывается по записям дневника, оценкам и завершениям. Каждую ячейку можно открыть один раз; пропущенные дни доступны позже.</p><p>Собранные украшения остаются в коллекции после события. Обычный зимний магазин закрывается в конце декабря. Новогодняя витрина работает с 29 декабря до конца 3 января. Обмен остатка откроется 4 января.</p></details>';
    var shell='<section class="mt-winter mt-winter-event'+(w.active&&day===31?' finale':'')+'">';
    if(winterSubview){
      var doneCount=quests.slice(0,6).filter(function(q){return !!state.unlockedAchievements[q.id];}).length;
      var taskSummary='<div class="mt-winter-task-summary"><span class="mt-section-eyebrow">ВЫПОЛНЕНО</span><strong>'+doneCount+' / 6</strong><progress value="'+doneCount+'" max="6" aria-label="Основные задания"></progress><p>'+(doneCount===6?'«Хранитель Зимы» получен · 6 заданий и бонус':('До «Хранителя Зимы» осталось '+(6-doneCount)))+'</p></div>';
      var pages={
        'winter-shop':function(){return renderWinterShopGoal()+renderWinterShop()+(!finalWindow.active?'<p class="mt-winter-hint">Новогодняя витрина открывается 29 декабря.</p>':'');},
        'winter-final-shop':function(){return renderWinterShopGoal()+renderWinterFinalShop();},
        'winter-quests':function(){return taskSummary+taskList+wardrobe;},
        'winter-history':function(){return renderWinterHistory()+rules;},
        'winter-calendar':function(){return calendar+rules;}
      };
      return shell+'<header class="mt-winter-subhead">'+renderWinterBack(true)+'</header>'+pages[winterSubview]()+renderWinterDay()+'</section>';
    }
    var actions=renderWinterActions(day,p),season=renderWinterSeason(now,overall,false);
    return shell+renderWinterHero(date,day,opened)+(day?renderWinterShopGoal():'')+
      (!day?season+renderWinterConversion():'')+
      renderWinterShortcuts(showShop?'winter-shop':'winter-final-shop',day&&!opened.includes(day))+calendar+
      (actions?'<div class="mt-winter-daily">'+actions+'</div>':'')+
      renderWinterOverallProgress(overall)+(day?season:'')+rules+renderWinterDay()+'</section>';
  }

  function renderWinterMasthead(home,library){
    return '<aside class="mt-winter-masthead'+(library?' mt-library-masthead':'')+'"'+(home?' id="winter-top" tabindex="-1"':'')+'><button type="button" data-winter-tab="library" class="mt-winter-wordmark" aria-label="AM Tracker · Библиотека"><span>'+winterIcon('snow')+'</span><strong>AM <small>TRACKER</small></strong></button><div>'+(library?'':'<button type="button" data-winter-tab="catalog" class="mt-winter-search" aria-label="Поиск в каталоге">'+winterNavIcon('M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0zm-2 5 5 5')+'</button>')+'<button type="button" id="open-changelog" aria-label="Уведомления и журнал обновлений">'+ICON_BELL+(bellHasBadge()?'<span class="mt-notify-dot"></span>':'')+'</button>'+(library?'<button type="button" class="mt-library-settings" id="season-settings-open" aria-label="Настройки">'+winterIcon('settings')+'</button>':'')+'<button type="button" data-winter-tab="profile" class="mt-winter-avatar" aria-label="Профиль">'+avatarHtml(state.profile)+'</button></div></aside>';
  }

  function renderJourney() {
    var ui=state.journeyUI;
    var live=liveEvent();
    if((ui.section==='halloween'||ui.section==='winter')&&!live)ui.section='archive';
    if(!['achievements','goals','halloween','winter','archive'].includes(ui.section))ui.section='achievements';
    var winterTab=ui.section==='winter',winterView=winterAppearance();
    var heading=winterView
      ? '<header class="mt-journey-heading"><h1>Прогресс</h1><span class="mt-winter-chip gold">'+winterIcon('flame')+' '+(state.winter.streak||0)+' дн.</span></header>'
      : '<header'+(winterTab?' id="winter-top" tabindex="-1"':'')+' class="mt-journey-heading"><div class="mt-journey-orbit" aria-hidden="true">✦</div><span class="mt-section-eyebrow">ТВОЁ ПРОСТРАНСТВО ЧТЕНИЯ</span><h1>Прогресс<span aria-hidden="true"> ✦</span></h1><p>Твои достижения, цели и события.</p></header>';
    var eventSymbol=live&&live.id==='winter'?'❄':live?'☾':'◇';
    var sections=[['achievements','01','Достижения','trophy'],['goals','02','Цели','target'],
      [live?live.id:'archive',live?eventSymbol:'03',live?'Ивент':'Архив',live&&live.id==='winter'?'snow':'']];
    var tabs=sections.map(function(item,index){
      var on=ui.section===item[0]||(index===2&&['halloween','winter','archive'].includes(ui.section));
      var icon=winterView?(item[3]?winterIcon(item[3]):'<span aria-hidden="true">'+eventSymbol+'</span>'):'<small>'+item[1]+'</small>';
      return '<button data-journey-section="'+item[0]+'" aria-pressed="'+on+'">'+icon+item[2]+'</button>';
    }).join('');
    var html='<div class="mt-journey-page'+(winterView?' mt-journey-winter':'')+(winterSubview&&(winterTab||ui.archiveEvent==='winter')?' mt-journey-winter-subview':'')+'">'+heading+
      '<nav class="mt-journey-nav" aria-label="Разделы прогресса">'+tabs+'</nav><div class="mt-journey-stage">';
    if(ui.section==='achievements')html+=renderMonthlyRatings();
    if(ui.section==='achievements'||ui.section==='goals'){
      if(live&&live.id==='winter')html+='<button type="button" class="mt-winter-library-event" data-winter-go><span>'+winterIcon('snow')+'</span><span><strong>Зимняя сказка</strong><small>Подарки, задания и награды</small></span><span aria-hidden="true">→</span></button>';
    }
    var now=Date.now(),finalWindow=Features.winterFinalWindow(now);
    if((ui.section==='achievements'||ui.section==='goals'||(ui.section==='archive'&&!ui.archiveEvent))&&
      (finalWindow.active&&!Features.winterWindow(now).active||finalWindow.ended&&(state.winter.flakes>0||state.winter.converted))){
      html+=renderWinterSeason(now,null,true);
    }
    if(ui.section==='achievements')html+=renderAchievementsTab();
    if(ui.section==='halloween')html+=renderHalloween()+(endedEvents().length?'<button class="mt-ghost-btn mt-archive-link" data-journey-section="archive">Архив событий →</button>':'');
    if(ui.section==='winter')html+=renderWinter()+(endedEvents().length?'<button class="mt-ghost-btn mt-archive-link" data-journey-section="archive">Архив событий →</button>':'');
    if(ui.section==='archive')html+=renderEventArchive();
    if(ui.section==='goals')html+=renderGoals();
    return html+'</div></div>';
  }
  var CHAPTER_QUICK_NOTES=['Раскрытие прошлого ГГ','Ничего не произошло','Неожиданный поворот','Развитие отношений','Сильная сцена боя','Новый персонаж','Важная подсказка','Красивые кадры','Смешной момент','Трогательная сцена','Много объяснений','Интригующий финал'];
  function composerRatingText(value){return Features.formatChapterRating(value).replace(".",",");}
  function chapterRatingSlider(value){
    var n=value||0,txt=composerRatingText(n);
    return '<fieldset class="mt-score-picker mt-chapter-slider"><legend>Как тебе глава?</legend><div class="mt-score-picker-heading"><output>'+(n?txt+' / 10':'Без оценки')+'</output><p class="mt-chapter-mood">'+chapterRatingMood(n)+'</p></div><input type="range" id="chapter-rating" min="0" max="10" step="0.1" value="'+n+'" aria-label="Оценка главы" aria-valuetext="'+(n?txt+' из 10. '+chapterRatingMood(n):'Без оценки')+'" /><div class="mt-score-ruler" aria-hidden="true"><span>0</span><span>2</span><span>4</span><span>6</span><span>8</span><span>10</span></div>'+
      '<div class="mt-chapter-fine" role="group" aria-label="Точная оценка"><button type="button" class="mt-ghost-btn" data-chapter-fine="-0.1" aria-label="Уменьшить оценку на 0,1">−0,1</button><input type="text" class="mt-input" id="chapter-rating-exact" inputmode="decimal" autocomplete="off" maxlength="4" placeholder="—" value="'+(n?txt:'')+'" aria-label="Точная оценка от 1 до 10, например 8,7" /><button type="button" class="mt-ghost-btn" data-chapter-fine="0.1" aria-label="Увеличить оценку на 0,1">+0,1</button></div>'+
      '<button type="button" class="mt-note-only" data-chapter-score="0" aria-pressed="'+(!n)+'">Без оценки · только заметка</button><p id="chapter-existing" role="status"></p></fieldset>';
  }
  function chapterRatingMood(value){
    return ['Выбери балл на шкале','Совсем не понравилась','Слабая глава','Не зацепила','Ниже ожиданий','Смешанные чувства','Неплохая глава','Хорошая глава','Очень понравилась','Потрясающая глава','Незабываемая глава'][Math.max(0,Math.min(10,Math.round(Number(value))||0))]||'';
  }
  function savedChapterRating(value){
    var n=value||0;
    return '<div class="mt-entry-score"><strong>'+(n?Features.formatChapterRating(n)+'<small> / 10</small>':'Заметка')+'</strong><span>'+(n?chapterRatingMood(n):'Без оценки')+'</span></div>';
  }
  var journalView={};
  var chapterSaveNotice='';

  var chapterSubmitting=false;
  var chapterDrafts=Object.create(null);
  var chapterDraftSaveFailed=false;
  var CHAPTER_DRAFTS_KEY='mt-chapter-drafts-v1';
  function persistChapterDrafts(){
    try{appLocalStorage().setItem(CHAPTER_DRAFTS_KEY,JSON.stringify(chapterDrafts));chapterDraftSaveFailed=false;var el=document.getElementById('chapter-draft-status');if(el)el.textContent='Черновик сохранён на этом устройстве';return true;}
    catch(e){chapterDraftSaveFailed=true;var el=document.getElementById('chapter-draft-status');if(el)el.textContent='Не удалось сохранить черновик. Не закрывай страницу до сохранения записи.';return false;}
  }
  function loadChapterDrafts(){
    chapterDrafts=Object.create(null);
    try{var data=JSON.parse(appLocalStorage().getItem(CHAPTER_DRAFTS_KEY)||'{}');if(!data||typeof data!=='object')return;
      Object.keys(data).slice(0,500).forEach(function(id){var m=findManhwa(id),d=data[id];if(!m||!d||typeof d!=='object'||(d.run||1)!==currentRun(m))return;
        var rating=Features.chapterRating(Number(d['chapter-rating']));
        chapterDrafts[id]={run:currentRun(m),'chapter-number':typeof d['chapter-number']==='string'?d['chapter-number'].slice(0,12):'','chapter-text':typeof d['chapter-text']==='string'?d['chapter-text'].slice(0,2000):'','chapter-rating':String(rating===null?0:rating),'chapter-spoiler':!!d['chapter-spoiler']};
      });
    }catch(e){}
  }

  function renderChapterDraftNotice(m){
    var draft=chapterDrafts[m.id];
    return '<div class="mt-draft-notice"'+(!draft&&!chapterDraftSaveFailed?' hidden':'')+'><div><strong>Незаконченная запись</strong><p id="chapter-draft-status" role="status">'+(chapterDraftSaveFailed?'Не удалось сохранить черновик':draft?'Глава '+escapeHtml(draft['chapter-number']||'без номера')+' · прочтение №'+currentRun(m):'Черновик на этом устройстве')+'</p></div><div class="mt-tools-row"><button type="button" class="mt-ghost-btn" id="chapter-draft-continue">Продолжить</button><button type="button" class="mt-ghost-btn" id="chapter-draft-discard">Удалить</button></div></div>';
  }
  function renderRunSelector(m,onlyMultiple){
    var current=currentRun(m),view=viewedRun(m),passes=Array.from(new Set([current].concat((m.readingRuns||[]).map(function(r){return r.run;}),Features.journal(m.journal).map(function(e){return e.run||1;})))).sort(function(a,b){return a-b;});
    if(onlyMultiple&&passes.length<2)return '';
    var snapshot=(m.readingRuns||[]).find(function(r){return r.run===view;}),chapter=view===current?Features.readingProgress(m).chapter:snapshot?snapshot.chapter:Math.max(0,...runJournal(m,view).map(function(e){return e.chapter;}));
    return '<div class="mt-run-selector"><label>Прочтение<select id="journal-run" class="mt-input">'+passes.map(function(n){return '<option value="'+n+'"'+(n===view?' selected':'')+'>'+(n===1?'Первое прочтение':n===2?'Второе прочтение':'Прочтение №'+n)+(n===current?' · текущее':'')+'</option>';}).join('')+'</select></label><p>Прочитано до главы <b>'+chapter+'</b>'+(view!==current?' · Архив: новые записи добавляются в текущее прочтение.':'')+'</p></div>';
  }
  function suggestChapterNumber(m){
    var next=runJournal(m).reduce(function(max,entry){return Math.max(max,entry.chapter);},0)+1;
    return Math.min(1000000,Math.round(next*10)/10);
  }
  function openChapterSheet(id){
    var m=findManhwa(id);if(!m)return;
    if(viewedRun(m)!==currentRun(m)){journalSettings(m).run=currentRun(m);render();}
    var dialog=document.getElementById('chapter-quick-dialog'),form=document.getElementById('chapter-form'),input=document.getElementById('chapter-number');if(!dialog||!form)return;
    if(!input.value)input.value=String(suggestChapterNumber(m));
    var home=document.getElementById('chapter-form-home');document.getElementById('chapter-sheet-body').appendChild(form);
    refreshChapterComposer(m);
    if(!dialog.open)dialog.showModal();
    document.getElementById('chapter-rating').focus({preventScroll:true});
    dialog.onclose=function(){
      if(!dialog.isConnected)return;
      if(home&&form.isConnected)home.appendChild(form);

      var trigger=document.getElementById('journal-quick');if(trigger)trigger.focus({preventScroll:true});
    };
  }
  function attachPolishHandlers(selected,root){
    var app=root||document.getElementById('app');
    function bind(id,event,fn){var el=app.querySelector('#'+id);if(el)el.addEventListener(event,fn);}
    [['.mt-library-menu','menuOpen'],['.mt-collection-tools','collectionsOpen'],['.mt-trash','trashOpen'],['.mt-bulk-dock>details','bulkOpen']].forEach(function(pair){var el=app.querySelector(pair[0]);if(el)el.addEventListener('toggle',function(){if(el.isConnected)libraryUI[pair[1]]=el.open;});});
    app.querySelectorAll('[data-shelf]').forEach(function(el){el.addEventListener('click',function(){libraryUI.collection=libraryUI.collection===el.dataset.shelf?'':el.dataset.shelf;if(!refreshLibraryResults())render();});});
    bind('library-menu-close','click',function(){
      var menu=this.closest('details');
      menu.open=false;
      menu.querySelector('summary').focus();
    });
    bind('bulk-done','click',function(){libraryUI.bulk=false;libraryUI.bulkOpen=false;libraryUI.selected=[];render();});
    bind('chapter-sheet-close','click',function(){document.getElementById('chapter-quick-dialog').close();});
    bind('chapter-draft-continue','click',function(){if(selected)openChapterSheet(selected.id);});
    bind('chapter-draft-discard','click',function(){if(!selected||!window.confirm('Удалить несохранённый черновик этой главы?'))return;delete chapterDrafts[selected.id];persistChapterDrafts();render();});
    bind('journal-run','change',function(e){if(!selected)return;var view=journalSettings(selected);view.run=Number(e.target.value);view.query='';view.tag='';render();document.getElementById('chapter-journal').scrollIntoView({block:'start'});});
  }
  function journalSettings(m){return journalView[m.id]||(journalView[m.id]={query:'',sort:'recent',tag:''});}
  function viewedRun(m){return journalSettings(m).run||currentRun(m);}
  function journalEntriesHtml(m){
    var v=journalSettings(m),all=runJournal(m,viewedRun(m)),tag=(v.tag||'').toLocaleLowerCase('ru'),list=all.filter(function(e){
      return (v.query===''||e.chapter===Number(v.query))&&(!v.quickOnly||e.text.split(/\r?\n/).some(function(line){return CHAPTER_QUICK_NOTES.includes(line.trim());}))&&(!tag||e.text.split(/\r?\n/).some(function(line){return line.trim().toLocaleLowerCase('ru')===tag;}));
    });
    list.sort(function(a,b){return v.sort==='chapter'?a.chapter-b.chapter||b.ts-a.ts:v.sort==='rating'?(b.rating||0)-(a.rating||0)||b.ts-a.ts:b.ts-a.ts;});
    return list.length?list.map(function(e){var duplicates=e.rating&&all.filter(function(x){return x.chapter===e.chapter&&x.rating;}).length>1;
      var previous=Features.chapterScores(runJournal(m,Math.max(1,viewedRun(m)-1))).find(function(p){return p.chapter===e.chapter;});
      return '<article id="journal-entry-'+escapeHtml(e.id)+'" tabindex="-1"><header><b>Глава '+e.chapter+'</b><time>'+escapeHtml(new Date(e.ts).toLocaleDateString('ru-RU'))+'</time></header>'+(e.rating&&previous&&viewedRun(m)>1?'<p class="mt-score-change">Прошлое прочтение → это: <b>'+previous.rating+' → '+e.rating+'</b> / 10</p>':'')+savedChapterRating(e.rating)+(duplicates?'<p class="mt-feature-hint">В старых записях есть несколько оценок этой главы. На графике показана самая ранняя; лишние записи можно удалить.</p>':'')+(e.text?(e.spoiler&&uiSettings.hideSpoilers?'<details><summary>Показать спойлер</summary><p>'+escapeHtml(e.text)+'</p></details>':'<p>'+escapeHtml(e.text)+'</p>'):'')+'<button class="mt-ghost-btn" data-journal-delete="'+escapeHtml(e.id)+'">Удалить запись</button></article>';
    }).join(''):'<p class="mt-journal-empty">'+(tag?'Нет записей с этой быстрой заметкой'+(v.query!==''?' для выбранной главы':''):'Пока нет записей'+(v.query!==''?' для этой главы':''))+'.</p>';
  }
  function chapterChart(m){
    var entries=Features.chapterScores(runJournal(m,viewedRun(m))),limit=journalSettings(m).chartLimit||'all';if(limit!=='all')entries=entries.slice(-Number(limit));if(!entries.length)return '<section class="mt-chapter-chart"><h3>Динамика оценок</h3><p>Поставь первую оценку — здесь появится график впечатлений по главам.</p></section>';
    var min=entries[0].chapter,max=entries[entries.length-1].chapter;
    var best=entries.reduce(function(a,b){return b.rating>a.rating?b:a;});
    var mean=entries.reduce(function(total,entry){return total+entry.rating;},0)/entries.length;
    function x(e){return entries.length===1?170:30+(e.chapter-min)/(max-min)*280;}
    function y(e){return 120-(e.rating-1)*10;}
    var winter=winterAppearance();
    var chartControls='<p class="mt-chart-summary">Средняя: '+mean.toFixed(1)+' · Лучшая: '+best.rating.toFixed(1)+' (гл. '+best.chapter+')</p><label class="mt-chart-range">Показать<select class="mt-input" id="chart-range">'+[['all','Всё прочтение'],['20','Последние 20 оценённых глав'],['50','Последние 50 оценённых глав']].map(function(o){return '<option value="'+o[0]+'"'+(limit===o[0]?' selected':'')+'>'+o[1]+'</option>';}).join('')+'</select></label>';
    return '<section class="mt-chapter-chart">'+(winter?'<span class="mt-section-eyebrow">Главы '+min+'–'+max+'</span><h3>Оценки по главам</h3>':'<h3>Динамика оценок</h3>')+(winter?'':chartControls+'<p>Нажми на точку, чтобы увидеть оценку.</p>')+
      '<p id="chart-selection" class="mt-chart-selection" role="status">'+(winter?'':'Выбери главу на графике')+'</p><div class="mt-chart-scroll"><svg viewBox="0 0 340 154" role="group" aria-label="График оценок глав">'+[1,5,10].map(function(n){var yy=120-(n-1)*10;return '<line x1="30" x2="310" y1="'+yy+'" y2="'+yy+'" class="mt-chart-grid"/><text x="7" y="'+(yy+4)+'">'+n+'</text>';}).join('')+'<polygon points="'+x(entries[0])+',130 '+entries.map(function(e){return x(e)+','+y(e);}).join(' ')+' '+x(entries[entries.length-1])+',130" class="mt-chart-area"/><polyline points="'+entries.map(function(e){return x(e)+','+y(e);}).join(' ')+'" class="mt-chart-line"/>'+entries.map(function(e){return '<a href="#journal-entry-'+escapeHtml(e.id)+'" data-chart-entry="'+escapeHtml(e.id)+'" data-chart-caption="Глава '+e.chapter+' · '+e.rating+' / 10" aria-label="Глава '+e.chapter+': '+e.rating+' из 10"><circle cx="'+x(e)+'" cy="'+y(e)+'" r="10" fill="transparent"/><circle class="mt-chart-dot" cx="'+x(e)+'" cy="'+y(e)+'" r="4"/><title>Глава '+e.chapter+' · '+e.rating+' / 10</title></a>';}).join('')+'<text x="30" y="148">Гл. '+min+'</text>'+(entries.length>1?'<text x="310" y="148" text-anchor="end">Гл. '+max+'</text>':'')+'</svg></div>'+(winter?'<details class="mt-title-chart-settings"'+(limit!=='all'?' open':'')+'><summary>Настройки графика</summary>'+chartControls+'</details>':'')+'<details><summary>Все точки графика · '+entries.length+'</summary><div class="mt-chart-points">'+entries.map(function(e){return '<button class="mt-ghost-btn" data-journal-jump="'+escapeHtml(e.id)+'">Глава '+e.chapter+' · '+e.rating+'/10</button>';}).join('')+'</div></details></section>';
  }
  function ratingMapSummary(scores){
    var best=scores.reduce(function(a,e){return !a||e.rating>a.rating?e:a;},null);
    return '<div class="mt-map-highlight"><span>Лучшая глава прочтения</span><strong>'+(best?'Глава '+best.chapter+' · '+best.rating+'/10':'Пока нет оценок')+'</strong><span id="map-range-caption">Диапазон: все оценённые главы</span></div>';
  }
  async function downloadRatingMap(m,button,theme){
    theme=theme||'dark';var light=theme==='light',ink=light?'#242333':'#f4f0fa',muted=light?'#60596b':'#c2bacd';
    var range=document.getElementById('map-range').value;
    var scores=Features.chapterScores(runJournal(m,viewedRun(m))).filter(function(e){return range==='all'||String(Math.floor(Math.max(0,e.chapter-1)/50))===range;});
    if(!scores.length)return;
    if(scores.length>1000){showToast('Для большой истории выбери диапазон глав перед сохранением.');return;}
    button.disabled=true;button.textContent='Готовим картинку…';
    try{
      var canvas=document.createElement('canvas');canvas.width=1000;canvas.height=340+Math.ceil(scores.length/10)*82;
      var ctx=canvas.getContext('2d');ctx.fillStyle=light?'#faf8f4':'#15151e';ctx.fillRect(0,0,canvas.width,canvas.height);
      var cover=null;
      if(m.coverUrl)cover=await Features.coverImage(m.coverUrl);
      ctx.fillStyle='#302b40';ctx.fillRect(32,32,112,158);
      if(cover){var scale=Math.max(112/cover.width,158/cover.height);ctx.save();ctx.beginPath();ctx.roundRect(32,32,112,158,12);ctx.clip();ctx.drawImage(cover,32+(112-cover.width*scale)/2,32+(158-cover.height*scale)/2,cover.width*scale,cover.height*scale);ctx.restore();}
      else{ctx.fillStyle='#c4b2ed';ctx.font='bold 30px sans-serif';ctx.fillText('AM',62,120);}
      ctx.fillStyle='#c4b2ed';ctx.font='bold 14px sans-serif';ctx.fillText('AM TRACKER · МОИ ОЦЕНКИ ГЛАВ',170,53);
      ctx.fillStyle=ink;ctx.font='bold 28px sans-serif';
      var words=displayTitle(m).split(/\s+/),line='',y=92;
      words.forEach(function(word){if(ctx.measureText(line+word).width>780&&line){if(y<=130)ctx.fillText(line,170,y);y+=34;line='';}line+=word+' ';});
      if(y<=160)ctx.fillText(line,170,y);
      ctx.fillStyle=muted;ctx.font='17px sans-serif';ctx.font='15px sans-serif';ctx.fillText('Главы '+scores[0].chapter+'–'+scores[scores.length-1].chapter,170,172);ctx.fillText('Прочтение №'+viewedRun(m)+' · '+scores.length+' глав · средняя '+(scores.reduce(function(n,e){return n+e.rating;},0)/scores.length).toFixed(1),170,195);
      var colors=['#bc9add','#eb8585','#f0ac64','#f0d46d','#8bd071','#36ba91'];
      ['1–2','3–4','5–6','7','8','9–10'].forEach(function(t,i){ctx.fillStyle=colors[i];ctx.fillRect(32+i*150,228,12,12);ctx.fillStyle=muted;ctx.fillText(t,52+i*150,241);});
      scores.forEach(function(e,i){var x=32+i%10*94,y=270+Math.floor(i/10)*82;ctx.fillStyle=colors[e.rating>=9?5:e.rating>=8?4:e.rating>=7?3:e.rating>=5?2:e.rating>=3?1:0];ctx.beginPath();ctx.roundRect(x,y,86,70,9);ctx.fill();ctx.fillStyle='#18231e';ctx.textAlign='center';ctx.font='14px sans-serif';ctx.fillText('Гл. '+e.chapter,x+43,y+22);ctx.font='bold 26px sans-serif';ctx.fillText(e.rating.toFixed(1),x+43,y+53);});
      ctx.textAlign='left';ctx.fillStyle=muted;ctx.font='14px sans-serif';ctx.fillText('Личные оценки · '+new Date().toLocaleDateString('ru-RU'),32,canvas.height-22);
      var blob=await new Promise(function(resolve){canvas.toBlob(resolve,'image/png');});if(!blob)throw new Error('PNG');
      openMapPreview(blob,m,theme,m.coverUrl&&!cover?Features.coverFailureText():'');
    }catch(e){showToast('Не удалось сохранить картинку. Попробуй ещё раз.');}
    finally{button.disabled=false;button.textContent='Картинка и экспорт';}
  }
  function openMapPreview(blob,m,theme,note){
    var dialog=document.createElement('dialog'),url=URL.createObjectURL(blob);
    var file=new File([blob],'am-chapter-ratings.png',{type:'image/png'});
    dialog.className='mt-export-preview';dialog.setAttribute('aria-label','Предпросмотр карты оценок');
    dialog.innerHTML='<header><h2>Карта для тебя</h2><button type="button" class="mt-ghost-btn" data-export-close>Закрыть</button></header><label>Фон картинки<select class="mt-input" id="export-theme"><option value="dark">Тёмный</option><option value="light">Светлый</option></select></label><img alt="Предпросмотр картинки с оценками глав"><footer><button type="button" class="mt-primary-btn" id="export-save">Скачать PNG</button><button type="button" class="mt-ghost-btn" id="export-share">Поделиться</button></footer><p id="export-status" role="status"></p>';
    document.body.appendChild(dialog);dialog.querySelector('img').src=url;dialog.querySelector('select').value=theme;if(note)dialog.querySelector('#export-status').textContent=note;
    dialog.querySelector('[data-export-close]').onclick=function(){dialog.close();};
    dialog.addEventListener('close',function(){URL.revokeObjectURL(url);dialog.remove();});
    dialog.querySelector('#export-save').onclick=function(){var a=document.createElement('a');a.href=url;a.download=file.name;a.click();};
    dialog.querySelector('#export-share').onclick=async function(){
      if(!navigator.canShare||!navigator.canShare({files:[file]})){dialog.querySelector('#export-status').textContent='В этом браузере скачай PNG и отправь картинку из файлов.';return;}
      try{await navigator.share({files:[file],title:displayTitle(m)});}catch(e){if(e.name!=='AbortError')dialog.querySelector('#export-status').textContent='Не удалось отправить. Можно скачать PNG.';}
    };
    dialog.querySelector('select').onchange=function(e){var next=e.target.value;dialog.close();downloadRatingMap(m,document.getElementById('map-download'),next);};
    dialog.showModal();
  }
  function chapterRatingMap(m){
    var scores=Features.chapterScores(runJournal(m,viewedRun(m))),groups={};
    var bands=[['masterpiece','9–10','Великолепно'],['great','8','Отлично'],['good','7','Хорошо'],['mixed','5–6','Неплохо'],['weak','3–4','Слабо'],['poor','1–2','Не понравилось']];
    function band(n){return n>=9?'masterpiece':n>=8?'great':n>=7?'good':n>=5?'mixed':n>=3?'weak':'poor';}
    scores.forEach(function(e){var block=Math.floor(Math.max(0,e.chapter-1)/50);(groups[block]||(groups[block]=[])).push(e);});
    return '<section id="journal-rating-map" class="mt-rating-map"'+(journalSettings(m).mapOpen?'':' hidden')+' aria-label="Карта оценок глав"><header><span class="mt-section-eyebrow">ИСТОРИЯ В ЦВЕТЕ</span><h3>Карта оценок</h3><p>Твои оценки · прочтение №'+viewedRun(m)+'. Нажми на главу, чтобы открыть запись.</p></header>'+ratingMapSummary(scores)+(scores.length?'<div class="mt-map-tools"><label>Диапазон глав<select id="map-range" class="mt-input"><option value="all">Все главы</option>'+Object.keys(groups).map(function(k){var n=Number(k)*50+1;return '<option value="'+k+'">'+n+'–'+(n+49)+'</option>';}).join('')+'</select></label><button type="button" id="map-download" class="mt-ghost-btn">Картинка и экспорт</button></div>':'')+'<ul class="mt-rating-legend">'+bands.map(function(b){return '<li><i class="mt-rating-'+b[0]+'" aria-hidden="true"></i><span><b>'+b[1]+'</b> '+b[2]+'</span></li>';}).join('')+'</ul>'+(scores.length?Object.keys(groups).map(function(key){var start=Number(key)*50+1;return '<section class="mt-rating-block" data-map-block="'+key+'"><h4>Главы '+start+'–'+(start+49)+'</h4><div class="mt-rating-grid">'+groups[key].map(function(e){return '<button type="button" class="mt-rating-tile mt-rating-'+band(e.rating)+'" data-journal-jump="'+escapeHtml(e.id)+'" aria-label="Глава '+e.chapter+': '+e.rating+' из 10. Открыть запись"><span>Гл. '+e.chapter+'</span><strong>'+Number(e.rating).toFixed(1)+'</strong></button>';}).join('')+'</div></section>';}).join(''):'<p class="mt-journal-empty">Пока нет оценённых глав. Поставь первую оценку — она появится здесь.</p>')+'<p class="mt-rating-map-footnote">Только оценённые главы, по порядку. Цвет обозначает оценку, а не рейтинг других читателей.</p></section>';
  }
  function downloadChapterCsv(m){
    var rows=[['Прочтение','Глава','Оценка','Дата','Спойлер','Заметка']];
    runJournal(m,viewedRun(m)).forEach(function(entry){
      var date=new Date(entry.ts);
      rows.push([entry.run||1,entry.chapter,entry.rating||'',Number.isFinite(date.getTime())?date.toISOString():'',entry.spoiler?'Да':'Нет',entry.text]);
    });
    function cell(value){
      var text=String(value);
      if(/^\s*[=+@-]/.test(text))text="'"+text;
      return '"'+text.replace(/"/g,'""')+'"';
    }
    var url=URL.createObjectURL(new Blob(['\uFEFF'+rows.map(function(row){return row.map(cell).join(';');}).join('\r\n')],{type:'text/csv;charset=utf-8'}));
    var link=document.createElement('a');
    link.href=url;
    link.download='AM-Tracker-journey-'+viewedRun(m)+'.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function(){URL.revokeObjectURL(url);},1000);
  }
  function shareDesignTitle(m){
    var title=findManhwa(m.id)||m;
    var url=new URL(location.pathname,location.origin);
    url.searchParams.set('title',title.id);
    if(Number.isSafeInteger(title.anilistId)&&title.anilistId>0)url.searchParams.set('anilist',String(title.anilistId));
    if(navigator.clipboard&&navigator.clipboard.writeText){
      navigator.clipboard.writeText(url.href).then(function(){showToast('Ссылка скопирована');},function(){window.prompt('Скопируй ссылку',url.href);});
    }else window.prompt('Скопируй ссылку',url.href);
  }
  function chapterComposerHtml(m){
    return '<form id="chapter-form"><div class="mt-composer-fields">'+(winterAppearance()?'<div class="mt-chapter-context">'+escapeHtml(displayTitle(m))+'<br>'+chapterProgressLabel(m)+(knownChapterCount(m)?'<progress value="'+Math.min(Features.readingProgress(m).chapter,knownChapterCount(m))+'" max="'+knownChapterCount(m)+'" aria-label="Прогресс чтения"></progress>':'')+'</div>':'')+'<div class="mt-chapter-number-row"><label for="chapter-number">Глава</label><div class="mt-chapter-stepper"><button type="button" data-chapter-step="-1" aria-label="Предыдущая глава">−</button><input id="chapter-number" class="mt-input" type="number" inputmode="decimal" min="0" step="0.1" max="1000000" required placeholder="Номер" /><button type="button" data-chapter-step="1" aria-label="Следующая глава">+</button></div><span id="chapter-run-label"></span></div>'+chapterRatingSlider(null)+'<label class="mt-chapter-note-label">Заметка <span>необязательно</span><textarea id="chapter-text" class="mt-input" maxlength="2000" rows="3" placeholder="Что хочется запомнить?"></textarea></label><details class="mt-quick-notes"><summary>Быстрые заметки</summary><p>Несколько слов, чтобы запомнить главное.</p><div>'+CHAPTER_QUICK_NOTES.map(function(note,i){return '<button type="button" data-quick-note="'+i+'" aria-pressed="false">'+note+'</button>';}).join('')+'</div></details><label class="mt-spoiler-check"><input id="chapter-spoiler" type="checkbox" /> Спрятать текст под спойлер</label><p class="mt-composer-hint">Черновик сохраняется на устройстве. Сохранённую оценку можно только удалить вместе с записью.</p><p id="chapter-error" role="alert"></p></div><footer class="mt-chapter-submit"><button class="mt-primary-btn" type="submit">Сохранить</button><button class="mt-ghost-btn" type="submit" name="next" value="1">Сохранить и далее →</button></footer></form>';
  }
  function renderWinterDiaryIntro(m,scores){
    var last=scores[scores.length-1],prev=scores[scores.length-2];
    var delta=last&&prev?Math.round((last.rating-prev.rating)*10)/10:null;
    return '<header class="mt-title-diary-intro"><div><span class="mt-section-eyebrow">ЛИЧНЫЙ ДНЕВНИК</span><h2>Динамика чтения</h2>'+
      '<p>Оценено глав: '+scores.length+(last?' · Последняя: '+last.chapter:'')+'</p></div>'+
      (delta!==null?'<span class="mt-title-diary-trend" aria-label="Изменение оценки между последними главами">'+titleIcon('trend')+' '+(delta>0?'+':'')+delta.toFixed(1).replace('.',',')+'</span>':'')+
      titleChapterButton(m)+'</header>';
  }
  function renderWinterRecentChapters(scores){
    if(!scores.length)return '';
    var rows=scores.slice(-6).reverse().map(function(entry){
      var preview=entry.spoiler&&uiSettings.hideSpoilers?'Заметка со спойлером':entry.text.trim().split(/\r?\n/)[0].slice(0,70);
      return '<button type="button" class="mt-ghost-btn mt-title-recent-row" data-journal-jump="'+attrEsc(entry.id)+'"><span class="mt-title-chapter-number">'+entry.chapter+'</span>'+
        '<span><b>Глава '+entry.chapter+'</b><small>'+escapeHtml(preview||new Date(entry.ts).toLocaleDateString('ru-RU'))+'</small></span>'+
        '<strong>'+titleIcon('star')+composerRatingText(entry.rating)+'</strong></button>';
    }).join('');
    return '<section class="mt-title-recent-chapters"><header><div><span class="mt-section-eyebrow">ПОСЛЕДНИЕ ОЦЕНКИ</span><h3>Оценки глав</h3></div><button type="button" class="mt-ghost-btn" id="journal-all-records">Поиск и фильтры '+titleIcon('next')+'</button></header>'+rows+'</section>';
  }
  function renderChapterJournal(m) {
    m=findManhwa(m.id)||m;var v=journalSettings(m),entries=runJournal(m,viewedRun(m)),scores=Features.chapterScores(entries),avg=scores.length?(scores.reduce(function(n,e){return n+e.rating;},0)/scores.length).toFixed(1):'—';
    var tags=CHAPTER_QUICK_NOTES.map(function(note){return '<option'+(v.tag===note?' selected':'')+'>'+escapeHtml(note)+'</option>';}).join('');
    var winter=winterAppearance();
    return '<section class="mt-journey-panel mt-chapter-journal'+(winter?' mt-title-diary-v2':'')+'" id="chapter-journal">'+
      (winter?renderWinterDiaryIntro(m,scores):'<header class="mt-journal-heading"><div><span class="mt-section-eyebrow">ТВОИ ВПЕЧАТЛЕНИЯ</span><h2>Дневник глав</h2></div></header>')+
      renderRunSelector(m,winter)+(winter?'':'<div class="mt-journal-stats"><div><strong>'+scores.length+'</strong><span>глав с оценкой</span></div><div><strong>'+avg+'</strong><span>средний балл</span></div><div><strong>'+entries.length+'</strong><span>записей</span></div></div>')+
      (chapterSaveNotice?'<p class="mt-journal-saved" role="status">'+escapeHtml(chapterSaveNotice)+'</p>':'')+renderChapterDraftNotice(m)+'<div id="chapter-form-home" hidden>'+chapterComposerHtml(m)+'</div>'+chapterChart(m)+(winter?renderWinterRecentChapters(scores):'')+
      (winter?'<div class="mt-title-diary-links">':'')+'<button type="button" id="journal-records-toggle" class="mt-ghost-btn mt-records-toggle" aria-expanded="'+!!v.entriesOpen+'" aria-controls="journal-records">'+(v.entriesOpen?'Скрыть записи':'Записи')+' · '+entries.length+'</button>'+
      '<button type="button" id="journal-map-toggle" class="mt-ghost-btn mt-records-toggle mt-map-toggle" aria-expanded="'+!!v.mapOpen+'" aria-controls="journal-rating-map">'+(v.mapOpen?'Скрыть карту':'Карта')+' · '+scores.length+'</button>'+(winter?'</div>':'')+chapterRatingMap(m)+
      '<div id="journal-records"'+(v.entriesOpen?'':' hidden')+'><div class="mt-journal-toolbar"><label>Найти главу<input id="journal-search" class="mt-input" type="number" min="0" max="1000000" step="0.1" placeholder="Все главы" value="'+escapeHtml(v.query)+'" /></label>'+
      '<label>Порядок<select id="journal-sort" class="mt-input">'+[['recent','Сначала новые'],['chapter','По номеру главы'],['rating','По оценке']].map(function(o){return '<option value="'+o[0]+'"'+(v.sort===o[0]?' selected':'')+'>'+o[1]+'</option>';}).join('')+'</select></label>'+
      '<label class="mt-journal-tag-filter">Быстрая заметка<select id="journal-tag" class="mt-input"><option value="">Все заметки</option>'+tags+'</select></label></div>'+
      '<label class="mt-journal-quick-filter"><input id="journal-quick-only" type="checkbox"'+(v.quickOnly?' checked':'')+'> Только с быстрыми заметками</label><div class="mt-journal-list" id="journal-list">'+journalEntriesHtml(m)+'</div></div></section>';
  }
  function refreshChapterComposer(m){
    var rating=document.getElementById('chapter-rating'),input=document.getElementById('chapter-number');if(!rating||!input)return;
    var picker=rating.closest('.mt-score-picker');if(!picker)return;
    var n=Number(rating.value),existing=runJournal(m).find(function(e){return input.value!==''&&e.chapter===Number(input.value)&&e.rating;});
    picker.querySelectorAll('[data-chapter-score]').forEach(function(btn){btn.setAttribute('aria-pressed',String(Number(btn.dataset.chapterScore)===n));});
    var output=rating.closest('.mt-score-picker').querySelector('output');output.textContent=n?composerRatingText(n)+' / 10':'Без оценки';
    rating.closest('.mt-score-picker').querySelector('.mt-chapter-mood').textContent=chapterRatingMood(n);
    document.getElementById('chapter-existing').textContent=existing?'У этой главы уже есть оценка '+Features.formatChapterRating(existing.rating)+' / 10. Выбери «Без оценки», чтобы добавить заметку.':'';
    document.getElementById('chapter-run-label').textContent='Прочтение №'+currentRun(m);
  }
  function attachJourneyHandlers(selected) {
    var markQuickNotes=function(){};
    function bind(id,event,fn){var el=document.getElementById(id);if(el)el.addEventListener(event,fn);}
    var chapterForm=document.getElementById('chapter-form');
    if(chapterForm&&selected){
      var draft=chapterDrafts[selected.id];
      ['chapter-number','chapter-text','chapter-rating','chapter-spoiler'].forEach(function(id){
        var el=document.getElementById(id);if(!el)return;
        if(draft&&Object.prototype.hasOwnProperty.call(draft,id)){if(el.type==='checkbox')el.checked=draft[id];else el.value=draft[id];}
        function remember(){var d=chapterDrafts[selected.id]||(chapterDrafts[selected.id]={});d[id]=el.type==='checkbox'?el.checked:el.value;d['chapter-number']=document.getElementById('chapter-number').value;d.run=currentRun(findManhwa(selected.id)||selected);persistChapterDrafts();if(id==='chapter-text')markQuickNotes();}
        el.addEventListener('input',remember);el.addEventListener('change',remember);
      });
      var rating=document.getElementById('chapter-rating'),slider=rating&&rating.closest('.mt-chapter-slider');
      if(slider){var caption=Number(rating.value)?composerRatingText(Number(rating.value))+' / 10':'Без оценки';var exactBox=document.getElementById('chapter-rating-exact');if(exactBox)exactBox.value=Number(rating.value)?composerRatingText(Number(rating.value)):'';slider.querySelector('output').textContent=caption;rating.setAttribute('aria-valuetext',caption);slider.style.setProperty('--chapter-fill',(Number(rating.value)*10)+'%');slider.querySelector('.mt-chapter-mood').textContent=chapterRatingMood(Number(rating.value));}
    }
    if(chapterForm&&selected){
      var liveTitle=findManhwa(selected.id)||selected;
      chapterForm.querySelectorAll('[data-chapter-score]').forEach(function(btn){btn.addEventListener('click',function(){var input=document.getElementById('chapter-rating');input.value=btn.dataset.chapterScore;input.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('chapter-error').textContent='';refreshChapterComposer(liveTitle);});});
      chapterForm.querySelectorAll('[data-chapter-step]').forEach(function(btn){btn.addEventListener('click',function(){var input=document.getElementById('chapter-number');input.value=String(Math.max(0,Math.min(1000000,Math.round(((Number(input.value)||0)+Number(btn.dataset.chapterStep))*10)/10)));input.dispatchEvent(new Event('input',{bubbles:true}));});});
      document.getElementById('chapter-number').addEventListener('input',function(){document.getElementById('chapter-error').textContent='';refreshChapterComposer(liveTitle);});
      var notesArea=document.getElementById('chapter-text');
      markQuickNotes=function(){
        var lines=notesArea.value.split('\n').map(function(line){return line.trim();});
        chapterForm.querySelectorAll('[data-quick-note]').forEach(function(button){
          button.setAttribute('aria-pressed',String(lines.includes(CHAPTER_QUICK_NOTES[Number(button.dataset.quickNote)])));
        });
      };
      chapterForm.querySelectorAll('[data-quick-note]').forEach(function(button){
        button.onclick=function(){
          var note=CHAPTER_QUICK_NOTES[Number(button.dataset.quickNote)];
          var lines=notesArea.value.split('\n'),picked=lines.some(function(line){return line.trim()===note;});
          var value=picked?lines.filter(function(line){return line.trim()!==note;}).join('\n'):notesArea.value+(notesArea.value&&!notesArea.value.endsWith('\n')?'\n':'')+note;
          var error=document.getElementById('chapter-error');
          if(value.length>2000){error.textContent='В заметке не осталось места для этой фразы.';return;}
          notesArea.value=value;
          notesArea.dispatchEvent(new Event('input',{bubbles:true}));
          error.textContent='';
        };
      });
      markQuickNotes();
      refreshChapterComposer(liveTitle);
    }
    var journeyNav=document.getElementById('app').querySelector('.mt-journey-nav'),activeJourney=journeyNav&&journeyNav.querySelector('[aria-pressed="true"]');
    if(activeJourney)journeyNav.scrollLeft=Math.max(0,activeJourney.offsetLeft-journeyNav.offsetLeft-12);
    function jumpJournal(id,fromMap){
      var m=selected&&findManhwa(selected.id);if(!m)return;
      var target=Features.journal(m.journal).find(function(e){return e.id===id;});
      if(target&&(target.run||1)!==viewedRun(m)){journalSettings(m).run=target.run||1;render();}
      var list=document.getElementById('journal-list'),view=journalSettings(m);view.query=fromMap&&target?String(target.chapter):'';view.tag='';view.quickOnly=false;view.entriesOpen=true;if(fromMap){view.mapOpen=false;document.getElementById('journal-rating-map').hidden=true;var mapButton=document.getElementById('journal-map-toggle');mapButton.setAttribute('aria-expanded','false');mapButton.textContent='Карта оценок глав · '+Features.chapterScores(runJournal(m,viewedRun(m))).length;}var records=document.getElementById('journal-records');if(records)records.hidden=false;var toggle=document.getElementById('journal-records-toggle');if(toggle){toggle.setAttribute('aria-expanded','true');toggle.textContent='Скрыть записи · '+runJournal(m,viewedRun(m)).length;}
      var search=document.getElementById('journal-search');if(search)search.value=view.query;
      var quick=document.getElementById('journal-quick-only');if(quick)quick.checked=false;
      var tags=document.getElementById('journal-tag');if(tags)tags.value='';
      if(list)list.innerHTML=journalEntriesHtml(m);
      var entry=document.getElementById('journal-entry-'+id);if(entry){entry.scrollIntoView({block:'center'});entry.focus({preventScroll:true});}
    }
    document.getElementById('app').querySelectorAll('[data-journal-jump]').forEach(function(el){el.addEventListener('click',function(e){e.preventDefault();jumpJournal(el.getAttribute('data-journal-jump'),el.classList.contains('mt-rating-tile'));});});
    bind('journal-quick','click',function(){if(selected)openChapterSheet(selected.id);});
    bind('chart-range','change',function(e){if(!selected)return;journalSettings(selected).chartLimit=e.target.value;render();var range=document.getElementById('chart-range');var settings=range.closest('.mt-title-chart-settings');if(settings)settings.open=true;range.focus({preventScroll:true});document.querySelector('.mt-chapter-chart').scrollIntoView({block:'start'});});
    document.getElementById('app').querySelectorAll('[data-chart-entry]').forEach(function(el){el.addEventListener('click',function(e){e.preventDefault();var box=document.getElementById('chart-selection');box.textContent=el.dataset.chartCaption;var btn=document.createElement('button');btn.type='button';btn.className='mt-ghost-btn';btn.textContent='Открыть запись';btn.onclick=function(){jumpJournal(el.dataset.chartEntry);};box.appendChild(btn);});});
    bind('map-range','change',function(e){document.getElementById('map-range-caption').textContent='Диапазон: '+e.target.selectedOptions[0].textContent;document.querySelectorAll('[data-map-block]').forEach(function(el){el.hidden=e.target.value!=='all'&&el.dataset.mapBlock!==e.target.value;});});
    bind('map-download','click',function(e){if(selected)downloadRatingMap(findManhwa(selected.id),e.currentTarget);});
    bind('journal-map-toggle','click',function(){if(!selected)return;var m=findManhwa(selected.id),v=journalSettings(m);v.mapOpen=!v.mapOpen;if(v.mapOpen&&v.entriesOpen)document.getElementById('journal-records-toggle').click();document.getElementById('journal-rating-map').hidden=!v.mapOpen;var btn=document.getElementById('journal-map-toggle');btn.setAttribute('aria-expanded',String(v.mapOpen));btn.textContent=(v.mapOpen?'Скрыть карту':'Карта')+' · '+Features.chapterScores(runJournal(m,viewedRun(m))).length;});
    bind('journal-all-records','click',function(){
      var records=document.getElementById('journal-records');
      var toggle=document.getElementById('journal-records-toggle');
      if(records.hidden)toggle.click();
      toggle.focus({preventScroll:true});
      toggle.scrollIntoView({block:'start'});
    });
    bind('journal-records-toggle','click',function(){if(!selected)return;var m=findManhwa(selected.id),v=journalSettings(m);v.entriesOpen=!v.entriesOpen;if(v.entriesOpen&&v.mapOpen)document.getElementById('journal-map-toggle').click();document.getElementById('journal-records').hidden=!v.entriesOpen;var btn=document.getElementById('journal-records-toggle');btn.setAttribute('aria-expanded',String(v.entriesOpen));btn.textContent=(v.entriesOpen?'Скрыть записи':'Записи')+' · '+runJournal(m,viewedRun(m)).length;});
    [['journal-search','query','input'],['journal-sort','sort','change'],['journal-tag','tag','change']].forEach(function(control){bind(control[0],control[2],function(e){
      var m=selected&&findManhwa(selected.id);if(!m)return;
      journalSettings(m)[control[1]]=e.target.value;
      document.getElementById('journal-list').innerHTML=journalEntriesHtml(m);
    });});
    bind('journal-quick-only','change',function(e){
      if(!selected)return;
      journalSettings(selected).quickOnly=e.target.checked;
      document.getElementById('journal-list').innerHTML=journalEntriesHtml(selected);
    });
    var journalList=document.getElementById('journal-list');
    if(journalList)journalList.onclick=function(e){var el=e.target.closest('[data-journal-delete]');if(!el)return;var m=selected&&findManhwa(selected.id);if(!m)return;var removed=Features.journal(m.journal).find(function(x){return x.id===el.getAttribute('data-journal-delete');});if(!removed||!window.confirm('Удалить запись главы '+removed.chapter+(removed.rating?' вместе с оценкой '+removed.rating+' / 10':'')+'? Отменить удаление можно до перезагрузки страницы.'))return;if(removed)lastUndo={kind:'journal',id:m.id,entry:removed};m.journal=Features.journal(m.journal).filter(function(x){return x.id!==el.getAttribute('data-journal-delete');});m.updatedAt=Date.now();save();render();};
    document.getElementById('app').querySelectorAll('[data-halloween-preview]').forEach(function(el){el.addEventListener('click',function(){halloweenPreview=el.getAttribute('data-halloween-preview');render();});});
    document.getElementById('app').querySelectorAll('[data-winter-preview]').forEach(function(el){el.addEventListener('click',function(){winterPreview=el.getAttribute('data-winter-preview');render();});});
    document.querySelectorAll('[data-advent-day]').forEach(function(button){
      button.onclick=function(){winterDay=Number(button.dataset.adventDay);render();};
    });
    bind('winter-day-close','click',function(){
      var day=winterDay;
      winterDay=0;
      render();
      var dayButton=document.querySelector('[data-advent-day="'+day+'"]');
      if(dayButton)dayButton.focus({preventScroll:true});
    });
    bind('winter-day-claim','click',function(){
      var day=winterDay;
      if(!openWinterAdvent(day)){render();return;}
      winterDay=0;
      checkAchievements();
      render();
      showWinterRewardReveal(day);
    });
    document.querySelectorAll('[data-winter-tab]').forEach(function(button){
      button.addEventListener('click',function(){
        var target=document.querySelector('.mt-tabbar [data-tab="'+button.dataset.winterTab+'"]');
        var search=button.dataset.winterTab==='catalog';
        if(search)catalog.searchOpen=true;
        if(target)target.click();
        if(search)document.getElementById('catalog-search')?.focus();
      });
    });
    document.querySelectorAll('[data-winter-jump]').forEach(function(el){el.addEventListener('click',function(){
      navigateWinter(el.dataset.winterJump);
    });});
    document.getElementById('app').querySelectorAll('[data-winter-buy]').forEach(function(el){el.addEventListener('click',function(){buyWinterItem(el.getAttribute('data-winter-buy'),el.getAttribute('data-winter-final')==='1');render();});});
    document.querySelectorAll('[data-winter-try]').forEach(function(button){button.addEventListener('click',function(){
      var it=allWinterShopItems().find(function(item){return item.id===button.dataset.winterTry;});
      if(it)showWinterShopPreview(it,button);
    });});
    document.querySelectorAll('[data-winter-goal]').forEach(function(button){button.addEventListener('click',function(){
      var id=button.dataset.winterGoal,current=winterShopGoal();
      var next=id&&(!current||current.id!==id)?id:'';
      state.winter.shopGoal={id:next,at:Math.max(Date.now(),((state.winter.shopGoal&&state.winter.shopGoal.at)||0)+1)};
      saveWinter();render();
      if(id){var replacement=document.querySelector('[data-winter-goal="'+id+'"]');if(replacement)replacement.focus({preventScroll:true});}
      showToast(next?'Цель накопления выбрана':'Цель накопления убрана');
    });});
    document.getElementById('app').querySelectorAll('[data-winter-history-filter]').forEach(function(el){el.addEventListener('click',function(){winterHistoryFilter=el.getAttribute('data-winter-history-filter');winterHistoryExpanded=false;render();});});
    document.getElementById('app').querySelectorAll('[data-winter-shop-filter]').forEach(function(el){el.addEventListener('click',function(){var shopId=el.closest('.mt-winter-shop').id;
      winterShopFilter=el.dataset.winterShopFilter;render();
      var shop=document.getElementById(shopId);if(shop)shop.querySelector('[aria-pressed="true"][data-winter-shop-filter]').focus({preventScroll:true});});});
    var historyMore=document.querySelector('[data-winter-history-more]');if(historyMore)historyMore.addEventListener('click',function(){winterHistoryExpanded=!winterHistoryExpanded;render();});
    bind('winter-wardrobe','click',openWinterWardrobe);
    document.querySelectorAll('[data-winter-wardrobe]').forEach(function(button){button.onclick=openWinterWardrobe;});
    function openWinterWardrobe(){state.tab='profile';state.shopOpen=false;state.accountSettings=false;state.profileEdit=true;state.profileDraft=sanitizeProfile(state.profile);render();window.scrollTo(0,0);}

    document.getElementById('app').querySelectorAll('[data-halloween-go]').forEach(function(el){el.addEventListener('click',function(){state.tab=el.getAttribute('data-halloween-go');if(state.tab==='catalog'){catalog.genre='Horror';catalog.search='';catalog.status='';catalog.country='';loadCatalog(true);}render();window.scrollTo(0,0);});});
    bind('halloween-wardrobe','click',function(){state.tab='profile';state.shopOpen=false;state.accountSettings=false;state.profileEdit=true;state.profileDraft=sanitizeProfile(state.profile);render();window.scrollTo(0,0);});
    document.getElementById('app').querySelectorAll('[data-journey-section]').forEach(function(el){el.addEventListener('click',function(){state.journeyUI.section=el.getAttribute('data-journey-section');state.journeyUI.archiveEvent=null;winterSubview='';winterDay=0;usability.journey=state.journeyUI.section;saveUsability();render();});});
    document.getElementById('app').querySelectorAll('[data-archive-open]').forEach(function(el){el.addEventListener('click',function(){state.journeyUI.archiveEvent=el.getAttribute('data-archive-open');winterSubview='';winterDay=0;render();window.scrollTo(0,0);});});
    document.getElementById('app').querySelectorAll('[data-archive-back]').forEach(function(el){el.addEventListener('click',function(){state.journeyUI.archiveEvent=null;render();window.scrollTo(0,0);});});
    document.getElementById('app').querySelectorAll('[data-goal-add]').forEach(function(el){el.addEventListener('click',function(){var d=journeyData(),o=Features.goalOptions.find(function(o){return o.id===el.getAttribute('data-goal-add');});if(!o||d.goals.some(function(g){return g.id===o.id;}))return;
      if(goalState().free<1){showToast('Можно выбрать максимум '+Features.GOAL_LIMIT+' цели. Заверши или убери одну.');return;}
      d.goals.push({id:o.id,started:Date.now(),baseline:Features.goalKeys(state.manhwas,o.metric,goalScoreOf),earned:[]});state.profile.journey=d;saveProfile();render();});});
    bind('personal-goal-new','click',function(){
      var dialog=phoneSheet('Своя цель','<form id="personal-goal-form">'+
        '<label>Что отслеживать<select name="metric">'+Object.entries(Features.personalMetrics).map(function(pair){
          return '<option value="'+pair[0]+'">'+pair[1]+'</option>';
        }).join('')+'</select></label>'+
        '<label>Количество<input required name="target" type="number" min="1" max="9999" step="1" inputmode="numeric" value="5"></label>'+
        '<label>Название<input name="title" maxlength="64" placeholder="Необязательно"></label>'+
        '<p>Засчитываются новые результаты после создания цели. Без срока, XP и монет. Занимает одно из трёх мест.</p>'+
        '<button class="mt-primary-btn">Создать цель</button></form>');
      dialog.querySelector('form').onsubmit=function(e){
        e.preventDefault();
        var form=new FormData(e.target),metric=form.get('metric'),target=Number(form.get('target'));
        if(!goalState().free||!Number.isInteger(target)||target<1||target>9999||!Features.personalMetrics[metric])return;
        var data=journeyData();
        data.personal.push({id:'personal_'+uid(),name:form.get('title').trim()||Features.personalMetrics[metric]+' · '+target,
          started:Date.now(),metric:metric,target:target,earned:[],baseline:Features.goalKeys(state.manhwas,metric,goalScoreOf)});
        dialog.close();state.profile.journey=data;saveProfile();render();
      };
    });
    var rewardSort=document.getElementById('goal-reward-sort');
    if(rewardSort)rewardSort.onclick=function(){
      state.journeyUI.goalRewardFirst=!state.journeyUI.goalRewardFirst;
      render();
      document.getElementById('goal-reward-sort').focus({preventScroll:true});
    };
    document.getElementById('app').querySelectorAll('[data-goal-all]').forEach(function(el){el.addEventListener('click',function(){state.journeyUI.goalAll=el.getAttribute('data-goal-all')==='1';render();});});
    document.getElementById('app').querySelectorAll('[data-goal-group]').forEach(function(el){el.addEventListener('click',function(){state.journeyUI.goalGroup=el.getAttribute('data-goal-group');state.journeyUI.goalAll=false;render();});});
    document.getElementById('app').querySelectorAll('[data-goal-remove]').forEach(function(el){el.addEventListener('click',function(){if(!window.confirm('Убрать цель? При повторном выборе прогресс начнётся заново.'))return;var d=journeyData();d.personal=d.personal.filter(function(g){return g.id!==el.dataset.goalRemove;});d.goals=d.goals.filter(function(g){return g.id!==el.getAttribute('data-goal-remove');});state.profile.journey=d;saveProfile();render();});});
    document.getElementById('app').querySelectorAll('#chapter-rating').forEach(function(el){
      el.addEventListener('input',function(){
        // Only whole points and tenths exist; values between 0 and 1 snap to "no rating" or 1.
        var raw=Number(el.value),snapped=raw>0&&raw<1?(raw<0.5?0:1):Math.round(raw*10)/10;
        if(snapped!==raw){el.value=String(snapped);if(selected&&chapterDrafts[selected.id]){chapterDrafts[selected.id]['chapter-rating']=el.value;persistChapterDrafts();}}
        var n=Number(el.value),txt=composerRatingText(n),caption=n?txt+' / 10':'Без оценки';
        var exactBox=document.getElementById('chapter-rating-exact');if(exactBox&&document.activeElement!==exactBox)exactBox.value=n?txt:'';
        el.closest('.mt-chapter-slider').querySelector('output').textContent=caption;
        el.closest('.mt-chapter-slider').style.setProperty('--chapter-fill',(n*10)+'%');el.closest('.mt-chapter-slider').querySelector('.mt-chapter-mood').textContent=chapterRatingMood(n);el.setAttribute('aria-valuetext',n?txt+' из 10. '+chapterRatingMood(n):caption);if(selected)refreshChapterComposer(findManhwa(selected.id)||selected);
      });
      // Arrow keys keep moving by a whole point; Shift+arrow moves by a tenth.
      el.addEventListener('keydown',function(ev){
        var k=ev.key;if(k!=='ArrowLeft'&&k!=='ArrowRight'&&k!=='ArrowUp'&&k!=='ArrowDown')return;
        ev.preventDefault();var v=Number(el.value)||0,up=k==='ArrowRight'||k==='ArrowUp';
        var next=ev.shiftKey?(v===0?(up?1:0):Math.round((v+(up?0.1:-0.1))*10)/10):(up?Math.floor(v+1e-9)+1:Math.ceil(v-1e-9)-1);
        el.value=String(Math.max(0,Math.min(10,next)));el.dispatchEvent(new Event('input',{bubbles:true}));
      });
    });
    var fineRating=document.getElementById('chapter-rating'),fineExact=document.getElementById('chapter-rating-exact');
    function setChapterRating(v){fineRating.value=String(v);fineRating.dispatchEvent(new Event('input',{bubbles:true}));}
    if(fineRating){
      document.getElementById('app').querySelectorAll('[data-chapter-fine]').forEach(function(btn){btn.addEventListener('click',function(){
        var v=Number(fineRating.value)||0,d=Number(btn.dataset.chapterFine);
        setChapterRating(v===0?(d>0?1:0):Math.max(1,Math.min(10,Math.round((v+d)*10)/10)));document.getElementById('chapter-error').textContent='';
      });});
    }
    if(fineRating&&fineExact){
      fineExact.addEventListener('input',function(){
        var t=fineExact.value.replace(',','.').trim();document.getElementById('chapter-error').textContent='';
        if(t===''){setChapterRating(0);return;}
        var v=Number(t);if(/^\d+(?:\.\d+)?$/.test(t)&&v>=1&&v<=10)setChapterRating(Math.round(v*10)/10);
      });
      fineExact.addEventListener('blur',function(){
        var t=fineExact.value.replace(',','.').trim(),v=Number(t);
        if(t!==''&&!(/^\d+(?:\.\d+)?$/.test(t)&&v>=1&&v<=10))document.getElementById('chapter-error').textContent='Оценка — число от 1 до 10, например 8,7.';
        var n=Number(fineRating.value);fineExact.value=n?composerRatingText(n):'';
      });
    }
    bind('chapter-form','submit',async function(e){
      e.preventDefault();if(chapterSubmitting)return;var next=e.submitter&&e.submitter.name==='next';var m=selected&&findManhwa(selected.id),text=document.getElementById('chapter-text').value.trim(),rawChapter=document.getElementById('chapter-number').value,chapter=Number(rawChapter),rating=Number(document.getElementById('chapter-rating').value)||null;
      if(!m||!rawChapter||!Number.isFinite(chapter)||chapter<0||chapter>1000000)return;
      if(!text&&!rating){document.getElementById('chapter-error').textContent='Поставь оценку или напиши заметку.';return;}
      if(rating!==null){var fixedRating=Features.chapterRating(rating);if(fixedRating===null)return;rating=fixedRating;}
      if(rating!==null&&Features.hasChapterRating(runJournal(m),chapter)){document.getElementById('chapter-error').textContent='У главы '+chapter+' уже есть оценка. Можно добавить заметку без оценки или удалить прежнюю запись.';journalSettings(m).query=String(chapter);document.getElementById('journal-search').value=String(chapter);document.getElementById('journal-list').innerHTML=journalEntriesHtml(m);return;}
      m.journal=Features.journal(m.journal);var entry={id:uid(),ts:Date.now(),chapter:chapter,text:text.slice(0,2000),spoiler:document.getElementById('chapter-spoiler').checked};if(rating!==null)entry.rating=rating;if(currentRun(m)>1)entry.run=currentRun(m);
      var progress=Features.readingProgress(m);progress.chapter=Math.max(progress.chapter,chapter);progress.updatedAt=Date.now();m.reading=progress;
      journalSettings(m).query='';
      delete chapterDrafts[m.id];persistChapterDrafts();
      m.journal.push(entry);m.journal=Features.journal(m.journal);m.updatedAt=Date.now();chapterSubmitting=true;
      chapterForm.querySelectorAll('button[type="submit"]').forEach(function(btn){btn.disabled=true;});
      try{save();await Promise.all(Object.keys(storageWrites).map(function(k){return storageWrites[k].catch(function(){});}));
        var savedOnDevice=!Object.keys(failedWrites).length,continueToNext=next&&savedOnDevice&&chapter<1000000;
        chapterSaveNotice=savedOnDevice?'Глава '+chapter+' сохранена'+(rating?' · '+rating+' / 10':''):'Запись добавлена, но сохранение на устройстве требует повторной попытки.';
        if(continueToNext){chapterDrafts[m.id]={run:currentRun(m),'chapter-number':String(Math.min(1000000,Math.round((chapter+1)*10)/10)),'chapter-rating':'0','chapter-text':'','chapter-spoiler':false};persistChapterDrafts();}
        render();if(continueToNext&&state.selectedId===m.id)openChapterSheet(m.id);
      }finally{chapterSubmitting=false;}
    });

  }

  /* ---------- AniList catalog ---------- */
  var catalog = {search:'',recent:[],country:'',genre:'',status:'',sort:'POPULARITY_DESC',items:[],page:0,more:false,started:false,loading:false,error:'',detail:null,addStatus:'plan',addCollection:'',searchOpen:false,filtersOpen:false,scroll:0,controller:null,observer:null,cooldown:0};
  var CATALOG_STATUSES=[['','Любой статус'],['RELEASING','Выходит'],['FINISHED','Завершён'],['NOT_YET_RELEASED','Анонсирован'],['HIATUS','На паузе'],['CANCELLED','Отменён']];
  var CATALOG_FIELDS='id title{english romaji native} synonyms coverImage{large color} genres countryOfOrigin status averageScore chapters volumes description(asHtml:false) startDate{year}';
  var CATALOG_QUERY='query Catalog($page:Int,$search:String,$country:CountryCode,$genre:String,$status:MediaStatus,$sort:[MediaSort]){Page(page:$page,perPage:24){pageInfo{hasNextPage} media(type:MANGA,format_in:[MANGA,ONE_SHOT],search:$search,countryOfOrigin:$country,genre:$genre,status:$status,sort:$sort){'+CATALOG_FIELDS+'}}}';
  var CATALOG_AUTHOR_QUERY='query Author($search:String!,$page:Int,$sort:[MediaSort]){Page(perPage:1){staff(search:$search){name{full} staffMedia(type:MANGA,page:$page,perPage:24,sort:$sort){pageInfo{hasNextPage} nodes{'+CATALOG_FIELDS+'}}}}}';
  function catalogTitle(m){return m.title.english||m.title.romaji||m.title.native||'Без названия';}
  function catalogMatch(media){return Features.mediaMatcher(state.manhwas,true)(media);}
  function catalogDescription(media){
    // Render API text as text, never as executable HTML.
    var doc=new DOMParser().parseFromString(String(media.description||'').replace(/<br\s*\/?\s*>/gi,'\n'),'text/html');
    doc.querySelectorAll('script,style,iframe').forEach(function(el){el.remove();});
    return (doc.body.textContent||'').trim().slice(0,12000);
  }
  function saveCatalogFilters(){try{(testProfile?testProfile.session:window.sessionStorage).setItem('mt-catalog-filters',JSON.stringify({search:catalog.search,searchField:catalog.searchField,recent:catalog.recent.slice(0,6),country:catalog.country,genre:catalog.genre,status:catalog.status,sort:catalog.sort}));}catch(e){}}
  function loadCatalogFilters(){try{var saved=JSON.parse((testProfile?testProfile.session:window.sessionStorage).getItem('mt-catalog-filters')||'{}');['search','country','genre','status','sort'].forEach(function(key){if(typeof saved[key]==='string'&&saved[key].length<=200)catalog[key]=saved[key];});catalog.searchField=saved.searchField==='author'?'author':'title';catalog.recent=Array.isArray(saved.recent)?saved.recent.filter(function(q){return typeof q==='string'&&q.trim()&&q.length<=200;}).slice(0,6):[];}catch(e){catalog.recent=[];}}
  function loadCatalog(reset){
    if(reset)saveCatalogFilters();
    if(catalog.loading&&!reset)return;
    if(catalog.controller)catalog.controller.abort();
    var controller=new AbortController();catalog.controller=controller;
    if(reset){catalog.items=[];catalog.page=0;catalog.more=false;catalog.detail=null;catalog.query={search:catalog.search.trim()||null,country:catalog.country||null,genre:catalog.genre||null,status:catalog.status||null,sort:catalog.search.trim()&&catalog.searchField!=='author'?['SEARCH_MATCH','ID']:[catalog.sort,'ID'],authorMode:catalog.searchField==='author'&&!!catalog.search.trim()};}
    catalog.started=true;catalog.error='';
    if(Date.now()<catalog.cooldown){catalog.loading=false;catalog.error='AniList просит подождать. Повтори поиск примерно через минуту.';return;}
    if(navigator.onLine===false){catalog.loading=false;catalog.error='Нет интернета. Запрос и фильтры сохранены — подключись к сети и нажми «Повторить».';return;}
    catalog.loading=true;var page=catalog.page+1;
    var arrived=new Set();
    var timer=setTimeout(function(){controller.abort();},18000);
    var authorMode=catalog.query.authorMode;
    var variables=authorMode?{page:page,search:catalog.query.search,sort:catalog.query.sort}:Features.aniListVariables(Object.assign({page:page},catalog.query));
    fetch('https://graphql.anilist.co',{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},signal:controller.signal,body:JSON.stringify({query:authorMode?CATALOG_AUTHOR_QUERY:CATALOG_QUERY,variables:variables})})
      .then(function(r){if(catalog.controller!==controller)throw new Error('Устаревший запрос');if(r.status===429){catalog.cooldown=Date.now()+Math.max(60,Number(r.headers.get('Retry-After'))||60)*1000;throw new Error('Слишком много запросов к AniList. Подожди минуту и повтори.');}if(catalog.controller!==controller)throw new Error('Устаревший запрос');if(!r.ok)throw new Error('AniList временно недоступен. Попробуй ещё раз.');return r.json();})
      .then(function(r){if(catalog.controller!==controller)return;if(r.errors||!r.data||!r.data.Page)throw new Error('Не удалось получить каталог. Попробуй ещё раз.');
        var data=r.data.Page,author=authorMode&&data.staff&&data.staff[0],connection=author&&author.staffMedia;
        var items=authorMode?(connection&&connection.nodes||[]):data.media;
        if(!Array.isArray(items))throw new Error('Не удалось получить каталог. Попробуй ещё раз.');
        var seen=new Set(catalog.items.map(function(m){return m.id;}));
        items.forEach(function(m){
          if(!m||!Number.isInteger(m.id)||!m.title||seen.has(m.id))return;
          if(author){
            if(catalog.query.country&&m.countryOfOrigin!==catalog.query.country)return;
            if(catalog.query.genre&&!(m.genres||[]).includes(catalog.query.genre))return;
            if(catalog.query.status&&m.status!==catalog.query.status)return;
            m.catalogAuthor=author.name&&author.name.full||'';
          }
          seen.add(m.id);catalog.items.push(m);arrived.add(m.id);
        });
        var pagination=authorMode?connection&&connection.pageInfo:data.pageInfo;
        catalog.page=page;catalog.more=!!(pagination&&pagination.hasNextPage)&&page<208;
      }).catch(function(e){if(catalog.controller===controller)catalog.error=e.name==='AbortError'?'Каталог не ответил вовремя. Проверь интернет и повтори.':e.message;})
      .finally(function(){
        clearTimeout(timer);
        if(catalog.controller!==controller)return;
        catalog.loading=false;
        if(state.tab!=='catalog'||state.selectedId)return;
        render();
        // Reopening a sheet or appending another page must not replay old results.
        if(!winterAppearance()||!arrived.size||catalog.detail)return;
        var order=0;
        document.querySelectorAll('.mt-catalog-grid [data-catalog-detail]').forEach(function(card){
          if(!arrived.has(Number(card.dataset.catalogDetail)))return;
          card.parentElement.style.setProperty('--arrival',Math.min(order++,5)*28+'ms');
          card.parentElement.classList.add('mt-catalog-arrival');
        });
      });
  }
  function catalogTitleMetadata(media){
    return {description:catalogDescription(media),chapters:media.chapters,volumes:media.volumes,status:media.status,
      author:media.catalogAuthor||'',year:media.startDate&&media.startDate.year,averageScore:media.averageScore};
  }
  function catalogOptions(items,value){return items.map(function(x){return '<option value="'+escapeHtml(x[0])+'"'+(x[0]===value?' selected':'')+'>'+escapeHtml(x[1])+'</option>';}).join('');}
  function renderCatalogDetails(m){
    var subtitle=m.catalogAuthor||m.title.native||m.title.romaji||'';
    if(subtitle.trim().toLowerCase()===catalogTitle(m).trim().toLowerCase())subtitle='';
    var owned=catalogMatch(m),release=CATALOG_STATUSES.find(function(x){return x[0]===m.status;});
      return '<article class="mt-catalog-detail"><div class="mt-catalog-detail-top">'+journeyCover({coverUrl:m.coverImage&&m.coverImage.large})+'<div><span class="mt-section-eyebrow">'+escapeHtml(typeById(typeFromCountryOfOrigin(m.countryOfOrigin)).label)+'</span><h1 id="catalog-detail-title">'+escapeHtml(catalogTitle(m))+'</h1>'+(subtitle?'<p>'+escapeHtml(subtitle)+'</p>':'')+'<strong>★ '+(m.averageScore==null?'Нет оценки':Number(m.averageScore)+' / 100')+' · AniList</strong>'+(owned?'<p class="mt-catalog-personal">'+catalogPersonalScore(owned)+'</p>':'')+'</div></div><div class="mt-catalog-facts"><span>'+escapeHtml(release?release[1]:'Статус неизвестен')+'</span>'+(m.chapters?'<span>Глав: '+Number(m.chapters)+'</span>':'')+(m.volumes?'<span>Томов: '+Number(m.volumes)+'</span>':'')+'</div><div class="mt-catalog-genres">'+(m.genres||[]).map(function(g){return '<span>'+escapeHtml(translateAniListGenre(g))+'</span>';}).join('')+'</div><div class="mt-catalog-add">'+(owned?'<p role="status">✓ В библиотеке · '+escapeHtml(statusById(owned.status).label)+'</p><label>Статус в библиотеке<select id="catalog-owned-status" class="mt-input">'+catalogOptions(STATUSES.map(function(s){return [s.id,s.label];}),owned.status)+'</select></label><button class="mt-primary-btn" id="catalog-open-library">'+catalogRatingAction(owned)+'</button>':'<label>Добавить со статусом<select id="catalog-add-status" class="mt-input">'+catalogOptions(STATUSES.map(function(s){return [s.id,s.label];}),catalog.addStatus)+'</select></label><label>Коллекция<select id="catalog-add-collection" class="mt-input"><option value="">Без коллекции</option>'+libraryData().collections.map(function(c){return '<option value="'+escapeHtml(c.id)+'"'+(catalog.addCollection===c.id?' selected':'')+'>'+escapeHtml(c.name)+'</option>';}).join('')+'</select></label><button class="mt-primary-btn" id="catalog-add">+ Добавить в библиотеку</button>')+'</div><h2>Об истории</h2><p class="mt-catalog-description">'+escapeHtml(catalogDescription(m)||'Описание пока отсутствует.')+'</p><a class="mt-ghost-btn" href="https://anilist.co/manga/'+m.id+'" target="_blank" rel="noopener noreferrer">Открыть на AniList ↗</a></article>';
  }
  var CATALOG_SORTS=[['POPULARITY_DESC','Популярные'],['SCORE_DESC','По рейтингу'],['TRENDING_DESC','В тренде'],['START_DATE_DESC','Сначала новые'],['CHAPTERS_DESC','По числу глав']];
  function renderCatalogToolbar(filterCount){
    var byMatch=catalog.query&&catalog.query.sort[0]==='SEARCH_MATCH';
    var sortChoices=byMatch?'<p>Результаты поиска по названию отсортированы по совпадению.</p>':
      CATALOG_SORTS.map(function(entry){
        return '<button type="button" class="mt-ghost-btn" data-catalog-sort="'+entry[0]+'" aria-pressed="'+(entry[0]===catalog.sort)+'">'+entry[1]+'</button>';
      }).join('');
    return '<header class="mt-catalog-top"><h1 class="mt-sr-only" id="catalog-title">Каталог</h1><div class="mt-catalog-tools">'+
      '<button class="mt-catalog-tool mt-catalog-exit" type="button" id="catalog-exit" aria-label="Назад">'+winterNavIcon('m12 6-6 6 6 6M6 12h14')+'</button>'+
      '<button class="mt-catalog-tool" type="button" id="catalog-search-toggle" aria-label="Поиск" aria-controls="catalog-search-form" aria-expanded="'+catalog.searchOpen+'">'+winterNavIcon('M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0zm-2 5 5 5')+'</button>'+
      '<details class="mt-catalog-sort"><summary class="mt-catalog-tool" id="catalog-sort" data-match="'+byMatch+'" aria-label="Сортировка'+(byMatch?', по совпадению':'')+'">'+(byMatch?'<span>По совпадению</span>'+titleIcon('info'):winterNavIcon('M8 20V4m-4 4 4-4 4 4m4-4v16m-4-4 4 4 4-4')+'<span>Сортировка</span>'+winterNavIcon('m6 9 6 6 6-6'))+'</summary><div class="mt-catalog-sort-menu" aria-label="Порядок показа">'+sortChoices+'</div></details>'+
      '<button type="button" class="mt-catalog-tool mt-catalog-filter-toggle" id="catalog-filter-toggle" aria-controls="catalog-filter-panel" aria-expanded="'+catalog.filtersOpen+'"><span>Фильтры</span>'+winterNavIcon('M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4')+(filterCount?'<b aria-label="Активных фильтров: '+filterCount+'">'+filterCount+'</b>':'')+'</button>'+
      '</div></header>';
  }
  function catalogPersonalScore(title){
    var score=ratedScore(title);
    return score===null?'Моя оценка: —':'Моя оценка: '+Math.round(score)+'/100';
  }
  function catalogRatingAction(title){return ratedScore(title)===null?'Оценить тайтл':'Открыть оценку';}
  function renderCatalogCard(entry,winter){
    var m=entry.media,owned=entry.owned,title=escapeHtml(catalogTitle(m));
    var type=typeById(typeFromCountryOfOrigin(m.countryOfOrigin)).label;
    var score=Number.isFinite(m.averageScore)?m.averageScore+'/100':'—';
    var scoreBadge='<span class="mt-catalog-score" aria-label="Рейтинг AniList: '+score+'">'+score+'</span>';
    var indicator=owned&&winter?'<span class="mt-catalog-owned" role="img" aria-label="В библиотеке" title="В библиотеке">'+
      winterNavIcon('M6 4h12v16l-6-4-6 4zM9 10l2 2 4-4')+'</span>':'';
    var cover=m.coverImage&&m.coverImage.large;
    var artwork=winter?(cover?'<img loading="lazy" decoding="async" alt="" src="'+attrEsc(cover)+'">':''):journeyCover({coverUrl:cover});
    return '<article class="mt-catalog-entry"><button class="mt-catalog-card" type="button" data-catalog-detail="'+m.id+'" title="'+title+'"><span class="mt-catalog-cover">'+
      artwork+indicator+(winter?scoreBadge:'')+'</span>'+
      '<span class="mt-catalog-meta"><span>'+escapeHtml(type)+'</span>'+(winter?'':scoreBadge)+'</span>'+
      '<strong>'+title+'</strong></button>'+
      (owned?'<span class="mt-catalog-personal">'+catalogPersonalScore(owned)+'</span>'+
        '<button type="button" class="mt-ghost-btn mt-catalog-rating-link" data-catalog-rating="'+attrEsc(owned.id)+'">'+catalogRatingAction(owned)+'</button>':'')+'</article>';
  }
  function renderCatalog(){
    if(!catalog.started)loadCatalog(true);
    var m=catalog.detail;
    if(m&&!winterAppearance())return '<section class="mt-catalog-page"><button class="mt-ghost-btn" id="catalog-back">← Каталог</button>'+renderCatalogDetails(m)+'</section>';
    var sheet=m?'<dialog class="mt-design-sheet mt-catalog-sheet" id="catalog-sheet" aria-labelledby="catalog-detail-title"><header><button class="mt-ghost-btn" type="button" id="catalog-back" autofocus>← Каталог</button></header>'+renderCatalogDetails(m)+'</dialog>':'';
    var filters=[['country',catalog.country,({'JP':'Манга','KR':'Манхва','CN':'Маньхуа'})[catalog.country]],['genre',catalog.genre,translateAniListGenre(catalog.genre)],['status',catalog.status,(CATALOG_STATUSES.find(function(x){return x[0]===catalog.status;})||[])[1]]].filter(function(x){return x[1];});
    var chips=filters.map(function(x){return '<button type="button" data-catalog-clear="'+x[0]+'">'+escapeHtml(x[2])+' <span aria-hidden="true">×</span><span class="mt-sr-only">Убрать фильтр</span></button>';}).join('');
    var match=catalog.items.length&&Features.mediaMatcher(state.manhwas,true);
    var visible=catalog.items.map(function(media){return {media:media,owned:match(media)};}).filter(function(entry){return !usability.hideOwned||!entry.owned;});
    var hiddenOnly=!visible.length&&catalog.items.length>0;
    var winter=winterAppearance();
    return '<section class="mt-catalog-page mt-catalog-compact" aria-labelledby="catalog-title">'+renderCatalogToolbar(filters.length+(usability.hideOwned?1:0))+
      '<form id="catalog-search-form" class="mt-catalog-controls"'+(catalog.searchOpen?'':' hidden')+'><div class="mt-catalog-search"><input id="catalog-search" class="mt-input" type="search" maxlength="200" aria-label="Название тайтла или имя автора" placeholder="Найти историю…" value="'+escapeHtml(catalog.search)+'" /><button class="mt-primary-btn" type="submit" aria-label="Найти тайтл">'+winterNavIcon('M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0zm-2 5 5 5')+'</button></div>'+
      '<div class="mt-catalog-search-tools"><label>Искать по <select id="catalog-search-field" class="mt-input">'+catalogOptions([['title','Названию'],['author','Автору']],catalog.searchField||'title')+'</select></label></div>'+
      (catalog.recent.length?'<div class="mt-catalog-recent" aria-label="Недавние поиски"><span>Недавнее:</span>'+catalog.recent.map(function(q){return '<button type="button" data-catalog-recent="'+attrEsc(q)+'">'+escapeHtml(q)+'</button>';}).join('')+'</div>':'')+'</form>'+
      '<div id="catalog-filter-panel"'+(catalog.filtersOpen?'':' hidden')+'><div class="mt-catalog-filter-heading"><strong>Фильтры</strong><button type="button" id="catalog-reset">Сбросить</button></div><div class="mt-catalog-filters"><label>Тип<select class="mt-input" id="catalog-country">'+catalogOptions([['','Все типы'],['JP','Манга'],['KR','Манхва'],['CN','Маньхуа']],catalog.country)+'</select></label><label>Жанр<select class="mt-input" id="catalog-genre">'+catalogOptions([['','Все жанры']].concat(Object.keys(ANILIST_GENRE_RU).map(function(g){return [g,ANILIST_GENRE_RU[g]];})),catalog.genre)+'</select></label><label>Статус выхода<select class="mt-input" id="catalog-status">'+catalogOptions(CATALOG_STATUSES,catalog.status)+'</select></label></div>'+
      '<label class="mt-catalog-hide"><input id="catalog-hide-owned" type="checkbox"'+(usability.hideOwned?' checked':'')+' /> Скрыть добавленные в библиотеку</label><button type="button" id="catalog-filters-done" class="mt-ghost-btn">Показать тайтлы</button></div>'+
      (chips||(!catalog.searchOpen&&catalog.query&&catalog.query.search)?'<div class="mt-catalog-chips" aria-label="Активный поиск и фильтры">'+
        (!catalog.searchOpen&&catalog.query&&catalog.query.search?'<button type="button" class="mt-catalog-query" data-catalog-clear="search">'+escapeHtml(catalog.query.search)+' <span aria-hidden="true">×</span><span class="mt-sr-only">Очистить поиск</span></button>':'')+chips+'</div>':'')+
      '<span class="mt-sr-only" role="status">'+(catalog.loading?'Загружаем…':visible.length+' показано')+'</span>'+
      '<div class="mt-catalog-grid" aria-busy="'+catalog.loading+'">'+visible.map(function(entry){return renderCatalogCard(entry,winter);}).join('')+
      (catalog.loading&&!catalog.items.length?Array.from({length:6},function(){return '<div class="mt-catalog-skeleton" aria-hidden="true"><span></span><i></i><i></i></div>';}).join(''):'')+'</div>'+
      (catalog.error?'<div class="mt-catalog-message" role="alert">'+escapeHtml(catalog.error)+'<button id="catalog-retry" class="mt-ghost-btn">Повторить</button></div>':catalog.loading?'<div class="mt-catalog-message mt-catalog-loading"><progress aria-label="Загрузка каталога"></progress><p>'+(catalog.items.length?'Загружаем следующую страницу…':'Загружаем истории…')+'</p></div>':hiddenOnly?'<div class="mt-catalog-message" role="status">Все загруженные тайтлы уже в библиотеке. Отключи «Скрыть добавленные»'+(catalog.more?' или загрузи следующую страницу.<button id="catalog-more" class="mt-ghost-btn">Ещё истории ↓</button>':'.')+'</div>':!catalog.items.length?'<div class="mt-catalog-message" role="status"><strong>Эта история пока не нашлась</strong><p>Попробуй оригинальное название или убери часть фильтров.</p></div>':catalog.more?'<button class="mt-ghost-btn" id="catalog-more">Ещё истории ↓</button>':'<p class="mt-feature-hint">'+(catalog.page>=208?'Уточни поиск или фильтры, чтобы посмотреть другие тайтлы.':'Ты посмотрел все результаты этой подборки.')+'</p>')+'<p class="mt-catalog-credit">Обложки и оценки · <a href="https://anilist.co" target="_blank" rel="noopener noreferrer">AniList ↗</a></p>'+sheet+'</section>';
  }
  async function loadSharedDesignTitle(){
    var params=new URLSearchParams(location.search),id=params.get('title'),anilist=Number(params.get('anilist'));
    if(!id)return false;
    var owned=findManhwa(id)||state.manhwas.find(function(m){return anilist>0&&m.anilistId===anilist;});
    if(owned){state.tab='library';openTitle(owned.id);return true;}
    if(!Number.isSafeInteger(anilist)||anilist<1||anilist>2147483647){
      state.error='Тайтл из ссылки доступен в библиотеке, где она была создана.';
      return false;
    }
    state.tab='catalog';
    catalog.started=true;
    catalog.loading=true;
    render();
    try{
      var response=await fetch('https://graphql.anilist.co',{
        method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},signal:AbortSignal.timeout(12000),
        body:JSON.stringify({query:'query SharedTitle($id:Int){Media(id:$id,type:MANGA){'+CATALOG_FIELDS+'}}',variables:{id:anilist}})
      });
      if(!response.ok)throw Error('AniList');
      var data=await response.json(),item=data.data&&data.data.Media;
      if(!item||!item.title||item.id!==anilist)throw Error('AniList');
      catalog.items=[item];
      if(state.tab==='catalog'&&!state.selectedId)catalog.detail=item;
    }catch(error){catalog.error='Не удалось открыть тайтл из ссылки. Попробуй найти его через каталог.';}
    finally{catalog.loading=false;if(state.tab==='catalog'&&!state.selectedId)render();}
    return true;
  }
  function closeCatalogDetails(){
    var id=catalog.detail&&catalog.detail.id;
    catalog.detail=null;
    render();
    window.scrollTo(0,catalog.scroll);
    var origin=id&&document.querySelector('[data-catalog-detail="'+id+'"]');
    var focusTarget=origin||document.getElementById('catalog-search-toggle');
    if(focusTarget)focusTarget.focus({preventScroll:true});
  }
  function addMedia(media,status,collection){
    if(!media||catalogMatch(media))return null;
    var m=newManhwa(catalogTitle(media),typeFromCountryOfOrigin(media.countryOfOrigin),media.coverImage&&media.coverImage.large);m.coverColor=/^#[0-9a-f]{6}$/i.test(media.coverImage&&media.coverImage.color||'')?media.coverImage.color.toLowerCase():'';
    m.status=STATUSES.some(function(s){return s.id===status;})?status:'plan';if(m.status==='done')m.completedAt=Date.now();
    m.anilistId=media.id;m.genres=(media.genres||[]).map(translateAniListGenre);m.altTitles={en:media.title.english||media.title.romaji||'',ja:media.countryOfOrigin==='JP'?media.title.native||'':'',ko:media.countryOfOrigin==='KR'?media.title.native||'':'',ru:''};
    m.collectionIds=collection?[collection]:[];
    m.catalogInfo=catalogTitleMetadata(media);
    state.manhwas.push(m);logActivity('add',m.id,displayTitle(m),{type:m.type});save();
    return m;
  }
  function catalogShortcuts(card){
    var media=catalog.items.find(function(item){return String(item.id)===card.dataset.catalogDetail;});
    if(!media)return;
    var owned=catalogMatch(media);
    if(owned){titleShortcuts(owned.id);return;}
    var dialog=phoneSheet(catalogTitle(media),
      '<div class="mt-quick-title">'+journeyCover({coverUrl:media.coverImage&&media.coverImage.large})+
      '<span>'+escapeHtml(typeById(typeFromCountryOfOrigin(media.countryOfOrigin)).label)+'</span><b>AniList '+(media.averageScore||'—')+'</b></div>'+
      [['plan','В планы'],['reading','В «Читаю»'],['rate','Добавить и оценить'],['detail','Подробнее']].map(function(a){
        return '<button class="mt-sheet-line" data-catalog-quick="'+a[0]+'">'+a[1]+'</button>';
      }).join(''));
    dialog.querySelectorAll('[data-catalog-quick]').forEach(function(button){
      button.onclick=function(){
        var choice=button.dataset.catalogQuick;
        dialog.close();
        if(choice==='detail'){card.click();return;}
        var title=addMedia(media,choice==='plan'?'plan':'reading','');
        if(!title)return;
        if(choice==='rate'){openTitle(title.id,'rating');window.scrollTo(0,0);}
        else {render();showToast('Добавлено · '+statusById(title.status).label);}
      };
    });
  }
  function attachCatalogHandlers(){
    if(catalog.observer){catalog.observer.disconnect();catalog.observer=null;}
    if(state.tab!=='catalog'||state.selectedId)return;
    function bind(id,event,fn){var el=document.getElementById(id);if(el)el.addEventListener(event,fn);}
    if(winterAppearance()){
      document.querySelectorAll('.mt-catalog-grid .mt-catalog-cover>img').forEach(function(img){
        if(img.complete&&!img.naturalWidth)img.remove();
        else img.addEventListener('error',function(){img.remove();},{once:true});
      });
    }
    bind('catalog-search','input',function(e){catalog.search=e.target.value;saveCatalogFilters();});
    bind('catalog-exit','click',function(){
      if(backToRoute(function(route){return route.tab!=='catalog';}))return;
      document.querySelector('[data-tab="library"]').click();
    });
    bind('catalog-search-toggle','click',function(){
      catalog.searchOpen=!catalog.searchOpen;
      if(catalog.searchOpen)catalog.filtersOpen=false;
      render();
      document.getElementById(catalog.searchOpen?'catalog-search':'catalog-search-toggle').focus({preventScroll:true});
    });
    var sortMenu=document.querySelector('.mt-catalog-sort');
    var catalogPage=sortMenu&&sortMenu.closest('.mt-catalog-compact');
    if(catalogPage){
      catalogPage.addEventListener('click',function(event){if(sortMenu.open&&!sortMenu.contains(event.target))sortMenu.open=false;});
      sortMenu.addEventListener('keydown',function(event){
        if(event.key!=='Escape'||!sortMenu.open)return;
        sortMenu.open=false;
        sortMenu.querySelector('summary').focus();
      });
    }
    document.querySelectorAll('[data-catalog-sort]').forEach(function(button){
      button.addEventListener('click',function(){
        catalog.sort=button.dataset.catalogSort;
        loadCatalog(true);
        render();
        document.getElementById('catalog-sort').focus({preventScroll:true});
      });
    });
    function toggleFilters(open){catalog.filtersOpen=open;if(open)catalog.searchOpen=false;render();document.getElementById('catalog-filter-toggle').focus({preventScroll:true});}
    bind('catalog-filter-toggle','click',function(){toggleFilters(!catalog.filtersOpen);});
    bind('catalog-search-field','change',function(e){
      catalog.searchField=e.target.value==='author'?'author':'title';
      saveCatalogFilters();
      if(catalog.search.trim())loadCatalog(true);
      render();
    });
    bind('catalog-filters-done','click',function(){toggleFilters(false);});
    bind('catalog-reset','click',function(){catalog.country='';catalog.genre='';catalog.status='';usability.hideOwned=false;saveUsability();loadCatalog(true);render();});
    document.querySelectorAll('[data-catalog-clear]').forEach(function(el){el.addEventListener('click',function(){catalog[el.getAttribute('data-catalog-clear')]='';loadCatalog(true);render();});});
    bind('catalog-search-form','submit',function(e){e.preventDefault();var q=catalog.search.trim();if(q){catalog.recent=[q].concat(catalog.recent.filter(function(x){return x.toLocaleLowerCase()!==q.toLocaleLowerCase();})).slice(0,6);}saveCatalogFilters();loadCatalog(true);render();});
    document.querySelectorAll('[data-catalog-recent]').forEach(function(el){el.addEventListener('click',function(){catalog.search=el.getAttribute('data-catalog-recent')||'';saveCatalogFilters();loadCatalog(true);render();});});
    ['country','genre','status'].forEach(function(key){bind('catalog-'+key,'change',function(e){catalog[key]=e.target.value;loadCatalog(true);render();});});
    bind('catalog-retry','click',function(){loadCatalog(false);render();});
    bind('catalog-more','click',function(){loadCatalog(false);render();});
    document.querySelectorAll('[data-catalog-detail]').forEach(function(el){bindTitleHold(el);el.addEventListener('click',function(){catalog.detail=catalog.items.find(function(m){return String(m.id)===el.getAttribute('data-catalog-detail');});catalog.scroll=window.scrollY;catalog.addStatus='plan';catalog.addCollection='';render();if(!winterAppearance())window.scrollTo(0,0);});});
    bind('catalog-back','click',closeCatalogDetails);
    bind('catalog-owned-status','change',function(e){
      var title=catalogMatch(catalog.detail),status=e.target.value;
      if(!title||title.status===status||!STATUSES.some(function(item){return item.id===status;}))return;
      title.status=status;
      if(status==='done')title.completedAt=Date.now();
      title.updatedAt=Date.now();
      logActivity('status',title.id,displayTitle(title),{status:status});
      save();
      render();
      document.getElementById('catalog-owned-status').focus({preventScroll:true});
    });
    bind('catalog-add-collection','change',function(e){catalog.addCollection=e.target.value;});
    bind('catalog-hide-owned','change',function(e){usability.hideOwned=e.target.checked;saveUsability();render();});
    bind('catalog-add-status','change',function(e){catalog.addStatus=e.target.value;});
    document.querySelectorAll('[data-catalog-rating]').forEach(function(button){button.onclick=function(){openTitle(button.dataset.catalogRating);};});
    bind('catalog-open-library','click',function(){var found=catalogMatch(catalog.detail);if(found)openTitle(found.id);});
    bind('catalog-add','click',function(){
      if(addMedia(catalog.detail,catalog.addStatus,catalog.addCollection))render();
    });
    var more=document.getElementById('catalog-more');
    if(more&&'IntersectionObserver' in window){catalog.observer=new IntersectionObserver(function(entries){if(entries.some(function(e){return e.isIntersecting;})&&!catalog.loading&&state.tab==='catalog'&&!catalog.detail){loadCatalog(false);render();}},{rootMargin:'150px'});catalog.observer.observe(more);}
  }

  /* ---------- tabbar ---------- */
  function renderTabbar() {
    var tabs = [
      ["library", "Библиотека", ICON_BOOK],
      ["catalog", "Каталог", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/></svg>'],
      ['journey', 'Прогресс', winterAppearance()?winterIcon('progress'):'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5l2.1 5.4 5.4 2.1-5.4 2.1L12 18.5l-2.1-5.4L4.5 11l5.4-2.1z"/><path d="M19 3v3M17.5 4.5h3M5 17v3M3.5 18.5h3"/></svg>'],
      ["awards", "Премия", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3h8v6a4 4 0 0 1-8 0V3Zm0 2H4v3a4 4 0 0 0 4 4m8-7h4v3a4 4 0 0 1-4 4M12 13v5m-4 3h8m-6-3h4v3h-4z"/></svg>'],
      ["profile", "Профиль", ICON_USER]
    ];
    tabs.sort(function(a,b){return uiSettings.order.indexOf(a[0])-uiSettings.order.indexOf(b[0]);});
    var inner = tabs.map(function (t) {
      var active = state.tab === t[0];
      return (
        '<button class="mt-tab-v2' + (active ? " active" : "") + '" data-tab="' + t[0] + '"' + (active ? ' aria-current="page"' : '') + '>' +
        '<span class="mt-tab-icon-wrap">' + t[2] + "</span>" +
        '<span class="mt-tab-label">' + t[1] + "</span>" +
        "</button>"
      );
    }).join("");
    return '<nav class="mt-tabbar" aria-label="Основная навигация"><div class="mt-nav-brand"><img src="icons/mark.svg" alt=""/><strong>AM TRACKER</strong><span>Личный дневник чтения</span></div><div class="mt-tabbar-inner">' + inner + '</div><div class="mt-nav-note">Хорошие истории<br>заслуживают места.</div></nav>';
  }

  /* Daily navigation and compact controls. */
  var usability={list:false,hideOwned:false,journey:'achievements',detailSection:'rating',infoEditingId:null,returnScroll:0,quickId:null,suppressClick:false};
  var leaveAction=null,leavingProfile=false;
  function saveUsability(){
    try{appLocalStorage().setItem('mt-usability-v1',JSON.stringify({list:usability.list,hideOwned:usability.hideOwned,journey:state.journeyUI.section}));}catch(e){}
  }
  function loadUsability(){
    try{var p=JSON.parse(appLocalStorage().getItem('mt-usability-v1')||'{}');usability.list=!!p.list;usability.hideOwned=!!p.hideOwned;if(['goals','achievements','halloween','archive'].includes(p.journey))state.journeyUI.section=p.journey;}catch(e){}
  }
  function profileIsDirty(){function normal(p){var v=sanitizeProfile(p);v.style=Features.cleanStyle(v.style);v.library=cleanLibraryData(v.library);v.outfits=v.outfits||[];return JSON.stringify([v.n,v.b,v.a,v.style,v.library,v.outfits,v.journey||null]);}return !!(state.profileEdit&&state.profileDraft&&normal(state.profileDraft)!==normal(state.profile));}
  function showToast(message){
    var el=document.getElementById('usability-toast');if(!el)return;el.textContent=message;el.hidden=false;
    setTimeout(function(){if(el.isConnected)el.hidden=true;},2600);
  }
  function confirmDiscardTitleDraft(){
    var hasDraft=state.pendingTitleDraft.trim()||state.pendingCoverDraft.trim()||state.pendingGenresDraft.length||state.pendingAltTitlesDraft;
    return !hasDraft||window.confirm('Закрыть форму добавления? Введённые данные будут удалены.');
  }
  function activateDesignSheets(){
    [['catalog-sheet','catalog-back'],['winter-day-sheet','winter-day-close']].forEach(function(ids){
      var sheet=document.getElementById(ids[0]),close=document.getElementById(ids[1]);
      if(!sheet||!close)return;
      var done=sheet.querySelector('[data-winter-day-done]');if(done)done.addEventListener('click',function(){close.click();});
      sheet.addEventListener('cancel',function(event){
        event.preventDefault();
        close.click();
      });
      sheet.addEventListener('click',function(event){
        if(event.target!==sheet)return;
        var box=sheet.getBoundingClientRect();
        if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)close.click();
      });
      if(!sheet.open)sheet.showModal();
    });
  }
  function renderUsabilityDialogs(){
    return '<div id="usability-toast" class="mt-toast" role="status" hidden></div><dialog id="profile-leave-dialog" class="mt-action-sheet" aria-labelledby="leave-heading"><span class="mt-section-eyebrow">ТВОИ ИЗМЕНЕНИЯ</span><h2 id="leave-heading">Сохранить перед выходом?</h2><p>Изменения профиля ещё не сохранены.</p><button id="leave-save" class="mt-primary-btn">Сохранить и выйти</button><button id="leave-stay" class="mt-ghost-btn">Продолжить редактирование</button><button id="leave-discard" class="mt-ghost-btn">Отменить изменения</button></dialog>';
  }
  function selectDetailSection(section){
    usability.detailSection=section;
    var app=document.getElementById('app'),shell=app.querySelector('.mt-shell[data-view="title"]');
    if(shell&&winterAppearance()){
      shell.dataset.titleView=section;
      var back=document.getElementById('back-btn');
      var label=section!=='rating'?'К оценке':state.tab==='catalog'?'Каталог':state.tab==='profile'?'Профиль':'Библиотека';
      back.setAttribute('aria-label',label);
      back.querySelector('span').textContent=label;
    }
    app.querySelectorAll('[data-detail-panel]').forEach(function(el){el.hidden=el.dataset.detailPanel!==section;});
    app.querySelectorAll('[data-detail-section]').forEach(function(el){el.setAttribute('aria-pressed',String(el.dataset.detailSection===section));});
  }
  function phoneSheet(title,content){
    var dialog=document.createElement('dialog');
    dialog.className='mt-phone-sheet';
    dialog.setAttribute('aria-labelledby','phone-sheet-title');
    dialog.innerHTML='<header><h2 id="phone-sheet-title">'+escapeHtml(title)+'</h2><button aria-label="Закрыть" type="button">×</button></header>'+content;
    dialog.querySelector('header button').onclick=function(){dialog.close();};
    // A held touch may synthesize a click on the newly opened sheet at release.
    var pressedInside=false;
    dialog.addEventListener('pointerdown',function(){pressedInside=true;},true);
    dialog.addEventListener('click',function(e){
      if(e.detail&&!pressedInside){e.preventDefault();e.stopImmediatePropagation();}
    },true);
    dialog.onclose=function(){dialog.remove();};
    dialog.addEventListener('click',function(e){
      if(e.target===dialog&&e.clientY<dialog.getBoundingClientRect().top)dialog.close();
    });
    document.getElementById('app').appendChild(dialog);
    dialog.showModal();
    return dialog;
  }
  function changeTitleStatus(m,status){
    if(!m||m.status===status)return;
    m.status=status;
    if(status==='done')m.completedAt=Date.now();
    save();
    logActivity('status',m.id,displayTitle(m),{status:status});
  }
  function removeLibraryTitle(id){
    var deletedTitle=findManhwa(id);
    if(!deletedTitle||!moveToTrash([id])){render();return;}
    cancelRerating(id);
    purgeAwardReferences(id);
    state.manhwas=state.manhwas.filter(function(m){return m.id!==id;});
    if(state.selectedId===id)state.selectedId=null;
    state.confirmDeleteId=null;
    save();
    logActivity('delete',id,displayTitle(deletedTitle),null);
    render();
  }
  function titleShortcuts(id){
    var m=findManhwa(id);
    if(!m||(state.tab==='library'&&libraryUI.bulk))return;
    var current=ratedScore(m),draft=state.ratingDrafts[id];
    var actions=[['rating','star',draft?'Продолжить переоценку':current===null?'Оценить':'Изменить оценку']];
    if(current!==null&&!draft)actions.push(['rerate','swap','Оценить заново']);
    actions.push(['favorite','gift',m.favorite?'Убрать из избранного':'В избранное'],['edit','book','Редактировать тайтл']);
    var collections=libraryData().collections;
    var dialog=phoneSheet(displayTitle(m),
      '<div class="mt-quick-title">'+journeyCover(m)+'<span>'+escapeHtml(typeById(m.type||'manhwa').label)+'</span><b>'+(current===null?'Без оценки':'★ '+Math.round(current)+'/100')+'</b></div>'+
      '<div class="mt-quick-status">'+STATUSES.map(function(s){
        return '<button data-quick-status="'+s.id+'" aria-pressed="'+(s.id===m.status)+'">'+escapeHtml(s.label)+'</button>';
      }).join('')+'</div>'+
      actions.map(function(a){return '<button class="mt-sheet-line" data-shortcut="'+a[0]+'">'+(a[0]==='favorite'?winterNavIcon('M12 21 3 12C-2 5 7 0 12 7c5-7 14-2 9 5Z'):winterIcon(a[1]))+a[2]+'</button>';}).join('')+
      '<details><summary>Коллекции</summary>'+collections.map(function(c,i){
        return '<label><input type="checkbox" data-quick-collection="'+i+'"'+((m.collectionIds||[]).includes(c.id)?' checked':'')+'>'+escapeHtml(c.name)+'</label>';
      }).join('')+(collections.length?'':'<p>Создай коллекцию в меню библиотеки.</p>')+'</details>'+
      '<button class="mt-sheet-line" data-shortcut="delete">Удалить из библиотеки</button>');
    dialog.querySelectorAll('[data-quick-status]').forEach(function(btn){
      btn.onclick=function(){dialog.close();changeTitleStatus(m,btn.dataset.quickStatus);render();};
    });
    dialog.querySelectorAll('[data-quick-collection]').forEach(function(input){
      input.onchange=function(){
        var values=new Set(m.collectionIds||[]),key=collections[input.dataset.quickCollection].id;
        if(input.checked)values.add(key);else values.delete(key);
        m.collectionIds=Array.from(values);
        save();
        dialog.addEventListener('close',render,{once:true});
      };
    });
    dialog.querySelectorAll('[data-shortcut]').forEach(function(btn){
      btn.onclick=function(){
        var action=btn.dataset.shortcut;
        if(action==='delete'&&!uiSettings.skipTrashPrompt&&!window.confirm('Переместить «'+displayTitle(m)+'» в корзину?'))return;
        dialog.removeEventListener('close',render);
        dialog.close();
        if(action==='delete')return removeLibraryTitle(id);
        if(action==='favorite'){m.favorite=!m.favorite;m.updatedAt=Date.now();save();render();return;}
        openTitle(id,action==='edit'?'info':'rating');
        var target=document.getElementById(action==='edit'?'info-edit-toggle':action==='rerate'?'rerate-btn':'unlock-rating-btn');
        if(target)target.click();
        var field=document.querySelector(action==='edit'?'.mt-info-edit-toolbar':'.mt-crit-row');
        if(field)field.scrollIntoView({block:'start'});
      };
    });
  }
  function bindTitleHold(el){
    var hold=uiSettings.holdMode||'menu';
    if(hold==='off')return;
    var timer,x,y,held=false;
    el.addEventListener('keydown',function(e){
      if(e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10')){e.preventDefault();held=false;show();}
    });
    function cancel(){clearTimeout(timer);}
    function show(){
      cancel();
      if(held||!el.isConnected||(state.tab==='library'&&libraryUI.bulk))return;
      held=true;
      if(el.dataset.catalogDetail)catalogShortcuts(el);
      else if(hold==='rate'){
        openTitle(el.dataset.openId,'rating');
        document.getElementById('unlock-rating-btn')?.click();
      }
      else titleShortcuts(el.dataset.openId);
    }
    el.addEventListener('pointerdown',function(e){
      cancel();
      held=false;
      if(!e.isPrimary||e.button!==0)return;
      x=e.clientX;y=e.clientY;
      timer=setTimeout(show,500);
    });
    el.addEventListener('pointermove',function(e){if(Math.hypot(e.clientX-x,e.clientY-y)>10)cancel();});
    ['pointerup','pointercancel','pointerleave'].forEach(function(event){el.addEventListener(event,cancel);});
    el.addEventListener('contextmenu',function(e){e.preventDefault();show();});
    el.addEventListener('click',function(e){
      if(held&&e.detail){e.preventDefault();e.stopImmediatePropagation();}
      held=false;
    },true);
  }
  function attachUsability(selected){
    var app=document.getElementById('app');
    bindProfileStats(app);
    if(selected)selectDetailSection(usability.detailSection);
    app.querySelectorAll('[data-month-rating]').forEach(function(button){
      button.onclick=function(){
        var title=findManhwa(button.dataset.monthRating);
        if(!title)return;
        var chapter=button.dataset.monthChapter;
        if(chapter)Object.assign(journalSettings(title),{query:chapter,run:Number(button.dataset.monthRun),entriesOpen:true,mapOpen:false,tag:'',quickOnly:false});
        openTitle(title.id,chapter?'journal':'rating');
      };
    });
    var reviewPanel=document.getElementById('profile-review-list');
    if(reviewPanel){
      reviewPanel.addEventListener('toggle',function(){if(reviewPanel.isConnected)reviewsExpanded=reviewPanel.open;});
      var reviewInput=document.getElementById('profile-review-search');
      reviewInput.oninput=function(){
        reviewSearch=reviewInput.value;
        document.getElementById('profile-review-results').innerHTML=reviewResults(profileReviews());
      };
      reviewPanel.closest('.mt-profile-reviews').onclick=function(event){
        var action=event.target.closest('[data-profile-review]');
        if(!action)return;
        openTitle(action.dataset.profileReview);
        var review=app.querySelector('.mt-rating-review-field');
        if(review){review.tabIndex=-1;review.focus({preventScroll:true});review.scrollIntoView({block:'center'});}
      };
    }
    var infoEditToggle=document.getElementById('info-edit-toggle');
    if(infoEditToggle)infoEditToggle.onclick=function(){
      usability.infoEditingId=usability.infoEditingId===selected.id?null:selected.id;
      render();
      var next=document.getElementById('info-edit-toggle');
      if(next)next.focus({preventScroll:true});
    };
    var libraryReturn=document.getElementById('journal-library-return');
    if(libraryReturn)libraryReturn.onclick=function(){goBack(true);};
    if(selected){
      function openJournal(view){
        var settings=journalSettings(selected);
        if(view){settings.entriesOpen=view==='notes';settings.mapOpen=view==='map';}
        selectDetailSection('journal');
        render();
        window.scrollTo(0,0);
        document.getElementById('journal-quick').focus({preventScroll:true});
      }
      app.querySelectorAll('[data-title-journal-view]').forEach(function(button){
        button.onclick=function(){openJournal(button.dataset.titleJournalView);};
      });
      var favorite=app.querySelector('[data-title-favorite]');
      if(favorite)favorite.onclick=function(){
        var title=findManhwa(selected.id);
        title.favorite=title.favorite!==true;
        title.updatedAt=Date.now();
        save();
        favorite.setAttribute('aria-pressed',String(title.favorite));
      };
      var csv=app.querySelector('[data-title-csv]');
      if(csv)csv.onclick=function(){downloadChapterCsv(selected);};
      var share=app.querySelector('[data-title-share]');
      if(share)share.onclick=function(){shareDesignTitle(selected);};
      var spoilers=app.querySelector('[data-title-spoilers]');
      if(spoilers)spoilers.onclick=function(){
        uiSettings.hideSpoilers=!uiSettings.hideSpoilers;
        persistKey(UI_SETTINGS_KEY,uiSettings).catch(function(){});
        render();
        document.querySelector('.mt-title-actions-menu summary').focus({preventScroll:true});
      };
    }
    app.querySelectorAll('[data-detail-section]').forEach(function(el){el.onclick=function(){
      var menu=app.querySelector('.mt-title-actions-menu[open]');
      if(menu)menu.open=false;
      selectDetailSection(el.dataset.detailSection);
    };});
    app.querySelectorAll('[data-journal-jump]').forEach(function(el){el.addEventListener('click',function(){selectDetailSection('journal');},true);});
    var layout=document.getElementById('library-layout');if(layout)layout.onclick=function(){usability.list=!usability.list;saveUsability();render();document.getElementById('library-layout')?.focus({preventScroll:true});};
    app.querySelectorAll('[data-style-value]').forEach(function(el){el.onclick=function(){var select=app.querySelector('[data-profile-style="'+el.dataset.styleKind+'"]');select.value=el.dataset.styleValue;select.dispatchEvent(new Event('change',{bubbles:true}));};});
    var leave=document.getElementById('profile-leave-dialog');
    if(leave){
      document.getElementById('leave-stay').onclick=function(){leaveAction=null;leave.close();};
      document.getElementById('leave-discard').onclick=function(){var action=leaveAction;leaveAction=null;leavingProfile=true;state.profileEdit=false;state.profileDraft=null;leave.close();if(action)action();else render();leavingProfile=false;};
      document.getElementById('leave-save').onclick=async function(){var action=leaveAction;leave.close();if(await usability.saveEditor()){leaveAction=null;leavingProfile=true;if(action)action();leavingProfile=false;}};
      leave.addEventListener('cancel',function(){leaveAction=null;});
      leave.addEventListener('click',function(e){if(e.target===leave){leaveAction=null;leave.close();}});
    }
    // Install one delegated guard; its listener reads current state after each render.
    if(!app._profileGuard){
      app._profileGuard=true;
      app.addEventListener('click',function(e){
        var target=e.target.closest('[data-tab],#prof-cancel,#prof-back,#account-settings-back,#season-settings-open,#open-changelog');
        if(!target||leavingProfile||!profileIsDirty())return;
        e.preventDefault();e.stopImmediatePropagation();leaveAction=function(){target.click();};
        document.getElementById('profile-leave-dialog').showModal();
      },true);
    }
  }


  var testPanelOpen=false, testPanelTab='time', testPanelMessage='', testDrawFocus='';
  var TEST_READY_KEY='mt-test-profile-ready';
  var TEST_ENTRY_KEY='am-tracker:test-profile:entry';
  var TEST_TABS=[['time','Время'],['resources','Ресурсы'],['scenarios','Сценарии']];
  function testDates(){
    var winter=Features.winterWindow(0),finale=Features.winterFinalWindow(0),halloween=Features.halloweenWindow(0);
    return [
      ['winter-begin','Старт адвента',winter.start],
      ['winter-last','Последний подарок',winter.end-60000],
      ['final-begin','Открытие витрины',finale.start],
      ['final-last','Минута до закрытия',finale.end-60000],
      ['exchange','Начало обмена',finale.end],
      ['halloween-last','Финал Хэллоуина',halloween.end-60000],
      ['halloween-archive','Хэллоуин в архиве',halloween.end]
    ];
  }
  function testDateInput(ts){
    var d=new Date(ts);
    return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())+'T'+pad2(d.getHours())+':'+pad2(d.getMinutes());
  }
  function renderTestProfileEntry(){
    var label=testProfile?'В основной профиль':'Войти в тестовый профиль';
    return '<section class="mt-settings-card mt-profile-switcher"><h2>Профили</h2><p>'+
      (testProfile?'Сейчас открыт тестовый профиль. При выходе потребуется снова ввести пароль.':'Для тестов есть отдельный логин. Основной профиль и тестовые данные сохраняются отдельно.')+
      '</p><button type="button" class="mt-ghost-btn mt-test-entry" data-test-switch="'+(testProfile?'main':'test')+'"><span>'+
      winterIcon('settings')+'<strong>'+label+'</strong></span><span aria-hidden="true">→</span></button></section>';
  }
  function renderTestProfileBar(){
    if(!testProfile)return '';
    return '<aside class="mt-test-bar" aria-label="Тестовый профиль"><button type="button" data-test-open>'+winterIcon('settings')+'<span>Тестовый профиль · открыть панель</span></button></aside>';
  }
  function testAction(value,label,body){
    return '<button type="button" class="mt-test-preset" data-test-action="'+value+'"><strong>'+label+'</strong><small>'+body+'</small></button>';
  }
  function renderTestProfilePanel(){
    if(!testProfile||!testPanelOpen)return '';
    var now=Date.now(),date=new Date(now),winter=Features.winterWindow(now),finale=Features.winterFinalWindow(now);
    var phase=winter.upcoming?'До начала зимы':finale.active?'Новогодняя витрина':winter.active?'Адвент идёт':finale.ended?'Зима в архиве':'Зима завершилась';
    var count=Features.shopItems.filter(function(item){return ownsStyle(item.id);}).length;
    var content;
    if(testPanelTab==='time'){
      content='<h3>Дата и время</h3><p>Часы приложения идут от выбранного момента. Менять дату устройства не нужно.</p>'+
        '<form id="mt-test-clock"><label for="mt-test-date">Местное время</label><div><input required class="mt-input" id="mt-test-date" type="datetime-local" min="2000-01-01T00:00" max="2099-12-31T23:59" value="'+testDateInput(now)+'"><button class="mt-primary-btn">Применить</button></div></form>'+
        '<div class="mt-test-actions"><button type="button" class="mt-ghost-btn" data-test-action="day-back">−1 день</button><button type="button" class="mt-ghost-btn" data-test-action="day-next">+1 день</button><button type="button" class="mt-ghost-btn" data-test-action="clock-real">Реальное время</button></div>'+
        '<h3>Даты событий</h3><div class="mt-test-grid">'+testDates().map(function(item){
          return testAction(item[0],item[1],new Date(item[2]).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}));
        }).join('')+'</div>';
    }else if(testPanelTab==='resources'){
      content='<h3>Баланс и коллекция</h3><p>Чтобы проверить покупку, сначала освободи коллекцию. Чтобы сравнить внешний вид украшений, выдай все предметы.</p>'+
        '<div class="mt-test-grid">'+testAction('restock','Пополнить баланс','50 000 XP, 100 000 монет и 10 000 снежинок')+
        testAction('owned','Выдать всё','Все темы, рамки и значки, включая награды')+
        testAction('empty-shop','Пустая коллекция','Сброс покупок, корзины и надетых украшений')+
        testAction('low-funds','0 монет и снежинок','Проверка покупки с недостаточным балансом')+'</div>'+
        '<div class="mt-test-actions"><button type="button" class="mt-ghost-btn" data-test-destination="wardrobe">Открыть коллекцию →</button></div>';
    }else{
      content='<h3>Подготовить данные</h3><p>Сценарии меняют только данные этого тестового профиля.</p><div class="mt-test-grid">'+
        testAction('fresh-advent','Адвент заново','1 декабря. Подарки и зимние награды ещё впереди')+
        testAction('ready-exchange','Готов к обмену','4 января. 600 снежинок для проверки награды и банка')+
        testAction('library-demo','Демо-библиотека','Примеры статусов, оценок, глав и кандидатов премии')+
        testAction('library-empty','Пустая библиотека','Убирает тайтлы, черновики и итоги премии')+'</div>'+
        '<h3>Открыть экран</h3><div class="mt-test-actions">'+
        [['library','Библиотека'],['diary','Дневник'],['awards','Премия'],['shop','Магазин'],['catalog','Каталог'],['achievements','Достижения'],['updates','Журнал обновлений'],['winter','Зима'],['halloween','Хэллоуин'],['archive','Архив']].map(function(pair){
          return '<button type="button" class="mt-ghost-btn" data-test-destination="'+pair[0]+'">'+pair[1]+'</button>';
        }).join('')+'</div>';
    }
    return '<dialog id="mt-test-panel" aria-labelledby="mt-test-heading"><header><span class="mt-test-label"><i></i> Локальный профиль</span><button type="button" id="mt-test-close" aria-label="Закрыть панель">×</button>'+
      '<h2 id="mt-test-heading">Панель тестирования</h2><p>'+escapeHtml(date.toLocaleString('ru-RU',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))+
      ' · '+phase+' · '+(testProfile.hasClock()?'Тестовое время':'Реальное время')+'</p></header>'+
      '<dl class="mt-test-metrics"><div><dt>Монеты</dt><dd>'+shopBalance().toLocaleString('ru-RU')+'</dd></div><div><dt>Снежинки</dt><dd>'+state.winter.flakes.toLocaleString('ru-RU')+
      '</dd></div><div><dt>XP</dt><dd>'+state.totalXp.toLocaleString('ru-RU')+'</dd></div><div><dt>Украшения</dt><dd>'+count+'/'+Features.shopItems.length+'</dd></div></dl>'+
      '<nav aria-label="Разделы панели">'+TEST_TABS.map(function(tab){return '<button type="button" data-test-tab="'+tab[0]+'" aria-pressed="'+(testPanelTab===tab[0])+'">'+tab[1]+'</button>';}).join('')+'</nav>'+
      '<section class="mt-test-content"><p class="mt-test-result" role="status">'+escapeHtml(testPanelMessage)+'</p>'+content+'</section>'+
      '<footer><small>Данные тестового профиля хранятся на устройстве</small></footer></dialog>';
  }
  function restockTestProfile(){
    state.totalXp=50000;
    state.winter.coins=100000+testShopCost()-state.totalXp;
    state.winter.flakes=10000;
  }
  function testShopCost(){
    return Object.keys(state.shop).reduce(function(total,id){return total+Features.shopItem(id).price;},0);
  }
  function unlockTestStyles(){
    var time=Date.now();
    Features.shopItems.forEach(function(item){
      if(isShopProduct(item))state.shop[item.id]=time;
      else if(item.eventOnly&&!/^(advent_|winter-shop$)/.test(item.eventOnly))state.unlockedAchievements[item.eventOnly]=time;
      else if(!state.winter.owned.includes(item.id))state.winter.owned.push(item.id);
    });
    state.shopCart=[];
  }
  function clearTestStyles(){
    state.shop={};state.shopCart=[];state.winter.owned=[];
    state.winter.purchases={};
    Features.shopItems.forEach(function(item){if(item.eventOnly)delete state.unlockedAchievements[item.eventOnly];});
    state.profile.style=Features.cleanStyle(null);
    state.profile.outfits=[];
  }
  function setTestLibrary(demo){
    var now=new Date(),date=new Date(now.getFullYear(),now.getMonth()-1,15,12).getTime();
    var samples=[
      ['Северный ветер','reading','manhwa','Фэнтези',8,'assets/shop/theme-forest.webp'],
      ['Ночные страницы','done','manga','Мистика',9,'assets/shop/celestial-library.webp'],
      ['Сад на облаках','plan','manhua','Приключения',null,'assets/shop/theme-freefall.webp'],
      ['Забытый вокзал','dropped','manhwa','Драма',5]
    ];
    state.manhwas=demo?samples.map(function(sample,i){
      var title=newManhwa(sample[0],sample[2],sample[5]);
      title.status=sample[1];title.genres=[sample[3]];title.createdAt=date;title.rated=sample[4]!==null;
      title.criteria.forEach(function(criterion,j){criterion.score=title.rated?Math.min(10,sample[4]+j%2):null;});
      if(title.rated)title.lastRatedAt=date+i*3600000;
      if(title.status==='done')title.completedAt=date+86400000;
      if(i===0){
        title.catalogInfo={chapters:80,author:'Автор тестового тайтла',averageScore:85};
        title.reading={chapter:5,url:'',updatedAt:Date.now()};
        title.journal=[6.5,8,7.5,9,10].map(function(score,j){return {id:uid(),chapter:j+1,rating:score,ts:date+j*3600000,text:['Начало истории','Раскрытие прошлого ГГ','Ничего не произошло','Сильная концовка','Поворот сюжета'][j],spoiler:j===4};});
      }
      return title;
    }):[];
    state.awardWinners={};state.awardCandidates={};state.awardEditUsed={};state.awardsMonth=null;
    statsPeriod='all';
    state.activityLog=[];state.ratingDrafts={};state.recentOpened={};chapterDrafts={};
    state.profile.library={};state.profile.journey={};
    state.searchQuery='';state.filterStatus='all';state.selectedId=null;
    saveRatingDrafts();saveRecentOpened();persistChapterDrafts();
  }
  function saveTestProfileData(){
    var fields=[
      [STORAGE_KEY,state.manhwas],[XP_STORAGE_KEY,state.totalXp],[WINTER_STORAGE_KEY,state.winter],
      [ACHIEVEMENTS_STORAGE_KEY,state.unlockedAchievements],[SHOP_STORAGE_KEY,state.shop],[SHOP_CART_STORAGE_KEY,state.shopCart],
      [PROFILE_STORAGE_KEY,state.profile],[AWARDS_STORAGE_KEY,state.awardWinners],[AWARD_CANDIDATES_STORAGE_KEY,state.awardCandidates],
      [AWARD_EDIT_USED_STORAGE_KEY,state.awardEditUsed],[ACTIVITY_LOG_STORAGE_KEY,state.activityLog],[UI_SETTINGS_KEY,uiSettings]
    ];
    return Promise.all(fields.map(function(field){return persistKey(field[0],field[1]);}));
  }
  async function initTestProfile(){
    if(!testProfile||await readKey(TEST_READY_KEY))return;
    state.profile=sanitizeProfile({n:'Тестовый читатель',b:'Профиль для проверки AM Tracker'});
    restockTestProfile();unlockTestStyles();
    state.winter.coins+=testShopCost();
    setTestLibrary(true);uiSettings.giftStartup=false;uiSettings.giftReminder=false;
    await saveTestProfileData();
    await persistKey(TEST_READY_KEY,true);
  }
  function resetTestWinter(){
    Features.winterQuests.forEach(function(quest){delete state.unlockedAchievements[quest.id];});
    var retained=state.winter.owned.filter(function(id){var item=Features.shopItem(id);return item&&!isWinterDecoration(item);});
    state.winter=sanitizeImportedWinter({coins:state.winter.coins,flakes:100,freezes:2,owned:retained});
    state.activityLog=state.activityLog.filter(function(entry){return entry.ts<Features.winterWindow(0).start;});
    try{testProfile.storage.removeItem(WINTER_LATER_KEY);}catch(e){}
    winterEntryPromptShown='';
  }
  function routeTestProfile(destination){
    var now=Date.now();
    testPanelOpen=false;state.selectedId=null;state.showChangelog=false;state.accountSettings=false;state.shopOpen=false;
    state.shopPreview=null;state.shopSet=null;state.shopCartOpen=false;state.profileEdit=false;state.profileDraft=null;
    winterSubview='';winterDay=0;
    state.tab=destination;state.journeyUI.archiveEvent=null;
    if(destination==='diary'){
      state.tab='library';
      var title=state.manhwas.find(function(item){return item.journal&&item.journal.length;})||state.manhwas[0];
      if(title){openTitle(title.id,'journal');return;}
    }
    if(destination==='shop'||destination==='wardrobe'){
      state.tab='profile';state.shopOpen=true;state.shopCategory='all';state.shopRarity='all';state.shopQuery='';
      state.shopAvailability=destination==='wardrobe'?'owned':'all';
    }
    if(destination==='updates'){state.tab='profile';state.showChangelog=true;}
    if(['winter','halloween','archive','achievements'].includes(destination)){
      state.tab='journey';state.journeyUI.section=destination;
      var ended=destination==='winter'?Features.winterFinalWindow(now).ended:destination==='halloween'&&now>=Features.halloweenWindow(now).end;
      if(ended){state.journeyUI.section='archive';state.journeyUI.archiveEvent=destination;}
    }
    if(destination==='awards'){state.awardsView='month';state.awardsMonth=null;}
    render();window.scrollTo(0,0);
  }
  function applyTestProfileClock(time){
    testProfile.setClock(time);testPanelMessage='Дата и время изменены.';render();
  }
  async function applyTestProfileAction(action){
    var date=testDates().find(function(item){return item[0]===action;});
    if(date)return applyTestProfileClock(date[2]);
    if(action==='clock-real')return applyTestProfileClock(null);
    if(action==='day-back'||action==='day-next'){
      var day=new Date();
      day.setDate(day.getDate()+(action==='day-next'?1:-1));
      return applyTestProfileClock(day.getTime());
    }
    if(action==='fresh-advent'||action==='ready-exchange'){
      if(!window.confirm('Начать заново зимний прогресс тестового профиля?'))return;
      resetTestWinter();
      if(action==='fresh-advent')testProfile.setClock(Features.winterWindow(0).start);
      else{testProfile.setClock(Features.winterFinalWindow(0).end);state.winter.flakes=600;}
    }else if(action==='library-demo'||action==='library-empty'){
      if(!window.confirm('Заменить библиотеку, черновики и историю премии тестового профиля?'))return;
      setTestLibrary(action==='library-demo');
    }else if(action==='restock')restockTestProfile();
    else if(action==='owned'){
      var balance=shopBalance();unlockTestStyles();
      state.winter.coins=Math.max(0,balance+testShopCost()-state.totalXp);
    }else if(action==='empty-shop'){
      if(!window.confirm('Очистить покупки и украшения тестового профиля?'))return;
      clearTestStyles();
    }else if(action==='low-funds'){
      state.totalXp=0;state.winter.coins=testShopCost();state.winter.flakes=0;
    }
    testPanelMessage='Применено к тестовому профилю.';
    try{await saveTestProfileData();}catch(e){testPanelMessage='Изменения применены, но не удалось сохранить их на устройстве.';}
    render();
  }
  async function switchTestProfile(button){
    if((profileIsDirty()||state.addingManhwa)&&!window.confirm('Сменить профиль? Несохранённые изменения формы будут сброшены.'))return;
    button.disabled=true;
    await Promise.all(Object.keys(storageWrites).map(function(key){return storageWrites[key].catch(function(){});}));
    if(Object.keys(failedWrites).length||chapterDraftSaveFailed){
      button.disabled=false;
      window.alert('Сначала повтори сохранение. В этом профиле есть несохранённые данные.');
      return;
    }
    var url=new URL(window.location.href);
    url.hash='';
    if(button.dataset.testSwitch==='test'){
      try{window.sessionStorage.setItem(TEST_ENTRY_KEY,'1');}
      catch(error){button.disabled=false;window.alert('Браузер не разрешил начать вход в тестовый профиль.');return;}
      url.search='?test-profile=1';
      window.location.assign(url.href);
      return;
    }
    try{await window.AMTestProfileAuth.signOut();}
    catch(error){
      button.disabled=false;
      window.alert('Не удалось выйти из тестового профиля. Повтори попытку.');
      return;
    }
    url.search='?settings=1';
    window.location.replace(url.href);
  }
  function attachTestProfileHandlers(){
    document.querySelectorAll('[data-test-switch]').forEach(function(button){
      button.onclick=function(){switchTestProfile(button);};
    });
    if(!testProfile)return;
    document.querySelectorAll('[data-test-open]').forEach(function(button){
      button.onclick=function(){testPanelOpen=true;testPanelMessage='';render();};
    });
    var dialog=document.getElementById('mt-test-panel');
    if(!dialog)return;
    dialog.addEventListener('close',function(){
      if(!dialog.isConnected)return;
      testPanelOpen=false;dialog.remove();
      var trigger=document.querySelector('[data-test-open]');
      if(trigger)trigger.focus({preventScroll:true});
    });
    dialog.querySelector('#mt-test-close').onclick=function(){dialog.close();};
    dialog.querySelectorAll('[data-test-tab]').forEach(function(button){
      button.onclick=function(){testPanelTab=button.dataset.testTab;testPanelMessage='';testDrawFocus='[data-test-tab="'+testPanelTab+'"]';render();};
    });
    dialog.querySelectorAll('[data-test-action]').forEach(function(button){
      button.onclick=function(){testDrawFocus='[data-test-action="'+button.dataset.testAction+'"]';applyTestProfileAction(button.dataset.testAction);};
    });
    dialog.querySelectorAll('[data-test-destination]').forEach(function(button){
      button.onclick=function(){routeTestProfile(button.dataset.testDestination);};
    });
    var clockForm=dialog.querySelector('#mt-test-clock');
    if(clockForm)clockForm.onsubmit=function(event){
      event.preventDefault();
      var time=new Date(dialog.querySelector('#mt-test-date').value).getTime();
      if(!Number.isFinite(time))return;
      testDrawFocus='#mt-test-date';applyTestProfileClock(time);
    };
    dialog.showModal();
    var focus=testDrawFocus&&dialog.querySelector(testDrawFocus);
    testDrawFocus='';
    if(focus)focus.focus({preventScroll:true});
  }

  /* ---------- main render ---------- */
  function syncWinterAtmosphere(){
    var winterSkin=document.documentElement.classList.contains('mt-winter-site');
    var motionAllowed=uiSettings.eventEffects!==false&&!uiSettings.reduceMotion&&!(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    var layer=document.getElementById('mt-winter-snow');
    if(!winterSkin||!motionAllowed||uiSettings.hideSnow){if(layer)layer.remove();return;}
    var count=window.innerWidth<=600?12:20;
    if(layer&&layer.childElementCount===count)return;
    if(layer)layer.remove();
    layer=document.createElement('div');layer.id='mt-winter-snow';layer.setAttribute('aria-hidden','true');
    for(var i=0;i<count;i++){
      var flake=document.createElement('i'),size=2+Math.random()*3,duration=13+Math.random()*15;
      flake.style.cssText='left:'+Math.random()*100+'%;--flake-size:'+size+'px;--flake-opacity:'+(.22+Math.random()*.48)+';--flake-duration:'+duration+'s;--flake-delay:'+(-Math.random()*duration)+'s;--flake-drift:'+(-35+Math.random()*70)+'px';
      layer.appendChild(flake);
    }
    document.body.appendChild(layer);
  }

  if(window.matchMedia){
    ['(max-width: 600px)','(prefers-reduced-motion: reduce)'].forEach(function(query){
      window.matchMedia(query).addEventListener?.('change',syncWinterAtmosphere);
    });
  }

  var navigationEntry = null;
  function navigationRoute(){
    var journey=state.tab==='journey';
    return {
      tab:state.tab,
      section:journey?state.journeyUI.section:'',
      archive:journey?state.journeyUI.archiveEvent:null,
      winter:journey&&(state.journeyUI.section==='winter'||state.journeyUI.archiveEvent==='winter')?winterSubview:'',
      shop:state.tab==='profile'&&state.shopOpen,
      settings:state.tab==='profile'&&state.accountSettings,
      editor:state.tab==='profile'&&state.accountSettings&&state.profileEdi
    };
  }
  function sameRoute(a,b){
    return !!a&&!!b&&a.tab===b.tab&&a.section===b.section&&a.archive===b.archive&&
      a.winter===b.winter&&a.shop===b.shop&&a.settings===b.settings&&a.editor===b.editor;
  }
  function recordNavigation(){
    if(!window.history||!window.history.pushState)return;
    var route=navigationRoute();
    if(navigationEntry&&sameRoute(navigationEntry.route,route))return;
    var entry={route:route,parents:navigationEntry?navigationEntry.parents.concat(navigationEntry.route):[]};
    var method=navigationEntry?'pushState':'replaceState';
    window.history[method]({amTrackerRoute:entry},'');
    navigationEntry=entry;
  }
  function backToRoute(match,restore){
    if(!navigationEntry)return false;
    var offset=navigationEntry.parents.length-1;
    while(offset>=0&&!match(navigationEntry.parents[offset]))offset--;
    if(offset===-1)return false;
    afterNavigation=restore||null;
    window.history.go(offset-navigationEntry.parents.length);
    return true;
  }
  var afterNavigation=null;
  function restoreNavigation(event){
    var entry=event.state&&event.state.amTrackerRoute;
    if(!entry)return;
    var before=navigationRoute(), route=entry.route;
    if(before.editor&&!route.editor&&profileIsDirty()){
      // Restore the editor while the user decides whether to keep the draft.
      window.history.pushState({amTrackerRoute:navigationEntry},'');
      document.getElementById('prof-back').click();
      return;
    }
    navigationEntry=entry;
    if(route.editor){
      state.profileEdit=true;
      state.profileDraft=sanitizeProfile(state.profile);
    }else if(before.editor){
      state.profileEdit=false;state.profileDraft=null;
    }
    state.tab=route.tab;
    if(route.tab==='journey'){
      state.journeyUI.section=route.section;
      state.journeyUI.archiveEvent=route.archive;
    }
    winterSubview=route.winter;
    winterDay=0;
    state.shopOpen=route.shop;
    if(!route.shop){state.shopPreview=null;state.shopSet=null;state.shopCartOpen=false;}
    state.accountSettings=route.settings;
    if(!route.settings)state.acct.confirmDelete=false;
    state.showChangelog=false;
    state.selectedId=null;
    state.addingManhwa=false;
    // Keep an unsaved profile available when the user returns with Forward.
    render();
    var callback=afterNavigation;
    afterNavigation=null;
    if(callback)callback();
    else if(route.editor)window.scrollTo(0,0);
    else if(before.editor&&route.settings)window.scrollTo(0,editorReturnScroll);
    else if(before.winter&&!route.winter&&route.tab==='journey')restoreWinterOverview(true);
    else window.scrollTo(0,tabScrollPositions[route.tab]||0);
  }
  if(window.addEventListener)window.addEventListener('popstate',restoreNavigation);

  function render() {
    applyUiSettings();
    if(state.tab === "achievements"){state.tab="journey";state.journeyUI.section="achievements";}
    recordNavigation();
    updateGoals();
    if(state.tab==='journey'&&(state.journeyUI.section==='halloween'||state.journeyUI.archiveEvent==='halloween'))checkAchievements();
    if (state.showChangelog && !Array.isArray(window.AM_CHANGELOG)) {
      var loadingRoot = document.getElementById("app");
      loadingRoot.innerHTML = '<div class="mt-list" role="status">Загружаем журнал обновлений…</div>';
      ensureChangelogLoaded().then(function () { render(); });
      return;
    }
    var app = document.getElementById("app");
    var selected = state.selectedId ? editableManhwa(state.selectedId) : null;
    if (state.selectedId && !selected) state.selectedId = null;

    var editorOpen = Array.from(app.querySelectorAll('[data-editor-section][open]')).map(function(el){return el.dataset.editorSection;});
    var activeEl = document.activeElement;
    var focusInfo = null;
    if (activeEl && (activeEl.id === "search-input" ||
        (state.tab === "catalog" && activeEl.id.startsWith("catalog-") && activeEl.closest(".mt-catalog-tools,.mt-catalog-controls,#catalog-filter-panel")))) {
      focusInfo = { id: activeEl.id, start: activeEl.selectionStart, end: activeEl.selectionEnd };
    }

    var body;
    if (state.showChangelog) {
      body = renderChangelog();
    } else if (selected) {
      body = renderDetail(selected);
    } else if (state.tab === "library") {
      body = renderLibrary();
    } else if (state.tab === "journey") {
      body = renderJourney();
    } else if (state.tab === "catalog") {
      body = renderCatalog();
    } else if (state.tab === "awards") {
      body = renderAwardsTab();

    } else {
      body = renderProfile();
    }

    var winterTitle=!!selected&&winterAppearance()&&!state.showChangelog;
    var showTabs = (!selected||winterTitle) && !state.showChangelog;
    var revealManhwa = state.revealManhwaId ? findManhwa(state.revealManhwaId) : null;
    var seasonHeader=showTabs&&halloweenAppearance()?'<aside class="mt-season-header"><button id="season-event-open"><span aria-hidden="true">☾</span><span><small>AM TRACKER · ОСОБЫЙ ОБЛИК</small><strong>Ночь историй</strong></span></button><div class="mt-season-actions"><button class="mt-icon-round" id="open-changelog" aria-label="Уведомления и журнал обновлений">' + ICON_BELL + (bellHasBadge()?'<span class="mt-notify-dot"></span>':'') + '</button><button id="season-settings-open" aria-label="Настройки оформления" title="Изменить оформление"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 3-.5 2-2 1.2-2-.6-2 3.4 1.5 1.4v3.2L2.5 15l2 3.4 2-.6 2 1.2.5 2h6l.5-2 2-1.2 2 .6 2-3.4-1.5-1.4v-3.2L21.5 9l-2-3.4-2 .6-2-1.2L15 3Z"/><circle cx="12" cy="12" r="3"/></svg></button></div></aside>':'';
    var winterMasthead=showTabs&&winterAppearance()&&(winterTitle||state.tab!=="catalog")?renderWinterMasthead(!selected&&state.tab==='journey'&&state.journeyUI.section==='winter',!selected&&state.tab==='library'):'';
    var view=state.showChangelog?'updates':selected?'title':state.tab;
    var lastView=app.firstElementChild?.dataset.view;
    var foldedSettings=new Set(Array.from(app.querySelectorAll('.mt-settings-page .mt-fold-heading[aria-expanded=false]'),function(el){return el.textContent;}));
    app.innerHTML = '<div class="mt-shell' + (showTabs ? ' mt-shell-tabs' : ' mt-shell-detail') + '" data-view="'+view+'"' + (selected ? ' style="--glow:' + glowColor(selected) + '"' : '') + '><div id="storage-notice"></div>' + renderTestProfileBar() + seasonHeader + winterMasthead + extrasUndoHtml() + body + '<div id="data-status" class="mt-data-status" role="status"></div><div id="update-notice"></div>' + "</div>" + (showTabs ? renderTabbar() : "") +
      (selected?'<dialog id="chapter-quick-dialog" class="mt-chapter-sheet" aria-labelledby="chapter-sheet-title"><header><div><span class="mt-composer-eyebrow">МАЛЕНЬКАЯ ИСТОРИЯ · ТВОЯ ОЦЕНКА</span><h2 id="chapter-sheet-title">Оценить главу</h2></div><button class="mt-ghost-btn" id="chapter-sheet-close" aria-label="Закрыть">×</button></header><div id="chapter-sheet-body"></div></dialog>':'')+
      (revealManhwa ? renderRevealOverlay(revealManhwa) : "") + renderAwardPreview() + renderShareCard() + renderUsabilityDialogs() + renderTestProfilePanel();
    app.querySelectorAll("img").forEach(function (img) {
      img.decoding = "async";
      var source = img.getAttribute("src") || "";
      // Defer remote covers; keep tiny local UI art and data-URL avatars eager.
      if (/^https?:\/\//i.test(source) && !img.hasAttribute("loading")) img.loading = "lazy";
    });
    app.querySelectorAll('.mt-settings-page .mt-settings-card > h2').forEach(function(heading){
      var button=document.createElement('button');
      button.type='button';
      button.className='mt-fold-heading';
      button.textContent=heading.textContent;
      function expand(open){
        button.setAttribute('aria-expanded',String(open));
        heading.parentElement.classList.toggle('mt-folded',!open);
      }
      button.onclick=function(){expand(button.getAttribute('aria-expanded')==='false');};
      heading.replaceChildren(button);
      expand(!foldedSettings.has(button.textContent));
    });
    if(lastView&&lastView!==view)app.firstElementChild.classList.add('mt-view-enter');
    else app.firstElementChild?.classList.add('mt-stable-view');
    patchStorageNotice();
    patchUpdateNotice();
    attachHandlers(selected);
    attachJourneyHandlers(selected);
    attachCatalogHandlers();
    attachShopHandlers();
    attachAcctHandlers();
    editorOpen.forEach(function(key){var section=app.querySelector('[data-editor-section="'+key+'"]');if(section)section.open=true;});
    attachProfileHandlers();
    attachLibraryExtras();
    attachPolishHandlers(selected);
    attachUsability(selected);
    if(closeAddSheet && (!state.addingManhwa || view!=='library'))closeAddSheet();
    activateDesignSheets();
    attachTestProfileHandlers();

    var viewKey = state.showChangelog ? "changelog" :
      (selected ? "detail:" + selected.id : "tab:" + state.tab);
    var viewChanged = viewKey !== lastViewKey;
    lastViewKey = viewKey;

    if (focusInfo) {
      var el = document.getElementById(focusInfo.id);
      if (el && !el.closest("[hidden]")) {
        el.focus({preventScroll:true});
        if(focusInfo.start!=null)el.setSelectionRange(focusInfo.start, focusInfo.end);
      }
    } else if (viewChanged) {
      window.scrollTo(0, 0);
    }
  }

  /* ---------- event handlers ---------- */

  var winterCountdownTimer=null,winterCountdownTransitioned=false;
  function startWinterCountdown(){
    if(winterCountdownTimer!==null){clearInterval(winterCountdownTimer);winterCountdownTimer=null;}
    var el=document.querySelector('[data-winter-countdown]');if(!el)return;
    var upcoming=el.getAttribute('data-winter-countdown-mode')==='start';
    var target=upcoming?Features.winterWindow(Date.now()).start:Features.winterFinalWindow(Date.now()).end;
    if(!upcoming)winterCountdownTransitioned=false;
    function tick(){
      var remaining=Math.max(0,target-Date.now()),days=Math.floor(remaining/86400000),h=Math.floor(remaining%86400000/3600000),m=Math.floor(remaining%3600000/60000),s=Math.floor(remaining%60000/1000);
      var values=el.querySelectorAll('[data-countdown-value]');
      if(values.length){
        values.forEach(function(node){
          var unit=node.getAttribute('data-countdown-value');
          node.textContent=unit==='days'?String(days):unit==='hours'?String(h).padStart(2,'0'):unit==='minutes'?String(m).padStart(2,'0'):String(s).padStart(2,'0');
        });
      }else{
        el.textContent=(days?days+'д ':'')+String(h).padStart(2,'0')+':'+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0');
      }
      if(!remaining){
        if(winterCountdownTimer!==null){clearInterval(winterCountdownTimer);winterCountdownTimer=null;}
        if(!winterCountdownTransitioned){winterCountdownTransitioned=true;render();}
      }
    }
    tick();
    if(target>Date.now()&&winterCountdownTimer===null)winterCountdownTimer=setInterval(tick,1000);
  }
  // Keep the search field, covers and their handlers mounted across keystrokes.
  // The cache belongs to this grid only and is discarded on any full render.
  function bindLibrarySearch(input){
    var grid=document.getElementById('library-titles');
    var clear=document.getElementById('search-clear-btn');
    var status=document.querySelector('#library-inline-search .mt-search-head [role=status]');
    var heading=document.querySelector('.mt-collection-heading');
    var cards,empty;
    var baseList=sortedManhwas(true);
    if(libraryUI.collection)baseList=baseList.filter(function(m){return (m.collectionIds||[]).includes(libraryUI.collection);});
    function applyQuery(){
      if(state.searchQuery===input.value)return;
      state.searchQuery=input.value;
      if(!grid||!status||libraryUI.bulk){render();return;}
      if(!cards){
        cards=new Map();
        Array.from(grid.children).forEach(function(card){
          var cover=card.querySelector('.mt-cover');
          if(cover)cards.set(cover.dataset.openId,card);
        });
        empty=grid.parentNode.querySelector('.mt-empty');
      }
      var query=state.searchQuery.trim().toLowerCase();
      var list=query?baseList.filter(function(m){return matchesQuery(m,query);}):baseList;
      if(list.some(function(m){return !cards.has(m.id);})){render();return;}
      var visible=new Set(list.map(function(m){return m.id;}));
      // Keep every card mounted. Hiding non-matches avoids detach/reinsert work
      // and lets the next query reuse the same nodes and event handlers.
      cards.forEach(function(card,id){card.hidden=!visible.has(id);});
      if(!list.length&&!empty){
        grid.insertAdjacentHTML('beforebegin',libraryNoResults());
        empty=grid.previousElementSibling;
      }
      grid.hidden=!list.length;
      if(empty)empty.hidden=!!list.length;
      if((clear.style.display==='none')===!!input.value)clear.style.display=input.value?'':'none';
      var found='Найдено: '+list.length;
      if(status.textContent!==found)status.textContent=found;
      if(heading){
        var count=heading.querySelector('h2 span'),caption=heading.querySelector('p');
        var label=state.searchQuery.trim()||state.filterStatus!=='all'||state.filterGenre!=='all'?'По выбранным фильтрам':'Каждая история — часть тебя';
        if(count.textContent!==String(list.length))count.textContent=list.length;
        if(caption.textContent!==label)caption.textContent=label;
      }
    }
    input.addEventListener('compositionend',applyQuery);
    input.addEventListener('input',function(e){if(!e.isComposing)applyQuery();});
    clear.addEventListener('click',function(){
      input.value='';
      applyQuery();
      var field=document.getElementById('search-input');
      if(field)field.focus({preventScroll:true});
    });
  }

  // Search open/close changes only the library controls. Keep the title grid,
  // cover nodes, and their event handlers mounted instead of rebuilding #app.
  function refreshLibrarySearchChrome(){
    var shell=document.querySelector('#app .mt-shell[data-view="library"]');
    if(!shell||state.selectedId||libraryUI.compare||libraryUI.bulk)return false;
    var holder=document.createElement('div');
    var headerList=sortedManhwas();
    if(libraryUI.collection)headerList=headerList.filter(function(m){return (m.collectionIds||[]).includes(libraryUI.collection);});
    holder.innerHTML=renderHeader(headerList);
    if(winterAppearance()){
      var current=shell.querySelector('#library-inline-search');
      var next=holder.querySelector('#library-inline-search');
      if(!current||!next)return false;
      current.replaceWith(next);
      attachFastLibrarySearchPanel(next,true);
    }else{
      var currentControls=Array.from(shell.children).find(function(node){return node.classList&&node.classList.contains('mt-library-controls');});
      var nextControls=holder.querySelector('.mt-library-controls');
      if(!currentControls||!nextControls)return false;
      currentControls.replaceWith(nextControls);
      attachFastLibrarySearchPanel(nextControls,false);
    }
    var listRoot=shell.querySelector('.mt-list');
    if(listRoot){
      var filterHolder=document.createElement('div');
      filterHolder.innerHTML=libraryFiltersHtml();
      var nextFilter=filterHolder.firstElementChild;
      var currentFilter=Array.from(listRoot.children).find(function(node){return node.classList&&node.classList.contains('mt-active-filters');});
      if(currentFilter&&nextFilter)currentFilter.replaceWith(nextFilter);
      else if(currentFilter)currentFilter.remove();
      else if(nextFilter){
        var heading=listRoot.querySelector('.mt-collection-heading');
        listRoot.insertBefore(nextFilter,heading||listRoot.firstElementChild);
      }
      if(nextFilter)attachLibraryExtras(nextFilter);
    }
    return true;
  }
  // Reuse the current library cards for sorting and filters. If a newly
  // selected filter needs cards that are not mounted yet, fall back to render().
  function refreshLibraryResults(){
    var shell=document.querySelector('#app .mt-shell[data-view="library"]');
    if(!shell||state.selectedId||libraryUI.compare||libraryUI.bulk)return false;
    var grid=shell.querySelector('#library-titles');
    if(!grid)return false;
    var list=sortedManhwas();
    if(libraryUI.collection)list=list.filter(function(m){return (m.collectionIds||[]).includes(libraryUI.collection);});
    var cards=new Map();
    Array.from(grid.children).forEach(function(card){
      var cover=card.querySelector('.mt-cover');
      if(cover)cards.set(cover.dataset.openId,card);
    });
    if(list.some(function(m){return !cards.has(m.id);}))return false;
    var visible=new Set(list.map(function(m){return m.id;}));
    cards.forEach(function(card,id){card.hidden=!visible.has(id);});
    var next=null;
    for(var i=list.length-1;i>=0;i--){
      var card=cards.get(list[i].id);
      if(card.nextSibling!==next)grid.insertBefore(card,next);
      next=card;
    }
    var listRoot=shell.querySelector('.mt-list');
    var tools=listRoot&&listRoot.querySelector('.mt-library-tools');
    if(tools){
      var hint=tools.querySelector('.mt-collection-filter-hint');
      if(libraryUI.collection&&!hint){
        hint=document.createElement('p');
        hint.className='mt-collection-filter-hint';
        hint.textContent='Нажми на выбранную коллекцию ещё раз, чтобы снять фильтр.';
        tools.appendChild(hint);
      }else if(!libraryUI.collection&&hint)hint.remove();
      tools.querySelectorAll('[data-shelf]').forEach(function(btn){
        btn.setAttribute('aria-pressed',String(btn.dataset.shelf===libraryUI.collection));
      });
    }
    var empty=listRoot&&listRoot.querySelector('.mt-empty');
    if(!list.length&&!empty){
      grid.insertAdjacentHTML('beforebegin',libraryNoResults());
      empty=grid.previousElementSibling;
    }
    grid.hidden=!list.length;
    if(empty)empty.hidden=!!list.length;
    var heading=shell.querySelector('.mt-collection-heading');
    if(heading){
      var count=heading.querySelector('h2 span'),caption=heading.querySelector('p');
      var label=state.searchQuery.trim()||state.filterStatus!=='all'||state.filterGenre!=='all'?'По выбранным фильтрам':'Каждая история — часть тебя';
      if(count&&count.textContent!==String(list.length))count.textContent=String(list.length);
      if(caption&&caption.textContent!==label)caption.textContent=label;
    }
    var status=shell.querySelector('#library-inline-search .mt-search-head [role=status]');
    if(status)status.textContent='Найдено: '+list.length;
    var active=document.activeElement;
    var activeSort=active&&active.getAttribute&&active.getAttribute('data-sort');
    var activeFilter=active&&active.getAttribute&&active.getAttribute('data-filter');
    var activeGenre=active&&active.getAttribute&&active.getAttribute('data-genre-filter');
    var focusSearch=active&&active.id==='search-input';
    var focusId=active&&active.id;
    if(!refreshLibrarySearchChrome())return false;
    shell.querySelectorAll('.mt-library-status-strip [data-filter]').forEach(function(btn){
      btn.setAttribute('aria-pressed',String(btn.getAttribute('data-filter')===state.filterStatus));
    });
    var focusTarget=focusId?document.getElementById(focusId):
      activeSort?shell.querySelector('[data-sort="'+activeSort+'"]'):
      activeFilter?shell.querySelector('[data-filter="'+activeFilter+'"]'):
      activeGenre?shell.querySelector('[data-genre-filter="'+activeGenre+'"]'):
      focusSearch?document.getElementById('search-input'):null;
    if(focusTarget)focusTarget.focus({preventScroll:true});
    return true;
  }
  function toggleLibrarySearch(){
    state.showSearch=!state.showSearch;
    if(!state.showSearch){
      libraryUI.menuOpen=false;
      state.showGenreFilter=false;
      libraryUI.sortOpen=false;
    }
    if(!refreshLibrarySearchChrome()){render();}
    var next=document.getElementById(state.showSearch?'search-input':'toggle-search');
    if(next){
      next.focus({preventScroll:true});
      if(state.showSearch&&window.innerWidth<=600){
        var panel=next.closest('#library-inline-search');
        if(panel)panel.scrollIntoView({block:'start'});
      }
    }
  }
  function attachFastLibrarySearchPanel(root,winter){
    var searchInput=root.querySelector('#search-input');
    if(searchInput){
      bindLibrarySearch(searchInput);
      searchInput.addEventListener('keydown',function(event){
        if(event.isComposing)return;
        if(event.key==='Enter'){event.preventDefault();searchInput.blur();return;}
        if(event.key==='Escape'){event.preventDefault();toggleLibrarySearch();}
      });
    }
    var close=root.querySelector('#library-search-close');
    if(close)close.onclick=toggleLibrarySearch;
    var toggle=root.querySelector('#toggle-search');
    if(toggle)toggle.addEventListener('click',toggleLibrarySearch);
    var sortPicker=root.querySelector('.mt-sort-picker');
    if(sortPicker)sortPicker.ontoggle=function(){
      if(!sortPicker.isConnected)return;
      libraryUI.sortOpen=sortPicker.open;
      if(sortPicker.open&&state.showGenreFilter){
        state.showGenreFilter=false;
        if(!refreshLibrarySearchChrome())render();
      }
    };
    root.querySelectorAll('[data-sort]').forEach(function(btn){
      btn.addEventListener('click',function(){
        libraryUI.sortOpen=false;
        state.sortMode=btn.getAttribute('data-sort');
        if(!refreshLibraryResults())render();
      });
    });
    root.querySelectorAll('[data-filter]').forEach(function(btn){
      btn.addEventListener('click',function(){
        var id=btn.getAttribute('data-filter');
        state.filterStatus=state.filterStatus===id?'all':id;
        if(!refreshLibraryResults())render();
      });
    });
    var genreToggle=root.querySelector('#genre-filter-toggle');
    if(genreToggle)genreToggle.addEventListener('click',function(){
      libraryUI.sortOpen=false;
      state.showGenreFilter=!state.showGenreFilter;
      if(!refreshLibrarySearchChrome())render();
    });
    root.querySelectorAll('[data-genre-filter]').forEach(function(btn){
      btn.addEventListener('click',function(){
        state.filterGenre=btn.getAttribute('data-genre-filter');
        state.showGenreFilter=false;
        if(!refreshLibraryResults())render();
      });
    });
    attachLibraryExtras(root);
    attachPolishHandlers(null,root);
  }

  function attachHandlers(selected) {
    var app = document.getElementById("app");
    startWinterCountdown();
    var goldenSnowflake=document.getElementById('golden-snowflake');
    if(goldenSnowflake)goldenSnowflake.addEventListener('click',function(){
      if(state.unlockedAchievements.golden_winter_tracker)return;
      state.unlockedAchievements.golden_winter_tracker=Date.now();
      saveAchievements();
      render();
      showToast('Секрет найден! Получен титул «Следопыт Золотой Зимы»');
    });
    app.querySelectorAll('[data-winter-convert]').forEach(function(el){el.addEventListener('click',function(){var choice=el.getAttribute('data-winter-convert');if(window.confirm(el.textContent.trim()+'? Обмен доступен один раз.')&&finalizeWinterEvent(choice)){render();showToast(choice==='xp'?'Снежинки обменены на XP!':'Монеты добавлены к балансу магазина!');}});});
    app.querySelectorAll('[data-winter-finale]').forEach(function(button){
      button.onclick=function(){
        var final=Features.winterFinalWindow(Date.now()).active;
        state.journeyUI.section=final?'winter':'archive';
        state.journeyUI.archiveEvent=final?null:'winter';
        winterSubview='';winterDay=0;
        render();
        if(final)navigateWinter('winter-final-shop');
        else {
          var exchange=document.querySelector('.mt-winter-conversion')||document.getElementById('winter-season-summary');
          if(exchange){exchange.focus({preventScroll:true});exchange.scrollIntoView({block:'start'});}
        }
      };
    });
    app.querySelectorAll('[data-winter-go]').forEach(function(el){el.addEventListener('click',function(){state.tab='journey';state.journeyUI.section='winter';winterSubview='';winterDay=0;render();});});
    app.querySelectorAll('[data-winter-open-today]').forEach(function(button){
      button.onclick=function(){
        winterDay=new Date().getDate();
        winterSubview='';
        state.tab='journey';
        state.journeyUI.section='winter';
        render();
      };
    });

    // Rendering replaces the chip row. Keep the chosen category in view.
    app.querySelectorAll('[data-pin]').forEach(function(btn){
      btn.onclick=function(){
        var data=journeyData(),id=btn.dataset.pin;
        if(data.pins.includes(id))data.pins=data.pins.filter(function(key){return key!==id;});
        else if(data.pins.length>=3){showToast('Можно закрепить три достижения. Сначала открепи одно.');return;}
        else data.pins.push(id);
        var selector=btn.closest('.mt-achievement-grid')?'.mt-achievement-grid ':'.mt-pinned ';
        var top=btn.getBoundingClientRect().top;
        state.profile.journey=data;saveProfile();render();
        var replacement=app.querySelector(selector+'[data-pin="'+CSS.escape(id)+'"]');
        if(replacement)window.scrollBy(0,replacement.getBoundingClientRect().top-top);
      };
    });
    var medalSearch=app.querySelector('#medal-search');
    if(medalSearch){
      var medals=Array.from(app.querySelectorAll('.mt-achievement-grid .mt-achievement-card')).map(function(card){
        return {card:card,text:Array.from(card.querySelectorAll('h3,p,.mt-achievement-category,.mt-achievement-style-reward strong')).map(function(el){return el.textContent;}).join(' ').toLowerCase().replace(/ё/g,'е')};
      });
      function filterMedals(){
        state.achievementSearch=medalSearch.value;
        var query=medalSearch.value.trim().toLowerCase().replace(/ё/g,'е'),count=0;
        medals.forEach(function(item){
          item.card.hidden=!item.text.includes(query);
          if(!item.card.hidden)count++;
        });
        app.querySelector('.mt-achievement-result-count').textContent='Показано: '+count;
        var empty=document.getElementById('medal-empty');
        if(empty)empty.hidden=!!count;
      }
      document.getElementById('medal-jump').onclick=function(){
        medalSearch.focus({preventScroll:true});
        medalSearch.scrollIntoView({block:'start'});
      };
      medalSearch.oninput=filterMedals;
      document.getElementById('medal-reset').onclick=function(){
        state.achievementFilter='all';state.achievementCategory='Все категории';state.achievementSearch='';
        render();
        document.getElementById('medal-search').focus({preventScroll:true});
      };
      filterMedals();
    }
    var selectedCategory = app.querySelector('[data-achievement-category][aria-pressed=true]');
    if (selectedCategory) {
      var rail = selectedCategory.parentElement;
      rail.scrollLeft = selectedCategory.getBoundingClientRect().left - rail.getBoundingClientRect().left - (rail.clientWidth - selectedCategory.offsetWidth) / 2;
    }
    app.querySelectorAll('[data-achievement-filter]').forEach(function (btn) {
      btn.addEventListener('click', function () { state.achievementFilter = btn.getAttribute('data-achievement-filter'); render(); });
    });
    app.querySelectorAll('[data-achievement-category]').forEach(function (btn) {
      btn.addEventListener('click', function () { state.achievementCategory = btn.getAttribute('data-achievement-category'); render(); });
    });
    var compare = document.getElementById("compare-from");
    if (compare && selected) compare.addEventListener("change", function () { state.compareFrom[selected.id] = Number(compare.value); render(); });
    var reason = document.getElementById("rating-reason");
    if (reason && selected) reason.addEventListener("input", function () { selected.ratingReason = reason.value.slice(0, 500); saveRatingDrafts(); });
    function showAwardStep() {
      var target = app.querySelector('.mt-award-picker,.mt-award-panel:has(.mt-award-row)') || app.querySelector('.mt-award-month-progress');
      if (target) {
        target.tabIndex = -1;
        target.focus({preventScroll:true});
        target.scrollIntoView({block:'start'});
      }
    }
    function clearAwardSearch() {
      state.awardCandidateQuery = "";
      state.awardCandidateFilter = "all";
      state.confirmWinnerPick = null;
    }
    function centerAwardOption(el) {
      if (!el) return;
      var rail = el.parentElement;
      rail.scrollLeft += el.getBoundingClientRect().left - rail.getBoundingClientRect().left - (rail.clientWidth - el.offsetWidth) / 2;
    }
    var monthRail = app.querySelector('.mt-award-months');
    if (monthRail) {
      var currentMonth=monthRail.querySelector('.active');
      if(currentMonth&&currentMonth.dataset.awardsMonth===lastCompletedMonthKey())monthRail.scrollLeft=0;
      else centerAwardOption(currentMonth);
      centerAwardOption(app.querySelector('.mt-month-awards .mt-category-chip.active'));
    }
    app.querySelectorAll('[data-year-month],[data-awards-month]').forEach(function (btn) {
      btn.addEventListener('click',function(){
        state.awardsMonth = btn.dataset.yearMonth || btn.dataset.awardsMonth;
        state.awardsView = 'month';
        state.awardsCategory = null;
        state.awardsCandidatesConfirmed = false;
        state.confirmEditWinnersMonth = null;
        clearAwardSearch();
        render();
        window.scrollTo(0,0);
      });
    });
    app.querySelectorAll('[data-preview-month]').forEach(function (el) {
      el.addEventListener('click', function () {
        state.awardPreview = getWinner(el.getAttribute('data-preview-month'), el.getAttribute('data-preview-category')); render();
      });
    });
    var closeAward = document.getElementById('close-award-preview');
    if (closeAward) closeAward.addEventListener('click', function () { state.awardPreview = null; render(); });
    var openArchive = document.getElementById('open-archive-title');
    if (openArchive) openArchive.addEventListener('click', function () { var id = state.awardPreview.id; state.awardPreview = null; openTitle(id); });
    var shareBtn = document.getElementById('share-rating-card');
    if (shareBtn) shareBtn.addEventListener('click', function () { openShareCard(findManhwa(shareBtn.getAttribute('data-manhwa-id'))); });
    var closeShare = document.getElementById('close-share-card');
    if (closeShare) closeShare.addEventListener('click', function () { closeShareCard(); render(); });
    var nativeShare = document.getElementById('native-share-card');
    if (nativeShare) nativeShare.addEventListener('click', function () {
      navigator.share({ files: [new File([state.shareCard.blob], 'AM-Tracker-rating.png', { type: 'image/png' })] }).catch(function (err) {
        if (err.name !== 'AbortError') { nativeShare.textContent = 'Не удалось отправить — скачай PNG'; }
      });
    });

    // tabs
    app.querySelectorAll("[data-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if(state.selectedId){
          delete state.unlockedIds[state.selectedId];
          delete state.ratingView[state.selectedId];
          state.selectedId=null;
          state.statusPickerOpen=false;
          state.addingCriterion=false;
          state.candidatePanelOpen=false;

        }else tabScrollPositions[state.tab]=window.scrollY||0;
        var next=btn.getAttribute("data-tab");
        if(next===state.tab){
          if(winterSubview&&next==='journey'){navigateWinter('winter-top');return;}
          if(state.shopOpen&&next==='profile'){closeProfileShop();return;}
          if(state.accountSettings&&navigationEntry?.route.editor){closeProfileEditor();return;}
          if(state.accountSettings&&next==='profile'){closeAccountSettings();return;}
        }else{
          winterSubview='';winterDay=0;
          state.shopOpen=false;state.shopPreview=null;state.shopSet=null;
          if(state.accountSettings){state.profileEdit=false;state.profileDraft=null;}
          state.accountSettings=false;state.settingsReturn=null;
        }
        state.tab=next;
        state.addingManhwa = false;
        render();
        window.scrollTo(0,tabScrollPositions[state.tab]||0);
      });
    });

    // sor
    var sortPicker=app.querySelector('.mt-sort-picker');
    if(sortPicker)sortPicker.ontoggle=function(){
      if(!sortPicker.isConnected)return;
      libraryUI.sortOpen=sortPicker.open;
      if(sortPicker.open&&state.showGenreFilter){state.showGenreFilter=false;if(!refreshLibrarySearchChrome())render();}
    };
    app.querySelectorAll("[data-sort]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        libraryUI.sortOpen=false;
        state.sortMode = btn.getAttribute("data-sort");
        if(!refreshLibraryResults())render();
      });
    });

    app.querySelectorAll("[data-filter]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-filter");
        state.filterStatus = state.filterStatus === id ? "all" : id;
        if(!refreshLibraryResults())render();
      });
    });

    var genreToggle = document.getElementById("genre-filter-toggle");
    if (genreToggle) genreToggle.addEventListener("click", function () {
      libraryUI.sortOpen=false;
      state.showGenreFilter = !state.showGenreFilter;
      if(!refreshLibrarySearchChrome())render();
    });

    app.querySelectorAll("[data-genre-filter]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.filterGenre = btn.getAttribute("data-genre-filter");
        state.showGenreFilter = false;
        if(!refreshLibraryResults())render();
      });
    });

    var searchInput = document.getElementById("search-input");
    if(searchInput)bindLibrarySearch(searchInput);

    var toggleSearchBtn = document.getElementById("toggle-search");
    if (toggleSearchBtn) toggleSearchBtn.addEventListener("click", toggleLibrarySearch);
    var searchClose=document.getElementById('library-search-close');
    if(searchClose)searchClose.onclick=function(){toggleSearchBtn.click();};
    if(searchInput)searchInput.addEventListener('keydown',function(event){
      if(event.isComposing)return;
      if(event.key==='Enter'){event.preventDefault();searchInput.blur();return;}
      if(event.key!=='Escape')return;
      event.preventDefault();
      toggleSearchBtn.click();
    });

    if(!libraryUI.bulk)app.querySelectorAll('#library-titles [data-open-id]').forEach(bindTitleHold);
    // open manhwa
    app.querySelectorAll("[data-open-id]").forEach(function (el) {
      el.addEventListener("click", function () {
        var id=el.getAttribute("data-open-id");
        if(libraryUI.bulk&&state.tab==='library'&&!state.selectedId&&el.closest('.mt-grid-card')){libraryUI.selected=libraryUI.selected.includes(id)?libraryUI.selected.filter(function(x){return x!==id;}):libraryUI.selected.concat(id);render();return;}
        openTitle(id);
      });
    });

    // status picker: tap the badge to open a panel of all statuses, tap one to pick i
    var statusPickerToggle = document.getElementById("status-picker-toggle");
    if (statusPickerToggle) statusPickerToggle.addEventListener("click", function (e) {
      e.stopPropagation();
      state.statusPickerOpen = !state.statusPickerOpen;
      render();
    });

    app.querySelectorAll("[data-set-status]").forEach(function (row) {
      row.addEventListener("click", function (e) {
        e.stopPropagation();
        var id = row.getAttribute("data-manhwa-id");
        var newStatus = row.getAttribute("data-set-status");
        var m = findManhwa(id);
        state.statusPickerOpen = false;
        changeTitleStatus(m,newStatus);
        render();
      });
    });

    app.querySelectorAll("[data-cycle-type-id]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var id = btn.getAttribute("data-cycle-type-id");
        var m = findManhwa(id);
        if (!m) return;
        var idx = TYPES.findIndex(function (t) { return t.id === (m.type || "manhwa"); });
        m.type = TYPES[(idx + 1) % TYPES.length].id;
        save();
        render();
      });
    });

    // delete manhwa (requires confirm tap)
    app.querySelectorAll("[data-delete-id]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var id = btn.getAttribute("data-delete-id");
        if (state.confirmDeleteId === id) {
          removeLibraryTitle(id);
        } else {
          state.confirmDeleteId = id;
          render();
          setTimeout(function () {
            if (state.confirmDeleteId === id) {
              state.confirmDeleteId = null;
              render();
            }
          }, 3000);
        }
      });
    });

    var startAdd=document.getElementById('start-add-manhwa');
    if(startAdd)startAdd.onclick=openAddSheet;

    // back button
    var backBtn = document.getElementById("back-btn");
    if (backBtn) backBtn.addEventListener("click", goBack);

    var openChangelogBtn = document.getElementById("open-changelog");
    if (openChangelogBtn) openChangelogBtn.addEventListener("click", function () {
      state.showChangelog = true;
      state.notifTab = "notifications";
      // Remember which cards are new for this visit, then mark them seen.
      notifFresh = {};
      buildNotifications().forEach(function (n) { if (!notifState.seen[n.id]) notifFresh[n.id] = true; });
      markNotificationsSeen();
      render();
      window.scrollTo(0, 0);
    });
    var changelogSearch=document.getElementById('changelog-search');
    if(changelogSearch){
      var changelogResults=document.getElementById('changelog-results');
      changelogSearch.oninput=function(){changelogQuery=changelogSearch.value;changelogResults.innerHTML=renderChangelogEntries();};
      var topicButtons=document.querySelectorAll('[data-changelog-topic]');
      var toggle=document.getElementById('changelog-toggle'),panel=document.getElementById('changelog-tools');
      toggle.onclick=function(){
        var open=panel.hidden;
        panel.hidden=!open;
        toggle.setAttribute('aria-expanded',String(open));
        toggle.querySelector('span').textContent=open?'Свернуть поиск':'Поиск';
        if(open){changelogSearch.focus();return;}
        changelogSearch.value=changelogQuery='';
        changelogTopic='all';
        topicButtons.forEach(function(item){item.setAttribute('aria-pressed',String(item.dataset.changelogTopic==='all'));});
        changelogResults.innerHTML=renderChangelogEntries();
        toggle.focus({preventScroll:true});
      };
      panel.onkeydown=function(e){
        if(e.key==='Escape'){e.preventDefault();e.stopPropagation();toggle.click();}
      };
      topicButtons.forEach(function(button){
        button.onclick=function(){
          changelogTopic=button.dataset.changelogTopic;
          topicButtons.forEach(function(item){item.setAttribute('aria-pressed',String(item===button));});
          changelogResults.innerHTML=renderChangelogEntries();
        };
      });
    }
    document.getElementById("app").querySelectorAll("[data-notif-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.notifTab = btn.getAttribute("data-notif-tab") === "changelog" ? "changelog" : "notifications";
        if (state.notifTab === "changelog") markChangelogSeen();
        render();
      });
    });
    document.getElementById("app").querySelectorAll("[data-notif-dismiss]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-notif-dismiss");
        notifState.dismissed[id] = Date.now();
        delete notifFresh[id];
        saveNotifState();
        render();
      });
    });
    document.getElementById("app").querySelectorAll("[data-notif-go]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var act = btn.getAttribute("data-notif-go"), arg = btn.getAttribute("data-notif-arg");
        state.showChangelog = false;
        notifFresh = {};
        if (act === "title" || act === "title-journal") {
          state.accountSettings = false;
          openTitle(arg);
          if (act === "title-journal" && state.selectedId === arg) selectDetailSection("journal");
        } else if(act==='winter-day'){
          state.tab='journey';state.journeyUI.section='winter';winterSubview='';winterDay=new Date().getDate();render();
        } else if (act === "awards") {
          state.tab = "awards"; state.awardsView = "month"; state.awardsMonth = arg; render(); window.scrollTo(0, 0);
        } else if (act === "goals") {
          state.tab = "journey"; state.journeyUI.section = "goals"; usability.journey = "goals"; saveUsability(); render(); window.scrollTo(0, 0);
        } else if (act === "achievements") {
          state.tab = "journey"; state.journeyUI.section = "achievements"; render(); window.scrollTo(0, 0);
        } else if (act === "settings") {
          openAccountSettings();
        } else if (act === "add") {
          state.tab = "library"; render(); window.scrollTo(0, 0); openAddSheet();
        } else {
          render();
        }
      });
    });

    var changelogBackBtn = document.getElementById("changelog-back-btn");
    if (changelogBackBtn) changelogBackBtn.addEventListener("click", goBack);

    var revealCloseBtn = document.getElementById("reveal-close-btn");
    if (revealCloseBtn) revealCloseBtn.addEventListener("click", goBack);

    var revealBackdrop = document.getElementById("reveal-backdrop");
    if (revealBackdrop) revealBackdrop.addEventListener("click", function (e) {
      if (e.target === revealBackdrop) goBack();
    });

    app.querySelectorAll("[data-pick-winner]").forEach(function (row) {
      row.addEventListener("click", function () {
        var manhwaId = row.getAttribute("data-pick-winner");
        var monthKey = row.getAttribute("data-month");
        var categoryKey = row.getAttribute("data-category");
        var pickKey = monthKey + "|" + categoryKey + "|" + manhwaId;
        state.confirmWinnerPick = pickKey;
        render();
        var confirmation = app.querySelector('.mt-award-confirm-panel');
        if (confirmation) confirmation.scrollIntoView({block:'center'});
      });
    });

    var pickedFinalist = app.querySelector('.mt-winner-pick-card.confirming');
    var winnerPanel = app.querySelector('.mt-award-confirm-panel');
    if (pickedFinalist && winnerPanel) pickedFinalist.after(winnerPanel);
    var confirmAwardWinnerBtn = document.getElementById("confirm-award-winner");
    if (confirmAwardWinnerBtn) confirmAwardWinnerBtn.addEventListener("click", function () {
      var manhwaId = confirmAwardWinnerBtn.getAttribute("data-id");
      var monthKey = confirmAwardWinnerBtn.getAttribute("data-month");
      var categoryKey = confirmAwardWinnerBtn.getAttribute("data-category");
      if (setWinner(monthKey, categoryKey, manhwaId)) {
        var wm = findManhwa(manhwaId);
        logActivity("award", manhwaId, wm ? displayTitle(wm) : "", { monthKey: monthKey, categoryKey: categoryKey });
      }
      clearAwardSearch();
      state.awardsCandidatesConfirmed = false;
      render();
      showAwardStep();
    });
    var cancelAwardWinnerBtn = document.getElementById("cancel-award-winner");
    if (cancelAwardWinnerBtn) cancelAwardWinnerBtn.addEventListener("click", function () {
      state.confirmWinnerPick = null;
      render();
    });
    app.querySelectorAll("[data-award-candidate-filter]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.awardCandidateFilter = btn.getAttribute("data-award-candidate-filter") || "all";
        render();
      });
    });
    var suggest=app.querySelector('#suggest-awards');
    if(suggest)suggest.onclick=function(){
      var month=state.awardsMonth,key=state.awardsCategory,pool=eligiblePoolForCategory(month,key);
      var chosen=getCandidateIds(month,key),count=Math.min(3,pool.length);
      var sheet=phoneSheet('Предложить кандидатов','<p>'+escapeHtml(AWARD_LABELS[key])+' · '+
        (key==='worst'?'сначала низкие оценки':key==='cover'?'по оценке рисовки':'сначала высокие оценки')+'</p>'+
        '<div class="mt-quick-status">'+[3,5].filter(function(n){return n===3||pool.length>3;}).map(function(n){
          return '<button data-top-count="'+Math.min(n,pool.length)+'">Топ '+Math.min(n,pool.length)+'</button>';
        }).join('')+'</div><div id="suggest-list"></div><p>Уже выбранные тайтлы останутся в списке. Победителя выбираешь ты.</p>'+
        '<button class="mt-primary-btn" id="suggest-apply">Добавить в список</button>');
      function preview(){
        sheet.querySelectorAll('[data-top-count]').forEach(function(b){b.setAttribute('aria-pressed',String(Number(b.dataset.topCount)===count));});
        sheet.querySelector('#suggest-list').innerHTML=pool.slice(0,count).map(function(e){
          return '<div class="mt-stat-title">'+journeyCover(e.manhwa)+'<span>'+escapeHtml(displayTitle(e.manhwa))+'</span><b>'+
            (chosen.includes(e.manhwa.id)?'✓ ':'')+(isOverallScaleCategory(key)?Math.round(e.score)+'/100':Number(e.score).toFixed(1)+'/10')+'</b></div>';
        }).join('');
      }
      preview();
      sheet.querySelectorAll('[data-top-count]').forEach(function(b){b.onclick=function(){count=Number(b.dataset.topCount);preview();};});
      sheet.querySelector('#suggest-apply').onclick=function(){
        if(!state.awardCandidates[month])state.awardCandidates[month]={};
        state.awardCandidates[month][key]=Array.from(new Set(chosen.concat(pool.slice(0,count).map(function(e){return e.manhwa.id;}))));
        saveAwards();sheet.close();clearAwardSearch();state.awardCandidateFilter='picked';render();showAwardStep();
      };
    };
    var awardCandidateSearch = document.getElementById("award-candidate-search");
    function updateAwardResults() {
      state.awardCandidateQuery = awardCandidateSearch.value;
      var query = state.awardCandidateQuery.trim().toLocaleLowerCase();
      var filter = state.awardCandidateFilter || "all", visible = 0;
      app.querySelectorAll("[data-nominee-search]").forEach(function (row) {
        var matchesQuery = !query || (row.getAttribute("data-nominee-search") || "").indexOf(query) !== -1;
        var selected = row.getAttribute("data-nominee-selected");
        var matchesFilter = !selected || filter === "all" ||
          (filter === "picked" && selected === "true") || (filter === "unpicked" && selected === "false");
        row.hidden = !(matchesQuery && matchesFilter);
        if (!row.hidden) visible++;
      });
      var meta = document.getElementById("award-candidate-list-meta");
      if (meta) meta.textContent = "Показано " + visible + " из " + app.querySelectorAll("[data-nominee-search]").length +
        (state.awardsCategory === "worst" ? " · сначала низкие оценки" : state.awardsCategory === "cover" ? " · по оценке рисовки" : " · сначала высокие оценки");
      if (winnerPanel) winnerPanel.hidden = !!pickedFinalist && pickedFinalist.hidden;
      var empty = document.getElementById("award-candidate-empty");
      if (empty) {
        empty.hidden = visible > 0;
        empty.textContent = query ? "Ничего не найдено. Измени запрос или фильтр." :
          filter === "picked" ? "Пока никто не выбран. Отметь тайтлы в списке «Все»." : "Все тайтлы уже выбраны.";
      }
    }
    if (awardCandidateSearch) {
      app.querySelectorAll('[data-award-candidate-filter]').forEach(function(btn){
        btn.setAttribute('aria-pressed',String(btn.classList.contains('active')));
      });
      awardCandidateSearch.addEventListener("input", updateAwardResults);
      updateAwardResults();
    }

    app.querySelectorAll("[data-toggle-candidate]").forEach(function (row) {
      row.addEventListener("click", function () {
        var manhwaId = row.getAttribute("data-toggle-candidate");
        var monthKey = row.getAttribute("data-month");
        var categoryKey = row.getAttribute("data-category");
        toggleCandidate(monthKey, categoryKey, manhwaId);
        render();
      });
    });

    var candidatePanelToggle = document.getElementById("candidate-panel-toggle");
    if (candidatePanelToggle) candidatePanelToggle.addEventListener("click", function () {
      state.candidatePanelOpen = !state.candidatePanelOpen;
      render();
    });

    var rankLadderToggle = document.getElementById("rank-ladder-toggle");
    if (rankLadderToggle) rankLadderToggle.addEventListener("click", function () {
      state.showAllRanks = !state.showAllRanks;
      render();
    });

    var editCandidatesBtn = document.getElementById("edit-candidates-btn");
    if (editCandidatesBtn) editCandidatesBtn.addEventListener("click", function () {
      state.awardsCandidatesConfirmed = false;
      clearAwardSearch();
      render();
      showAwardStep();
    });

    var confirmCandidatesBtn = document.getElementById("confirm-candidates-btn");
    if (confirmCandidatesBtn && !confirmCandidatesBtn.hasAttribute("disabled")) {
      confirmCandidatesBtn.addEventListener("click", function () {
        state.awardsCandidatesConfirmed = true;
        clearAwardSearch();
        render();
        showAwardStep();
      });
    }

    var cancelEdit = document.getElementById("cancel-edit-winners");
    if (cancelEdit) cancelEdit.addEventListener("click",function(){state.confirmEditWinnersMonth=null;render();});
    var editWinnersBtn = document.getElementById("edit-winners-btn");
    if (editWinnersBtn) editWinnersBtn.addEventListener("click", function () {
      var monthKey = editWinnersBtn.getAttribute("data-month");
      if (state.confirmEditWinnersMonth === monthKey) {
        editWinners(monthKey);
        clearAwardSearch();
        state.awardsCategory = null;
        state.awardOptionalWorstMonth = null;
        state.confirmEditWinnersMonth = null;
        state.awardsCandidatesConfirmed = false;
        render();
        showAwardStep();
      } else {
        state.confirmEditWinnersMonth = monthKey;
        render();
      }
    });

    app.querySelectorAll("[data-award-enable-worst]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var monthKey = btn.getAttribute("data-award-enable-worst");
        state.awardOptionalWorstMonth = monthKey;
        state.awardsCategory = "worst";
        state.awardsCandidatesConfirmed = false;
        state.confirmWinnerPick = null;
        state.awardCandidateQuery = "";
        state.awardCandidateFilter = "all";
        state.confirmEditWinnersMonth = null;
        render();
        showAwardStep();
      });
    });
    app.querySelectorAll("[data-award-disable-worst]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.awardOptionalWorstMonth = null;
        clearAwardSearch();
        state.awardsCategory = null;
        state.awardsCandidatesConfirmed = false;
        state.confirmWinnerPick = null;
        render();
      });
    });

    app.querySelectorAll("[data-awards-view]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.awardsView = btn.getAttribute("data-awards-view");
        state.confirmEditWinnersMonth = null;
        state.confirmWinnerPick = null;
        render();
        window.scrollTo(0,0);
      });
    });

    app.querySelectorAll("[data-award-category],[data-award-next],[data-award-jump]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var next=btn.dataset.awardNext || btn.dataset.awardJump;
        state.awardsCategory = next || btn.dataset.awardCategory;
        state.confirmWinnerPick = null;
        state.awardsCandidatesConfirmed = false;
        state.awardCandidateQuery = "";
        state.awardCandidateFilter = "all";
        render();
        if (next) showAwardStep();
      });
    });

    refreshAnnualSeason();
    app.querySelectorAll('[data-annual-tie]').forEach(function(btn){
      btn.onclick=function(){chooseAnnualWinner(btn);};
    });
    app.querySelectorAll("[data-awards-year]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.awardsYear = parseInt(btn.getAttribute("data-awards-year"), 10);
        render();
      });
    });

    // criterion sliders — live label update on input, full save+render on change
    app.querySelectorAll('.mt-score-step').forEach(function(button){
      button.onclick=function(){
        var slider=button.closest('.mt-crit-row').querySelector('[data-slider-crit]');
        var n=Number(slider.value)+Number(button.dataset.step)*0.5;
        slider.value=String(Math.max(1,Math.min(10,n)));
        slider.dispatchEvent(new Event('input',{bubbles:true}));
        slider.dispatchEvent(new Event('change',{bubbles:true}));
      };
    });
    app.querySelectorAll("[data-slider-crit]").forEach(function (slider) {
      var critId = slider.getAttribute("data-slider-crit");
      if (slider.nextElementSibling) bindCriterionGesture(slider, slider.nextElementSibling);
      slider.addEventListener("input", function () {
        var val = parseFloat(slider.value);
        slider.removeAttribute("data-unrated");
        slider.removeAttribute("aria-valuetext");
        if(winterAppearance())slider.parentElement.style.setProperty("--criterion-fill",criterionFill(val)+"%");
        var label = app.querySelector('[data-score-label="' + CSS.escape(critId) + '"]');
        if (label) {
          label.textContent = val.toFixed(1);
          label.style.color = criterionColor(val);
        }
        if (selected) {
          var c = selected.criteria.find(function (cc) { return cc.id === critId; });
          if (c) { c.score = val; if(!selected.rated)selected.ratingCriteriaStarted=true; }
          var output=app.querySelector('#live-score');
          if(output)output.innerHTML=liveScore(selected);
          var check=app.querySelector('#rating-confirm');
          if(check)check.checked=false;
          if (state.ratingDrafts[selected.id]) saveRatingDrafts();
        }
      });
      slider.addEventListener("change", function () {
        var focused=slider===document.activeElement;
        var top=slider.getBoundingClientRect().top;
        save();
        render();
        var replacement=app.querySelector('[data-slider-crit="'+CSS.escape(critId)+'"]');
        if(replacement){
          if(focused)replacement.focus({preventScroll:true});
          var shift=replacement.getBoundingClientRect().top-top;
          if(Math.abs(shift)>1)window.scrollBy(0,shift);
          var dock=app.querySelector('.mt-live-save');
          if(dock && dock.offsetHeight && replacement.getBoundingClientRect().bottom+18>dock.getBoundingClientRect().top)
            replacement.closest('.mt-crit-row').scrollIntoView({block:'center',behavior:'instant'});
        }
      });
    });

    // alternative titles
    var copyScoresBtn = document.getElementById("copy-scores-btn");
    if (copyScoresBtn) copyScoresBtn.addEventListener("click", function () {
      var id = copyScoresBtn.getAttribute("data-manhwa-id");
      var m = editableManhwa(id);
      if (!m) return;
      var vi = viewedHistoryIndex(m);
      var text = buildScoreText(m, vi === null ? null : (m.ratingHistory || [])[vi]);

      function showCopied() {
        var original = copyScoresBtn.textContent;
        copyScoresBtn.textContent = "✓ Скопировано";
        setTimeout(function () {
          copyScoresBtn.textContent = original;
        }, 1800);
      }

      function fallbackCopy() {
        try {
          var ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          var ok = document.execCommand("copy");
          document.body.removeChild(ta);
          if (ok) showCopied();
          else state.error = "Не удалось скопировать — выдели и скопируй текст вручную.";
        } catch (e) {
          state.error = "Не удалось скопировать — выдели и скопируй текст вручную.";
        }
        if (state.error) render();
      }

      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(showCopied, fallbackCopy);
      } else {
        fallbackCopy();
      }
    });

    function finalizeRating(id, withReview) {
      var m = findManhwa(id);
      if (!m) { cancelRerating(id); render(); return; }
      var wasNew = m.rated === false;
      if(wasNew||state.ratingDrafts[id]){
        var confirmation=document.getElementById('rating-confirm');
        var incomplete=average(editableManhwa(id).criteria)===null;
        if(incomplete||!confirmation||!confirmation.checked){
          var error=document.getElementById('rating-confirm-error');
          if(error){
            reviewMissing=false;
            error.textContent=incomplete?'Выставь оценку по каждому критерию.':'Проверь критерии и подтверди итоговую оценку перед сохранением.';
            error.scrollIntoView({block:'center'});
          }
          return;
        }
      }
      delete state.ratingView[id];
      var snap = commitRerating(id);
      if (snap === false) { render(); return; }
      m.rated = true;
      if (wasNew || snap) m.lastRatedAt = Date.now();
      delete state.unlockedIds[id];
      save();
      if (wasNew) {
        logActivity(withReview ? "rated_review" : "rated", m.id, displayTitle(m), { score: average(m.criteria) });
        state.revealManhwaId = id;
      } else if (snap) {
        logActivity(withReview ? "rerated_review" : "rerated", m.id, displayTitle(m),
          { score: average(m.criteria), prevScore: snap.avg });
        state.revealManhwaId = id;
      }
      render();
    }

    var synopsis=app.querySelector('#toggle-synopsis');
    if(synopsis)synopsis.onclick=function(){
      var expanded=synopsis.getAttribute('aria-expanded')!=='true';
      synopsis.setAttribute('aria-expanded',String(expanded));
      synopsis.textContent=expanded?'Свернуть описание':'Развернуть описание';
    };
    var nextUnrated = document.getElementById('next-unrated');
    if(nextUnrated) nextUnrated.onclick=function(){
      var missing=app.querySelector('[data-slider-crit][data-unrated]');
      if(!missing)return;
      missing.focus({preventScroll:true});
      var row=missing.closest('.mt-crit-row');
      var dock=nextUnrated.closest('.mt-live-save');
      var rows=app.querySelectorAll('.mt-crit-row'),first=rows[0];
      var total=rows[rows.length-1].getBoundingClientRect().bottom-first.getBoundingClientRect().top;
      // Keep all five criteria visible when the viewport has room.
      var target=total+90<dock.getBoundingClientRect().top?first:row;
      window.scrollBy({top:target.getBoundingClientRect().top-78,behavior:'instant'});
    };
    var reviewMissing=false;
    var ratingConfirm=document.getElementById('rating-confirm');
    if(ratingConfirm)ratingConfirm.addEventListener('change',function(){
      if(this.checked&&!reviewMissing)document.getElementById('rating-confirm-error').textContent='';
    });
    var finishBtn = document.getElementById("finish-rating-btn");
    if (finishBtn) finishBtn.addEventListener("click", function () {
      finalizeRating(finishBtn.getAttribute("data-manhwa-id"), false);
    });

    var review = document.getElementById("rating-review");
    if(review&&selected)review.addEventListener("input",function(){
      selected.ratingReview=review.value.slice(0,500);
      var error=document.getElementById('rating-confirm-error');
      if(error&&review.value.trim()&&reviewMissing)error.textContent='';
      save();
    });
    var finishReviewBtn = document.getElementById("finish-rating-review-btn");
    if (finishReviewBtn) finishReviewBtn.addEventListener("click", function () {
      var id = finishReviewBtn.getAttribute("data-manhwa-id");
      var m = findManhwa(id);
      if (m && (!m.ratingReview || !m.ratingReview.trim())) {
        review.focus();
        var error=document.getElementById("rating-confirm-error");
        reviewMissing=true;
        error.textContent="Напиши рецензию или сохрани оценку без неё.";
        return;
      }
      finalizeRating(id, true);
    });

    function revealCriteria(){
      var row=app.querySelector('.mt-crit-row');
      if(row)row.scrollIntoView({block:'start'});
    }
    var unlockBtn = document.getElementById("unlock-rating-btn");
    if (unlockBtn) unlockBtn.addEventListener("click", function () {
      var id = unlockBtn.getAttribute("data-manhwa-id");
      delete state.ratingView[id];
      var m=findManhwa(id);
      if(m&&DEFAULT_CRITERIA.some(function(name){return !m.criteria.some(function(c){return c.name===name;});}))beginRerating(id);
      state.unlockedIds[id] = true;
      render();
      revealCriteria();
    });

    var writeReviewBtn = document.getElementById("write-rating-review-btn");
    if (writeReviewBtn) writeReviewBtn.addEventListener("click", function () {
      var id = writeReviewBtn.getAttribute("data-manhwa-id");
      delete state.ratingView[id];
      state.unlockedIds[id] = true;
      render();
      var reviewInput = document.getElementById("rating-review");
      if (reviewInput) {
        reviewInput.focus();
        reviewInput.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    });

    app.querySelectorAll("[data-rating-view]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-manhwa-id");
        var v = btn.getAttribute("data-rating-view");
        if (v === "current") delete state.ratingView[id];
        else state.ratingView[id] = parseInt(v, 10);
        render();
      });
    });

    // Keep the selected rating button in view when there are more of them than fit.
    var activeRatingChip = app.querySelector(".mt-rating-chip.active");
    if (activeRatingChip && activeRatingChip.parentNode) {
      var strip = activeRatingChip.parentNode;
      strip.scrollLeft = activeRatingChip.offsetLeft - (strip.clientWidth - activeRatingChip.offsetWidth) / 2;
    }

    var cancelRerate = document.getElementById("cancel-rerate-btn");
    if (cancelRerate) cancelRerate.addEventListener("click", function () {
      cancelRerating(cancelRerate.getAttribute("data-manhwa-id"));
      state.error = null;
      render();
    });

    var rerateBtn = document.getElementById("rerate-btn");
    if (rerateBtn) rerateBtn.addEventListener("click", function () {
      var id = rerateBtn.getAttribute("data-manhwa-id");
      var m = findManhwa(id);
      delete state.ratingView[id];
      if (m) {
        beginRerating(id);
        state.unlockedIds[id] = true;
      }
      render();
      revealCriteria();
    });

    app.querySelectorAll("[data-emotion-pick]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-manhwa-id");
        var m = editableManhwa(id);
        if (!m) return;
        m.emotionRating = parseInt(btn.getAttribute("data-emotion-pick"), 10);
        m.emotionRatedAt = Date.now();
        save();
        render();
      });
    });

    app.querySelectorAll("[data-toggle-tag]").forEach(function (btn) {
      if (btn.hasAttribute("disabled")) return;
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-manhwa-id");
        var m = editableManhwa(id);
        if (!m) return;
        var tag = btn.getAttribute("data-toggle-tag");
        if (!m.tags) m.tags = [];
        var idx = m.tags.indexOf(tag);
        if (idx !== -1) {
          m.tags.splice(idx, 1);
        } else if (m.tags.length < 3) {
          m.tags.push(tag);
        }
        save();
        render();
      });
    });

    app.querySelectorAll("[data-alt-lang]").forEach(function (input) {
      var lang = input.getAttribute("data-alt-lang");
      input.addEventListener("input", function () {
        if (!selected) return;
        if (!selected.altTitles) selected.altTitles = { en: "", ja: "", ko: "", ru: "" };
        selected.altTitles[lang] = input.value;
        if (state.ratingDrafts[selected.id]) saveRatingDrafts();
      });
      input.addEventListener("blur", function () {
        save();
      });
    });

    var coverInput = document.getElementById("cover-url-input");
    if (coverInput) {
      coverInput.addEventListener("input", function () {
        if (!selected) return;
        selected.coverUrl = coverInput.value;
        if (state.ratingDrafts[selected.id]) saveRatingDrafts();
      });
      coverInput.addEventListener("blur", function () {
        save();
        render();
      });
    }

    var notesTextarea = document.getElementById("notes-textarea");
    if (notesTextarea) {
      notesTextarea.addEventListener("input", function () {
        if (!selected) return;
        selected.notes = notesTextarea.value;
        if (state.ratingDrafts[selected.id]) saveRatingDrafts();
      });
      notesTextarea.addEventListener("blur", function () {
        save();
      });
    }

    app.querySelectorAll("[data-add-genre]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-manhwa-id");
        var m = editableManhwa(id);
        if (!m) return;
        var genre = btn.getAttribute("data-add-genre");
        if (!m.genres) m.genres = [];
        if (m.genres.indexOf(genre) === -1) m.genres.push(genre);
        var draftEl = document.getElementById("new-genre-input");
        state.pendingGenreDraft = draftEl ? draftEl.value : "";
        save();
        render();
      });
    });

    app.querySelectorAll("[data-remove-genre]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-manhwa-id");
        var m = editableManhwa(id);
        if (!m) return;
        var genre = btn.getAttribute("data-remove-genre");
        lastUndo={kind:'genre',id:id,genre:genre,index:(m.genres||[]).indexOf(genre)};
        m.genres = (m.genres || []).filter(function (g) { return g !== genre; });
        var draftEl = document.getElementById("new-genre-input");
        state.pendingGenreDraft = draftEl ? draftEl.value : "";
        save();
        render();
      });
    });

    var addGenreBtn = document.getElementById("add-genre-btn");
    var genreInput = document.getElementById("new-genre-input");
    if (addGenreBtn) addGenreBtn.addEventListener("click", function () {
      var id = addGenreBtn.getAttribute("data-manhwa-id");
      var m = editableManhwa(id);
      var val = genreInput ? genreInput.value.trim() : "";
      if (!m || !val) return;
      if (!m.genres) m.genres = [];
      if (m.genres.indexOf(val) === -1) m.genres.push(val);
      state.pendingGenreDraft = "";
      save();
      render();
    });
    if (genreInput) genreInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && addGenreBtn) addGenreBtn.click();
    });

    app.querySelectorAll("[data-delete-crit]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (!selected) return;
        var critId = btn.getAttribute("data-delete-crit");
        var criterion=selected.criteria.find(function(c){return c.id===critId;});
        if(!canRemoveCriterion(selected.criteria,criterion))return;
        selected.criteria = selected.criteria.filter(function (c) { return c.id !== critId; });
        if(state.ratingDrafts[selected.id])saveRatingDrafts();
        save();
        render();
      });
    });

    // add criterion flow
    var startAddCrit = document.getElementById("start-add-crit");
    if (startAddCrit) startAddCrit.addEventListener("click", function () {
      state.addingCriterion = true;
      render();
      var inp = document.getElementById("new-crit-input");
      if (inp) inp.focus();
    });
    var cancelAddCrit = document.getElementById("cancel-add-crit");
    if (cancelAddCrit) cancelAddCrit.addEventListener("click", function () {
      state.addingCriterion = false;
      render();
    });
    var confirmAddCrit = document.getElementById("confirm-add-crit");
    var critInput = document.getElementById("new-crit-input");
    function submitNewCrit() {
      var val = critInput ? critInput.value.trim() : "";
      if (!val || !selected) return;
      if(selected.criteria.some(function(c){return c.name.trim().toLocaleLowerCase("ru")===val.toLocaleLowerCase("ru");})){
        critInput.setCustomValidity("Такой критерий уже есть.");
        critInput.reportValidity();
        return;
      }
      selected.criteria.push({ id: uid(), name: val, score: selected.rated&&!state.ratingDrafts[selected.id] ? 5 : null });
      state.addingCriterion = false;
      if(state.ratingDrafts[selected.id])saveRatingDrafts();
      save();
      render();
    }
    if (confirmAddCrit) confirmAddCrit.addEventListener("click", submitNewCrit);
    if(critInput)critInput.addEventListener("input",function(){critInput.setCustomValidity("");});
    if (critInput) critInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") submitNewCrit();
    });

    // export to file
    var exportBtn = document.getElementById("export-btn");
    if (exportBtn) exportBtn.addEventListener("click", function () { notifState.lastBackupAt = Date.now(); saveNotifState(); });
    if (exportBtn) exportBtn.addEventListener("click", function () {
      // Wrapped format carries award history, the activity diary, XP and
      // achievements too — a plain array (old exports) still imports fine,
      // just without those.
      var backup = {
        format: "am-tracker-backup",
        version: 9,
        exportedAt: new Date().toISOString(),
        shop: state.shop,
        shopCart: state.shopCart,
        manhwas: state.manhwas,
        awardWinners: state.awardWinners,
        awardCandidates: state.awardCandidates,
        awardEditUsed: state.awardEditUsed,
        activityLog: state.activityLog,
        totalXp: state.totalXp,
        unlockedAchievements: state.unlockedAchievements,
        winter: state.winter,
        profile: state.profile,
        uiSettings: uiSettings,
        ratingDrafts: state.ratingDrafts,
        recentOpened: state.recentOpened,
        notificationState: Object.assign({}, notifState, { chapterWatch: chapterWatch }),
        chapterDrafts: chapterDrafts,
        changelogSeenVersion: state.changelogSeenVersion
      };
      if(testProfile)backup.testProfile=true;
      var json = JSON.stringify(backup, null, 2);
      var date = new Date().toISOString().slice(0, 10);
      var filename = (testProfile?"am-tracker-test-backup-":"manhwa-tracker-backup-") + date + ".json";

      if (window.AndroidBridge && window.AndroidBridge.saveFile) {
        try {
          window.AndroidBridge.saveFile(filename, json);
        } catch (e) {
          state.error = "Ошибка нативного сохранения (AndroidBridge): " + e.message;
          render();
        }
        return;
      }

      // No native bridge (regular browser / installed PWA) — a normal file
      // download works fine here, so there is nothing to warn about.
      var blob = new Blob([json], { type: "application/json" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      // Revoking right away can cancel the download in some browsers.
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    });

    // import of reading lists from AniList (by username) or a MAL/AniList XML file
    var liUser = document.getElementById("list-import-user");
    if (liUser) liUser.addEventListener("input", function () { listImport.user = liUser.value; });
    function liFinish(source, entries) {
      var split = Features.splitKnownEntries(entries, state.manhwas);
      var cut = split.fresh.length > LIST_IMPORT_LIMIT;
      listImport.source = source; listImport.known = split.known.length; listImport.cut = cut;
      listImport.fresh = cut ? split.fresh.slice(0, LIST_IMPORT_LIMIT) : split.fresh;
      listImport.loading = false;
      listImport.error = entries.length ? "" : "В этом списке нет тайтлов.";
      render();
    }
    function liFail(message) { listImport.loading = false; listImport.fresh = []; listImport.known = 0; listImport.error = message; render(); }
    var liFetch = document.getElementById("list-import-fetch");
    if (liFetch) liFetch.addEventListener("click", function () {
      var name = String(listImport.user || "").trim().replace(/^@/, "");
      if (!name) { liFail("Введи ник на AniList."); return; }
      if (navigator.onLine === false) { liFail("Нет интернета. Подключись к сети и попробуй ещё раз."); return; }
      listImport.loading = true; listImport.error = ""; listImport.fresh = []; listImport.known = 0; render();
      var controller = new AbortController();
      var timer = setTimeout(function () { controller.abort(); }, 25000);
      fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json" }, signal: controller.signal, body: JSON.stringify({ query: LIST_IMPORT_QUERY, variables: { u: name } }) })
        .then(function (r) {
          if (r.status === 429) throw new Error("AniList просит подождать. Повтори примерно через минуту.");
          return r.json().catch(function () { throw new Error("AniList временно недоступен. Попробуй ещё раз."); });
        })
        .then(function (r) {
          if (r && r.errors && r.errors.length) {
            var msg = String(r.errors[0].message || "");
            if (/private/i.test(msg)) throw new Error("Профиль закрыт. Открой список в настройках AniList или загрузи XML-файл.");
            if (/not found/i.test(msg)) throw new Error("Пользователь «" + name + "» не найден на AniList.");
            throw new Error("AniList не отдал список. Попробуй ещё раз.");
          }
          var lists = r && r.data && r.data.MediaListCollection && r.data.MediaListCollection.lists;
          if (!Array.isArray(lists)) throw new Error("AniList не отдал список. Попробуй ещё раз.");
          var seen = {}, entries = [];
          lists.forEach(function (list) {
            (list && list.entries || []).forEach(function (en) {
              var media = en && en.media;
              if (!media || !Number.isInteger(media.id) || seen[media.id] || !media.title) return;
              seen[media.id] = true;
              var t = media.title, title = t.english || t.romaji || t.native || "";
              if (!title) return;
              entries.push({
                anilistId: media.id, title: title,
                altTitles: [t.romaji, t.english, t.native].concat(media.synonyms || []).filter(Boolean),
                alt: { en: t.english || t.romaji || "", ja: media.countryOfOrigin === "JP" ? t.native || "" : "", ko: media.countryOfOrigin === "KR" ? t.native || "" : "", ru: "" },
                type: typeFromCountryOfOrigin(media.countryOfOrigin) || "manga",
                coverUrl: media.coverImage && media.coverImage.large || "",
                coverColor: media.coverImage && media.coverImage.color || "",
                genres: (media.genres || []).map(translateAniListGenre),
                status: Features.listStatusToApp(en.status),
                progress: Math.max(0, Math.floor(Number(en.progress) || 0)),
                score: Number(en.score) > 0 ? Number(en.score) : 0
              });
            });
          });
          liFinish("AniList", entries);
        })
        .catch(function (e) { liFail(e && e.name === "AbortError" ? "AniList долго не отвечает. Попробуй ещё раз." : (e && e.message) || "Не удалось загрузить список."); })
        .then(function () { clearTimeout(timer); });
    });
    var liFileBtn = document.getElementById("list-import-file-btn");
    var liFile = document.getElementById("list-import-file");
    if (liFileBtn && liFile) {
      liFileBtn.addEventListener("click", function () { liFile.click(); });
      liFile.addEventListener("change", function () {
        var file = liFile.files && liFile.files[0];
        if (!file) return;
        if (file.size > 25 * 1024 * 1024) { liFail("Файл слишком большой. Максимум — 25 МБ."); return; }
        var reader = new FileReader();
        reader.onload = function () {
          var parsed = Features.parseMalXml(String(reader.result || ""));
          if (parsed.error === "format") { liFail("Это не похоже на экспорт MyAnimeList или AniList (XML)."); return; }
          if (parsed.error === "empty") { liFail("В файле нет манги. Выгрузи именно список манги, а не аниме."); return; }
          liFinish("Файл", parsed.entries.map(function (e) { return { title: e.title, altTitles: [], type: "manga", status: e.status, progress: e.progress, score: e.score, genres: [], coverUrl: "", alt: null, anilistId: null }; }));
        };
        reader.onerror = function () { liFail("Не удалось прочитать файл."); };
        reader.readAsText(file);
      });
    }
    var liConfirm = document.getElementById("list-import-confirm");
    if (liConfirm) liConfirm.addEventListener("click", function () {
      var source = listImport.source === "AniList" ? "AniList" : "файла MAL/AniList";
      var now = Date.now(), added = 0;
      listImport.fresh.forEach(function (e, i) {
        var m = newManhwa(e.title, e.type, e.coverUrl);
        m.status = STATUSES.some(function (st) { return st.id === e.status; }) ? e.status : "plan";
        m.createdAt = now - i;
        if (m.status === "done") m.completedAt = now;
        if (e.anilistId) m.anilistId = e.anilistId;
        if (/^#[0-9a-f]{6}$/i.test(e.coverColor || "")) m.coverColor = e.coverColor.toLowerCase();
        if (e.genres && e.genres.length) m.genres = e.genres;
        if (e.alt) m.altTitles = e.alt;
        m.notes = Features.importNote(source, e);
        state.manhwas.push(m); added++;
      });
      listImport.fresh = []; listImport.known = 0; listImport.error = ""; listImport.cut = false;
      save();
      render();
      showToast("Добавлено тайтлов: " + added);
    });
    var liCancel = document.getElementById("list-import-cancel");
    if (liCancel) liCancel.addEventListener("click", function () { listImport.fresh = []; listImport.known = 0; listImport.error = ""; render(); });

    // import from file
    var importBtn = document.getElementById("import-btn");
    var importInput = document.getElementById("import-file-input");
    if (importBtn && importInput) {
      importBtn.addEventListener("click", function () { importInput.click(); });
      importInput.addEventListener("change", function () {
        var file = importInput.files && importInput.files[0];
        if (!file) return;
        if(file.size>25*1024*1024){state.error='Файл слишком большой. Максимум — 25 МБ.';render();return;}
        var reader = new FileReader();
        reader.onload = async function () {
          try {
            var parsed = JSON.parse(reader.result);
            if(!testProfile&&parsed&&parsed.testProfile===true){
              state.error="Эту резервную копию можно открыть только в тестовом профиле.";render();return;
            }
            var manhwas, awardWinners, awardCandidates, awardEditUsed, hasAwards;
            var activityLog = null, hasLog = false;
            var totalXp = null, unlockedAchievements = null, hasProgress = false;
            var winter = null, hasWinter = false;
            var profile = null;
            var shopCart = null, hasShopCart = false;
            var uiBackup = null, hasUiBackup = false;
            var ratingDraftBackup = null, hasRatingDraftBackup = false;
            var recentOpenedBackup = null, hasRecentOpenedBackup = false;
            var notificationBackup = null, hasNotificationBackup = false;
            var chapterDraftBackup = null, hasChapterDraftBackup = false;
            var changelogSeenBackup = null, hasChangelogSeenBackup = false;
            var rawList;

            if (Array.isArray(parsed)) {
              // Legacy export (pre-v2) — titles only, no award history in the file.
              rawList = parsed;
              hasAwards = false;
            } else if (isPlainObject(parsed) && Array.isArray(parsed.manhwas)) {
              rawList = parsed.manhwas;
              awardWinners = parsed.awardWinners;
              awardCandidates = sanitizeMonthMap(parsed.awardCandidates, Array.isArray);
              awardEditUsed = isPlainObject(parsed.awardEditUsed) ? parsed.awardEditUsed : {};
              hasAwards = Object.prototype.hasOwnProperty.call(parsed,'awardWinners') ||
                Object.prototype.hasOwnProperty.call(parsed,'awardCandidates') ||
                Object.prototype.hasOwnProperty.call(parsed,'awardEditUsed');
              if (Array.isArray(parsed.activityLog)) {
                activityLog = sanitizeImportedActivityLog(parsed.activityLog);
                hasLog = true;
              }
              // v4+: XP and achievements travel with the backup.
              if (typeof parsed.totalXp === "number" && isFinite(parsed.totalXp) && parsed.totalXp >= 0) {
                totalXp = Math.floor(parsed.totalXp);
                unlockedAchievements = sanitizeImportedAchievements(parsed.unlockedAchievements);
                hasProgress = true;
              }
              if (isPlainObject(parsed.winter)) { winter=sanitizeImportedWinter(parsed.winter);hasWinter=true; }
              // v5+: nickname, bio and avatar.
              if (isPlainObject(parsed.profile)) profile = sanitizeProfile(parsed.profile);
              if (Array.isArray(parsed.shopCart)) {
                shopCart=Array.from(new Set(parsed.shopCart.filter(function(id){return typeof id==='string'&&!!Features.shopItem(id);}))).slice(0,100);
                hasShopCart=true;
              }
              if (isPlainObject(parsed.uiSettings)) { uiBackup=sanitizeUiSettings(parsed.uiSettings);hasUiBackup=true; }
              if (isPlainObject(parsed.ratingDrafts)) { ratingDraftBackup=parsed.ratingDrafts;hasRatingDraftBackup=true; }
              if (isPlainObject(parsed.recentOpened)) { recentOpenedBackup=parsed.recentOpened;hasRecentOpenedBackup=true; }
              if (isPlainObject(parsed.notificationState)) { notificationBackup=parsed.notificationState;hasNotificationBackup=true; }
              if (isPlainObject(parsed.chapterDrafts)) { chapterDraftBackup=parsed.chapterDrafts;hasChapterDraftBackup=true; }
              if (typeof parsed.changelogSeenVersion==='string'||parsed.changelogSeenVersion===null) { changelogSeenBackup=parsed.changelogSeenVersion;hasChangelogSeenBackup=true; }
            } else {
              throw new Error("bad format");
            }

            var cleaned = sanitizeImportedManhwas(rawList);
            manhwas = cleaned.list;
            // The file had entries, but none of them were usable — that's a wrong
            // or badly damaged file, not an empty library.
            if (rawList.length > 0 && manhwas.length === 0) throw new Error("bad format");

            var confirmMsg = "Заменить текущий список (" + state.manhwas.length +
              ") данными из файла (" + manhwas.length + ")? Текущие оценки" +
              (hasAwards ? ", награды" : "") + (hasLog ? ", дневник активности" : "") +
              (hasProgress ? ", XP и достижения" : "") + (hasWinter ? ", прогресс зимнего события" : "") + " будут удалены.";
            if (cleaned.skipped > 0) {
              confirmMsg += " Повреждённых записей пропущено: " + cleaned.skipped + ".";
            }
            if (!hasAwards) {
              confirmMsg += " В этом файле нет данных о наградах (старый формат бэкапа) — награды останутся как есть.";
            } else if (!hasLog) {
              confirmMsg += " В этом файле нет дневника активности (более старый бэкап) — текущий дневник останется как есть.";
            }
            if (hasAwards && !hasProgress) {
              confirmMsg += " В этом файле нет XP и достижений (более старый бэкап) — они останутся как есть.";
            }

            var replace = await previewBackup(file.name,parsed,manhwas,cleaned.skipped,confirmMsg);
            if (!replace) return;
            if (replace) {
              state.ratingDrafts = {};
              saveRatingDrafts();
              chapterDrafts=Object.create(null);persistChapterDrafts();
              journalView={};
              state.manhwas = manhwas;
              if (hasAwards) {
                state.awardWinners = normalizeWinners(awardWinners);
                state.awardCandidates = awardCandidates;
                state.awardEditUsed = awardEditUsed;
              }
              if (hasLog) state.activityLog = activityLog;
              if (hasWinter) { state.winter=winter; saveWinter(); }
              if (hasShopCart) { state.shopCart=shopCart; saveShopCart(); }
              if (hasUiBackup) { uiSettings=uiBackup; applyUiSettings(); persistKey(UI_SETTINGS_KEY,uiSettings).catch(function(){}); }
              if (hasRecentOpenedBackup) {
                state.recentOpened=Object.create(null);
                Object.keys(recentOpenedBackup).slice(0,5000).forEach(function(id){
                  var stamp=Number(recentOpenedBackup[id]);
                  if (manhwas.some(function(m){return String(m.id)===String(id);})&&Number.isFinite(stamp)&&stamp>0)state.recentOpened[id]=stamp;
                });
                saveRecentOpened();
              }
              if (hasNotificationBackup) {
                function cleanNoticeMap(map){
                  var out=Object.create(null);if(!isPlainObject(map))return out;
                  Object.keys(map).slice(0,200).forEach(function(key){var value=Number(map[key]);if(key.length<=160&&Number.isFinite(value)&&value>0)out[key]=value;});
                  return out;
                }
                notifState={seen:cleanNoticeMap(notificationBackup.seen),dismissed:cleanNoticeMap(notificationBackup.dismissed),
                  lastBackupAt:Number.isFinite(Number(notificationBackup.lastBackupAt))?Number(notificationBackup.lastBackupAt):0};
                chapterWatch={};
                if(isPlainObject(notificationBackup.chapterWatch))Object.keys(notificationBackup.chapterWatch).slice(0,100).forEach(function(id){
                  var item=notificationBackup.chapterWatch[id];
                  if(/^\d+$/.test(id)&&isPlainObject(item))chapterWatch[id]={count:Math.max(0,Math.floor(Number(item.count)||0)),checked:Math.max(0,Number(item.checked)||0),changed:Math.max(0,Number(item.changed)||0)};
                });
                saveNotifState();
              }
              if (hasRatingDraftBackup) {
                state.ratingDrafts={};
                await persistKey(RATING_DRAFTS_KEY,ratingDraftBackup).catch(function(){});
                await loadRatingDrafts();
              }
              if (hasChapterDraftBackup) {
                try{appLocalStorage().setItem(CHAPTER_DRAFTS_KEY,JSON.stringify(chapterDraftBackup));loadChapterDrafts();}catch(e){chapterDraftSaveFailed=true;}
              }
              if (hasChangelogSeenBackup) { state.changelogSeenVersion=changelogSeenBackup;persistChangelogSeen(changelogSeenBackup); }
              if (hasProgress) {
                state.totalXp = totalXp;
                state.shop=Features.cleanShop(parsed.shop === undefined ? state.shop : parsed.shop,totalXp+((state.winter&&state.winter.coins)||0));saveShop();
                state.unlockedAchievements = unlockedAchievements;
              }
              if (profile) {
                state.profile = profile;
                saveProfile();
              }
              state.selectedId = null;
              state.error = null;
              save();
              if (hasAwards) saveAwards();
              if (hasLog) saveActivityLog();
              if (hasProgress) {
                saveXp();
                saveAchievements();
              }
              await Promise.all(Object.keys(storageWrites).map(function(k){return storageWrites[k].catch(function(){});}));
              render();
              if(!Object.keys(failedWrites).length)showToast('Резервная копия восстановлена на устройстве');
            }
          } catch (e) {
            state.error = "Не удалось прочитать файл — проверь, что это резервная копия из этого приложения.";
            render();
          }
        };
        reader.onerror=function(){state.error='Не удалось прочитать файл. Попробуй выбрать его ещё раз.';render();};
        reader.readAsText(file);
        importInput.value = "";
      });
    }
  }

  // Single "go back" action for the in-app ← buttons — closes whichever
  // "sub-page" is currently open, innermost first.
  function goBack(returnToLibrary) {
    if(state.accountSettings&&state.profileEdit&&!state.selectedId&&!state.showChangelog){document.getElementById('prof-back').click();return;}
    if(profileIsDirty()&&!leavingProfile){leaveAction=goBack;document.getElementById('profile-leave-dialog').showModal();return;}
    if(winterSubview&&state.tab==='journey'&&!state.showChangelog&&!state.selectedId){navigateWinter('winter-top');return;}
    if(state.tab==='catalog'&&catalog.detail&&!state.selectedId){closeCatalogDetails();return;}
    if(state.accountSettings && !state.selectedId && !state.showChangelog){closeAccountSettings();return;}
    if (state.shopOpen && !state.selectedId) { closeProfileShop(); return; }
    if (state.shareCard) { closeShareCard(); render(); return; }
    if (state.awardPreview) { state.awardPreview = null; render(); return; }
    if (state.revealManhwaId) {
      state.revealManhwaId = null;
      render();
      return;
    }
    if (state.showChangelog) {
      state.showChangelog = false;
      render();
      return;
    }
    if (state.selectedId) {
      if(returnToLibrary!==true&&winterAppearance()&&usability.detailSection!=='rating'){
        selectDetailSection('rating');
        window.scrollTo(0,0);
        return;
      }
      delete state.unlockedIds[state.selectedId];
      saveRatingDrafts();
      delete state.ratingView[state.selectedId];
      state.selectedId = null;
      state.addingCriterion = false;
      state.pendingGenreDraft = "";
      state.candidatePanelOpen = false;
      state.statusPickerOpen = false;
      render();
      window.scrollTo(0,usability.returnScroll||0);
    }
  }

  if(window.AndroidBridge){
    window.AMAndroidGoBack=function(){
      if(document.querySelector('dialog[open]'))return window.AMNativeFallbackBack();
      var menu=document.querySelector('.mt-library-menu[open] .mt-collection-tools[open], .mt-menu-reading[open]') ||
        document.querySelector('.mt-library-menu[open], .mt-bulk-dock>details[open]');
      if(menu){menu.open=false;return true;}
      if(winterSubview&&state.tab==='journey'){navigateWinter('winter-top');return true;}
      if(state.journeyUI.archiveEvent){state.journeyUI.archiveEvent=null;render();return true;}
      if(state.selectedId||state.showChangelog||state.shopOpen||state.accountSettings||
        state.shareCard||state.awardPreview||state.revealManhwaId||state.profileEdit||
        (state.tab==='catalog'&&catalog.detail)){
        if(state.profileEdit&&!profileIsDirty()&&!state.accountSettings){state.profileEdit=false;state.profileDraft=null;render();}
        else goBack();
        return true;
      }
      if(state.tab==='library'){
        if(state.showSearch&&!libraryUI.compare&&!libraryUI.bulk&&document.getElementById('search-input')){
          document.getElementById('toggle-search').click();return true;
        }
        var close=document.querySelector('#compare-close, #cancel-add-manhwa, #bulk-done');
        if(close){
          close.click();
          return true;
        }
      }
      if(state.tab!=='library'){document.querySelector('[data-tab="library"]').click();return true;}
      return false;
    };
  }

  /* ---------- bridge for sync.js ---------- */

  function readKey(key) {
    if (idbAvailable) return idbGet(key).catch(function () { return undefined; });
    return new Promise(function (resolve) {
      try { var raw = appLocalStorage().getItem(key); resolve(raw ? JSON.parse(raw) : undefined); }
      catch (e) { resolve(undefined); }
    });
  }

  function wipeLocalData() {
    libraryUI={collection:'',bulk:false,selected:[],compare:false,compareIds:[]};lastUndo=null;
    chapterDrafts=Object.create(null);persistChapterDrafts();journalView={};
    if(state.journeyUI.discoveryAbort)state.journeyUI.discoveryAbort.abort();
    state.journeyUI.discoveryAbort=null;
    state.journeyUI={mood:"",genre:"",type:"",duelGenre:"",pick:0,section:"achievements",results:[],previousPair:[]};
    state.shopCart=[];state.shopCartOpen=false;saveShopCart();
    state.manhwas = [];
    state.ratingDrafts = {};
    state.recentOpened = {};
    saveRecentOpened();
    state.awardPreview = null;
    closeShareCard();
    state.awardWinners = {};
    state.awardCandidates = {};
    state.awardEditUsed = {};
    state.activityLog = [];
    state.shop = {}; state.shopOpen=false; state.accountSettings=false; state.shopPreview=null; state.shopNotice="";
    state.totalXp = 0;
    state.unlockedAchievements = {};
    state.winter = {opened:[],flakes:0,coins:0,freezes:0,owned:[],boosts:[],purchases:{},streak:0,lastDay:"",maxStreak:0,collected:0,spent:0,doubleNext:false,milestones:[],history:[],pouchClaimedAt:0};
    chapterWatch={};
    saveNotifState();
    state.profile = emptyProfile(); // another person's nickname/avatar must not leak into a different accoun
    state.selectedId = null;
    applyingRemote = true;
    try {
      save();
      saveShop();
      saveProfile();
      saveAwards();
      saveActivityLog();
      saveXp();
      saveAchievements();
      saveWinter();
    } finally { applyingRemote = false; }
    render();
  }

  window.AMApp = {
    titles: function () { return state.manhwas; },
    awards: function () { return { w: state.awardWinners, c: state.awardCandidates, e: state.awardEditUsed }; },
    progress: function () { return { x: state.totalXp, a: state.unlockedAchievements, shop: state.shop, w: state.winter }; },
    log: function () { return state.activityLog; },
    profile: function () { return state.profile; },
    sanitizeProfile: sanitizeProfile,
    goalRewardXp: Features.goalRewardXp, cleanShop: Features.cleanShop, mergeShop: Features.mergeShop,
    sanitizeTitle: function (obj) { return sanitizeImportedManhwa(obj, {}); },
    loadMeta: function () { return readKey(SYNC_META_KEY); },
    saveMeta: function (meta) { return persistKey(SYNC_META_KEY, meta); },
    wipeLocal: wipeLocalData,

    // Writes changes that arrived from the cloud into the app. Goes straight to
    // storage (not through save()) so it neither re-runs achievements nor
    // triggers another sync.
    commit: function (ch) {
      applyingRemote = true;
      try {
        var del = {}, put = {};
        ch.titles.del.forEach(function (id) { del[id] = true; });
        ch.titles.put.forEach(function (o) { put[String(o.id)] = o; });
        if (ch.titles.del.length || ch.titles.put.length) {
          var placed = {};
          var next = [];
          state.manhwas.forEach(function (m) {
            var id = String(m.id);
            if (del[id]) return;
            if (put[id]) { next.push(put[id]); placed[id] = true; } else next.push(m);
          });
          ch.titles.put.forEach(function (o) { if (!placed[String(o.id)]) next.push(o); });
          state.manhwas = next;
          goalsRevision++;
          persistKey(STORAGE_KEY, state.manhwas).catch(function () {});
        }
        if (ch.awards) {
          state.awardWinners = normalizeWinners(ch.awards.w || {});
          state.awardCandidates = ch.awards.c || {};
          state.awardEditUsed = ch.awards.e || {};
          saveAwards();
        }
        if (ch.progress) {
          state.winter = Object.assign({}, state.winter, ch.progress.w || {});
          var nextShop=Features.cleanShop(ch.progress.shop,(ch.progress.x||0)+((state.winter&&state.winter.coins)||0));
          if(Object.keys(state.shop).some(function(id){return !nextShop[id];}))state.shopNotice='Покупки сверены между устройствами. Оформление сверх доступного баланса не списано — его можно купить позже.';
          state.shop=nextShop;saveShop();
          state.totalXp = ch.progress.x || 0;
          state.unlockedAchievements = ch.progress.a || {};
          saveXp();
          saveAchievements();
          saveWinter();
        }
        if (ch.profile) {
          state.profile = sanitizeProfile(ch.profile);
          saveProfile();
        }
        if (ch.logReset || ch.logAdd.length) {
          var log = ch.logReset ? [] : state.activityLog.slice();
          log = log.concat(ch.logAdd).sort(function (x, y) { return x.ts - y.ts; });
          if (log.length > ACTIVITY_LOG_MAX) log = log.slice(log.length - ACTIVITY_LOG_MAX);
          state.activityLog = log;
          saveActivityLog();
        }
        render();
      } finally { applyingRemote = false; }
    }
  };

  var waitingWorker=null, updateMessage='', updateRequested=false;
  function patchDataStatus(){
    var el=document.getElementById('data-status');if(!el)return;
    var st=window.AMSync&&window.AMSync.getStatus?window.AMSync.getStatus():{};
    var text=Object.keys(failedWrites).length?'Не всё сохранено — повтори сохранение в уведомлении':pendingStorageWrites?'Сохраняем на устройстве…':'Сохранено на устройстве';
    if(st.signedIn)text+=' · '+acctStatusShort(st);
    el.textContent=text;
    patchDataHealth(st);
  }
  function patchUpdateNotice(){
    var el=document.getElementById('update-notice');if(!el)return;
    el.innerHTML=waitingWorker?'<aside class="mt-update-notice" role="status"><span>'+escapeHtml(updateMessage||'Доступна новая версия AM-Tracker. Нажми кнопку ниже, чтобы обновиться.')+'</span><button class="mt-update-action" id="apply-update"'+(updateRequested?' disabled':'')+'>Обновить сейчас</button></aside>':'';
    var btn=document.getElementById('apply-update');if(btn)btn.onclick=applyAppUpdate;
  }
  async function applyAppUpdate(){
    if(!waitingWorker)return;
    if(profileIsDirty()||state.addingManhwa||state.acct.open||document.querySelector('#chapter-quick-dialog[open]')||state.selectedId){updateMessage='Сначала закончи ввод и вернись в библиотеку. Черновики останутся на устройстве.';patchUpdateNotice();return;}
    await Promise.all(Object.keys(storageWrites).map(function(k){return storageWrites[k].catch(function(){});}));
    if(Object.keys(failedWrites).length||chapterDraftSaveFailed||pendingStorageWrites){updateMessage='Сначала сохрани данные: есть незавершённое или неудачное сохранение.';patchUpdateNotice();return;}
    updateRequested=true;updateMessage='Устанавливаю обновление…';patchUpdateNotice();waitingWorker.postMessage({type:'SKIP_WAITING'});
  }
  function renderTestLogin(checking,message){
    var app=document.getElementById('app'),fromSettings=false,waiting=checking?' disabled':'';
    try{fromSettings=window.sessionStorage.getItem(TEST_ENTRY_KEY)==='1';}catch(error){}
    app.innerHTML='<main class="mt-test-login" aria-labelledby="test-login-title"><header><span class="mt-test-label"><i></i> AM Tracker</span>'+
      '<h1 id="test-login-title">Вход в тестовый профиль</h1><p>'+(fromSettings?'Введи тестовый логин и пароль, которые тебе выдали.':'Открыть тестовый профиль можно из настроек приложения.')+'</p></header>'+
      (fromSettings?'<form id="mt-test-login-form"><label>Логин<input class="mt-input" type="email" name="email" autocomplete="username" required'+waiting+'></label>'+
      '<label>Пароль<input class="mt-input" type="password" name="password" autocomplete="current-password" required'+waiting+'></label>'+
      '<p id="mt-test-login-status" role="status">'+escapeHtml(message||(checking?'Проверяем сохранённый вход…':''))+'</p>'+
      '<button class="mt-primary-btn" type="submit"'+waiting+'>Войти</button></form>':'')+
      '<a class="mt-ghost-btn" href="?settings=1">← К настройкам</a></main>';
    var form=document.getElementById('mt-test-login-form'),status=document.getElementById('mt-test-login-status');
    app.querySelector('a').addEventListener('click',function(){
      try{window.sessionStorage.removeItem(TEST_ENTRY_KEY);}catch(error){}
    });
    if(!form)return;
    form.onsubmit=async function(event){
      event.preventDefault();
      if(checking)return;
      var button=form.querySelector('button[type="submit"]');
      if(button.disabled)return;
      var password=form.elements.password;
      button.disabled=true;status.textContent='Проверяем вход…';
      try{
        var signedIn=await window.AMTestProfileAuth.signIn(form.elements.email.value.trim(),password.value);
        password.value='';
        if(signedIn){
          try{window.sessionStorage.removeItem(TEST_ENTRY_KEY);}catch(error){}
          startApp();return;
        }
        status.textContent='У этого аккаунта нет доступа к тестовому профилю.';
      }catch(error){
        password.value='';
        status.textContent=error.message||'Не удалось войти. Проверь подключение и повтори попытку.';
      }
      button.disabled=false;
      password.focus();
    };
  }

  /* ---------- boot ---------- */
  if(window.visualViewport){
    function updateVisibleViewport(){
      var viewport=window.visualViewport,root=document.documentElement;
      root.style.setProperty('--app-visible-height',Math.round(viewport.height)+'px');
      root.style.setProperty('--app-visible-top',Math.round(viewport.offsetTop)+'px');
      root.classList.toggle('mt-keyboard-open',window.innerHeight-viewport.height>140&&viewport.scale===1);
    }
    var viewportFrame=0;
    function scheduleViewportUpdate(){
      if(viewportFrame)return;
      viewportFrame=requestAnimationFrame(function(){
        viewportFrame=0;
        updateVisibleViewport();
        var input=document.activeElement;
        if(!input || !input.matches('#new-title-input,#new-cover-input'))return;
        var panel=input.closest('.mt-add-fields');
        var area=panel.getBoundingClientRect(),box=input.getBoundingClientRect();
        if(box.bottom>area.bottom-6)panel.scrollTop+=box.bottom-area.bottom+6;
        else if(box.top<area.top+6)panel.scrollTop+=box.top-area.top-6;
      });
    }
    window.visualViewport.addEventListener('resize',scheduleViewportUpdate);
    window.visualViewport.addEventListener('scroll',scheduleViewportUpdate);
    updateVisibleViewport();
  }
  window.addEventListener('beforeunload',function(e){if(profileIsDirty()){e.preventDefault();e.returnValue='';}});
  function startApp(){
    loadUsability();
    loadNotifState();
    loadCatalogFilters();
    document.addEventListener('am-tracker:launchend',function(){
      if(!state.accountSettings&&document.getElementById('data-status'))maybeShowWinterAdventPrompt();
    });
    load().then(function(){
      return Promise.all([loadUiSettings(),loadProfile(),loadShop(),loadRatingDrafts(),loadRecentOpened()]);
    }).then(loadChapterDrafts).then(initTestProfile).then(function(){if(Features.winterWindow(Date.now()).active)updateWinterStreak();}).then(async function(){
      if(!testProfile&&await loadSharedDesignTitle())return;
      var now=new Date();
      state.sortMode=uiSettings.defaultSort;
      var settingsLink=!testProfile&&new URLSearchParams(window.location.search).get('settings')==='1';
      if(settingsLink){
        state.tab='profile';state.accountSettings=true;
        var url=new URL(window.location.href);url.searchParams.delete('settings');window.history.replaceState(null,'',url.href);
      }else if(uiSettings.startTab!=='auto'){
        state.tab=uiSettings.startTab;
      }else if(uiSettings.giftStartup&&Features.winterWindow(now.getTime()).active&&!winterPromptDeferred(now)&&!(state.winter.opened||[]).includes(now.getDate())){
        state.tab='journey';state.journeyUI.section='winter';
      }
      render();
    }).catch(function () { render(); }).then(function () {
      if(!state.accountSettings)maybeShowWinterAdventPrompt();
      checkChapterUpdates();
      window.setInterval(updateReminderBadge,60000);
      document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible'){refreshAnnualSeason();updateReminderBadge();checkChapterUpdates();}});
      document.dispatchEvent(new Event('am-tracker:ready'));
      if (!window.AMSync) return;
      // Restoring auth emits several status changes. Keep the library and open forms mounted.
      window.AMSync.onStatus(function (st, prev) {
        if ((state.accountSettings || state.tab === 'profile' || state.tab === 'journey') &&
            !state.selectedId && !state.addingManhwa && !state.showChangelog &&
            (st.signedIn !== prev.signedIn || st.verified !== prev.verified || st.owner !== prev.owner)) {
          render();
          return;
        }
        patchAcctStatus(st);
      });
      window.AMSync.start(window.AMApp);
    });
  }

  if(testProfile){
    window.addEventListener('pagehide',function(){document.getElementById('app').style.visibility='hidden';});
    window.addEventListener('pageshow',function(event){if(event.persisted)window.location.reload();});
    function showLogin(message){
      renderTestLogin(false,message);
      document.dispatchEvent(new Event('am-tracker:ready'));
    }
    var auth=window.AMTestProfileAuth;
    if(auth)auth.restore().then(function(signedIn){
      if(signedIn)startApp();
      else showLogin();
    }).catch(function(error){showLogin(error.message);});
    else showLogin('Сервис входа недоступен. Обнови приложение.');
  }else startApp();

  // IndexedDB is "best effort" by default: under storage pressure the browser
  // may evict it. Ask for persistent storage; silently ignored if unsupported.
  try {
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(function () {});
    }
  } catch (e) {}

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener('controllerchange',function(){if(updateRequested)window.location.reload();});
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("service-worker.js").then(function(reg){
        function check(){if(reg.waiting&&navigator.serviceWorker.controller){waitingWorker=reg.waiting;patchUpdateNotice();}}
        function warmOptionalAssets(){
          var worker=navigator.serviceWorker.controller||reg.active;
          if(worker&&worker.state==='activated')worker.postMessage({type:'CACHE_OPTIONAL_ASSETS'});
        }
        check();
        navigator.serviceWorker.addEventListener('controllerchange',warmOptionalAssets);
        if(window.requestIdleCallback)window.requestIdleCallback(warmOptionalAssets,{timeout:8000});
        else setTimeout(warmOptionalAssets,5000);
        reg.addEventListener('updatefound',function(){var worker=reg.installing;if(worker)worker.addEventListener('statechange',check);});
        document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible')reg.update().catch(function(){});});
      }).catch(function () {});
    });
  }


})();
