var CACHE_PREFIX = "manhwa-tracker-v";
var CACHE_NAME = CACHE_PREFIX + "276";

// The Firebase SDK files are versioned, immutable URLs, so they get their own
// long-lived cache (surviving app updates) and are served cache-first. That lets
// sign-in and sync load offline after the first visit.
var FIREBASE_CACHE = "manhwa-tracker-firebase-sdk";
var FIREBASE_PREFIX = "https://www.gstatic.com/firebasejs/";

// Without these the app can't start, so a failed download aborts the install
// (the previous service worker and cache then keep running untouched).
var CORE_ASSETS = [
  "./cover-art.css",
  "./",
  "./index.html",
  "./launch.js",
  "./test-profile.js",
  "./test-profile.css",
  "./launch.css",
  "./styles.css",
  "./design.css", "./redesign.css",
  "./halloween.css",
  "./winter.css",
  "./assets/winter-globe.svg",
  "./icons/mark.svg",
  "./icons/icon-winter-temp.svg",
  "./icons/icon-winter-temp-maskable.svg",
  "./app.js",
  "./features.js",
  "./firebase-config.js",
  "./supabase-config.js",
  "./supabase-auth.js",
  "./supabase-diagnostics.js",
  "./supabase-remote.js",
  "./sync.js",
  "./manifest.json"
];

// Nice to have offline, but a missing icon must never block an update.
var OPTIONAL_ASSETS = [
  "./assets/shop/profile/badge-owner.svg",
  "./assets/shop/halloween-profile/badge-h26-pumpkin.svg",
  "./assets/shop/halloween-profile/badge-h26-bat.svg",
  "./assets/shop/halloween-profile/badge-h26-keeper.svg",
  "./assets/shop/halloween-profile/frame-h26-thorns.svg",
  "./assets/shop/halloween-profile/frame-h26-spectral.svg",
  "./assets/shop/halloween-profile/theme-h26-harvest.svg",
  "./assets/shop/halloween-profile/theme-h26-manor.svg",
  "./assets/shop/achievement-profile/theme-last-station.svg",
  "./assets/shop/achievement-profile/theme-ceremony-hall.svg",
  "./assets/shop/achievement-profile/theme-endless-archive.svg",
  "./assets/shop/achievement-profile/frame-two-views.svg",
  "./assets/shop/achievement-profile/frame-everlight.svg",
  "./assets/shop/achievement-profile/badge-editorial-column.svg",
  "./assets/shop/achievement-profile/badge-master-index.svg",
  "./assets/shop/profile/theme-slate.svg",
  "./assets/shop/profile/badge-dragon-mark.svg",
  "./assets/shop/profile/theme-rose.svg",
  "./assets/shop/profile/theme-gold.svg",
  "./assets/shop/profile/theme-aurora.svg",
  "./assets/shop/profile/theme-ink.svg",
  "./assets/shop/profile/theme-lavender.svg",
  "./assets/shop/profile/theme-seafoam.svg",
  "./assets/shop/profile/frame-frost.svg",
  "./assets/shop/profile/frame-petals.svg",
  "./assets/shop/profile/frame-eclipse.svg",
  "./assets/shop/profile/frame-silver.svg",
  "./assets/shop/profile/frame-chalk.svg",
  "./assets/shop/profile/frame-copper.svg",
  "./assets/shop/profile/frame-denim.svg",
  "./assets/shop/profile/frame-lilac.svg",
  "./assets/shop/profile/badge-legend.svg",
  "./assets/shop/profile/badge-quill.svg",
  "./assets/shop/profile/badge-sakura.svg",
  "./assets/shop/profile/badge-moon.svg",
  "./assets/shop/profile/badge-tea.svg",
  "./assets/shop/profile/badge-compass.svg",
  "./assets/shop/profile/badge-spark.svg",
  "./assets/shop/profile/badge-bookmark.svg",
  "./assets/shop/profile/badge-dreamer.svg",
  "./assets/shop/profile/badge-explorer.svg",
  "./assets/shop/profile/badge-night.svg",
  "./assets/shop/profile/badge-phoenix.svg",
  "./assets/shop/profile/frame-crown.svg",
  "./assets/shop/profile/frame-orbit.svg",
  "./assets/shop/profile/frame-prism.svg",
  "./assets/shop/profile/theme-coffee.svg",
  "./assets/shop/profile/theme-dusk.svg",
  "./assets/shop/profile/theme-ocean.svg",
  "./assets/shop/winter-profile/badge-w26-advent-crown.svg",
  "./assets/shop/winter-profile/badge-w26-advent-gift.svg",
  "./assets/shop/winter-profile/badge-w26-advent-snow.svg",
  "./assets/shop/winter-profile/badge-w26-advent-star.svg",
  "./assets/shop/winter-profile/badge-w26-keeper.svg",
  "./assets/shop/winter-profile/badge-w26-snowflake.svg",
  "./assets/shop/winter-profile/badge-w26-star.svg",
  "./assets/shop/winter-profile/badge-winter-bars.svg",
  "./assets/shop/winter-profile/badge-winter-flower.svg",
  "./assets/shop/winter-profile/badge-winter-newyear-night.svg",
  "./assets/shop/winter-profile/frame-w26-advent-candle.svg",
  "./assets/shop/winter-profile/frame-w26-advent-frost.svg",
  "./assets/shop/winter-profile/frame-w26-fireworks.svg",
  "./assets/shop/winter-profile/frame-w26-frost.svg",
  "./assets/shop/winter-profile/frame-w26-garland.svg",
  "./assets/shop/winter-profile/frame-winter-rose.svg",
  "./assets/shop/winter-profile/frame-winter-sparkler.svg",
  "./assets/shop/winter-profile/frame-winter-throne.svg",
  "./assets/shop/winter-profile/theme-w26-advent-frost.svg",
  "./assets/shop/winter-profile/theme-w26-advent-garland.svg",
  "./assets/shop/winter-profile/theme-w26-advent-night.svg",
  "./assets/shop/winter-profile/theme-w26-midnight.svg",
  "./assets/shop/winter-profile/theme-w26-newyear.svg",
  "./assets/shop/winter-profile/theme-w26-winter.svg",
  "./assets/shop/winter-profile/theme-winter-aurora.svg",
  "./assets/shop/winter-profile/theme-winter-fireworks.svg",
  "./assets/shop/winter-profile/theme-winter-queen.svg",
  "./assets/shop/halloween-harvest.svg",
  "./assets/shop/halloween-manor.svg",
  "./assets/shop/halloween-pumpkin.svg",
  "./assets/shop/halloween-bat.svg",
  "./assets/shop/halloween-keeper.svg",
  "./assets/shop/winter-valley.svg",
  "./assets/shop/winter-night.svg",
  "./assets/shop/winter-snowflake.svg",
  "./assets/shop/winter-star.svg",
  "./assets/shop/winter-keeper.svg",
  "./assets/shop/winter-flower.svg",
  "./assets/shop/winter-rose.svg",
  "./assets/shop/winter-aurora.svg",
  "./assets/shop/winter-bars.svg",
  "./assets/shop/winter-throne.svg",
  "./assets/shop/winter-fireworks.svg",
  "./assets/shop/winter-sparkler.svg",
  "./assets/shop/winter-newyear-night.svg",
  "./assets/shop/winter-queen.svg",
  "./assets/shop/winter-midnight-set.svg",
  "./assets/shop/winter-advent-chest.svg",
  "./assets/shop/badge-w26-advent-crown.svg",
  "./assets/shop/badge-w26-advent-gift.svg",
  "./assets/shop/badge-w26-advent-snow.svg",
  "./assets/shop/badge-w26-advent-star.svg",
  "./assets/ui/snowflake.svg",
  "./assets/ui/chest.svg",
  "./assets/shop/theme-freefall.webp",
  "./assets/shop/frame-freefall.webp",
  "./assets/shop/theme-rain.webp",
  "./assets/shop/theme-forest.webp",
  "./assets/shop/frame-tide.webp",
  "./assets/shop/frame-vine.webp",
  "./assets/shop/badge-fox.webp",
  "./assets/shop/badge-dragon.webp",
  "./assets/shop/celestial-library.webp",
  "./assets/shop/celestial-frame.webp",
  "./assets/shop/lantern-garden.webp",
  "./icons/icon-v81-192.png",
  "./icons/icon-v81-512.png",
  "./icons/maskable-v81-512.png",
  "./icons/apple-touch-v81.png",
  "./icons/apple-touch-icon.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png"
];


// How long to wait for the network before falling back to the cached copy.
var NETWORK_TIMEOUT_MS = 4000;

// cache: "reload" skips the browser's HTTP cache. GitHub Pages sends
// max-age=600, so a plain cache.addAll() could store 10-minute-old files.
function fetchFresh(url) {
  return fetch(new Request(url, { cache: "reload" })).then(function (response) {
    if (!response || !response.ok) throw new Error(url + " -> " + (response && response.status));
    return response;
  });
}

function offlineResponse() {
  return new Response("", { status: 503, statusText: "Offline" });
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      // Install only the assets required to launch the app. Optional artwork is
      // cached naturally on first use by the network-first fetch handler below.
      // This avoids dozens of simultaneous requests delaying SW installation.
      return Promise.all(CORE_ASSETS.map(function (url) {
        return fetchFresh(url).then(function (response) { return cache.put(url, response); });
      }));
    })
  );
  // Existing tabs keep their version until the user accepts the update.
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys
          .filter(function (key) { return key !== CACHE_NAME && key.indexOf(CACHE_PREFIX) === 0 && /^\d+$/.test(key.slice(CACHE_PREFIX.length)); })
          .map(function (key) { return caches.delete(key); })
      );
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET") return;

  // Only manage our own files. Fonts, AniList covers and
  // API calls go straight to the network as if there were no service worker,
  // so offline they fail normally instead of via a broken respondWith().
  if (request.url.indexOf(FIREBASE_PREFIX) === 0) {
    event.respondWith(
      caches.open(FIREBASE_CACHE).then(function (cache) {
        return cache.match(request).then(function (cached) {
          if (cached) return cached;
          return fetch(request).then(function (response) {
            if (response && response.ok) cache.put(request, response.clone());
            return response;
          });
        });
      })
    );
    return;
  }

  if (!request.url.startsWith(self.registration.scope)) return;

  // Network first: online, every launch gets the latest files (no more
  // "the update only appears on the second open"). Offline or on a slow
  // connection, the cached copy is served instead.
  var network = fetch(request.url, { cache: "no-cache" }).then(function (response) {
    if (response && response.ok && response.type === "basic") {
      var copy = response.clone();
      caches.open(CACHE_NAME).then(function (cache) { cache.put(request.url, copy); });
    }
    return response;
  });

  // If we answer from the cache after the timeout, keep the SW alive so the
  // in-flight request can still refresh the cache for next time.
  event.waitUntil(network.catch(function () { /* handled below */ }));

  var timeout = new Promise(function (resolve) {
    setTimeout(function () { resolve(null); }, NETWORK_TIMEOUT_MS);
  });

  event.respondWith(
    Promise.race([network.catch(function () { return null; }), timeout]).then(function (response) {
      if (response && response.ok) return response;

      return caches.match(request.url, { cacheName: CACHE_NAME, ignoreSearch: true }).then(function (cached) {
        if (cached) return cached;

        // Nothing cached for this URL: wait for the real network answer
        // instead of failing early on a slow connection.
        return network.catch(function () { return null; }).then(function (late) {
          if (late) return late;
          // Offline navigation to an uncached page (e.g. a deep link) still gets the app shell.
          if (request.mode === "navigate") {
            return caches.match("./index.html", { cacheName: CACHE_NAME }).then(function (shell) {
              return shell || offlineResponse();
            });
          }
          return offlineResponse();
        });
      });
    })
  );
});

self.addEventListener("message", function (event) {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
    return;
  }
  if (event.data && event.data.type === "CACHE_OPTIONAL_ASSETS") {
    event.waitUntil(caches.open(CACHE_NAME).then(function (cache) {
      var index = 0;
      function nextBatch() {
        var batch = OPTIONAL_ASSETS.slice(index, index + 6);
        index += batch.length;
        if (!batch.length) return Promise.resolve();
        return Promise.all(batch.map(function (url) {
          return cache.match(url).then(function (cached) {
            if (cached) return;
            return fetchFresh(url).then(function (response) {
              return cache.put(url, response);
            }).catch(function () { /* optional assets never block the app */ });
          });
        })).then(nextBatch);
      }
      return nextBatch();
    }));
  }
});
