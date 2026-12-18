(function () {
  if (window.AndroidBridge?.nativeLaunch) return;
  const platform = navigator.userAgentData && navigator.userAgentData.platform;
  const isAndroid = platform === 'Android' || /\bAndroid\b/i.test(navigator.userAgent);
  const installed = navigator.standalone || window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches;
  const immersive = window.matchMedia('(display-mode: fullscreen)').matches;

  // A browser tab needs a real user gesture. Don't consume activation for other APIs.
  const phone = isAndroid || /iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (phone && !immersive && (!installed || isAndroid) && document.fullscreenEnabled && window.matchMedia('(pointer: coarse)').matches) {
    document.addEventListener('click', function enterFullscreen(event) {
      if (!event.isTrusted || !event.target.closest('button, summary, [data-open-id]') ||
          event.target.closest('a, input, select, textarea, [contenteditable], [id*="photo"], [id*="share"], [id*="export"], [id*="import"], [id*="login"], [id*="google"]')) return;
      let enabled = false;
      try { enabled = localStorage.getItem('mt-fullscreen-launch') === '1'; } catch {}
      if (!enabled) return;
      if (document.fullscreenElement) { document.removeEventListener('click', enterFullscreen, true); return; }
      document.removeEventListener('click', enterFullscreen, true);
      if (document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen({navigationUI:'hide'}).catch(() => {});
      }
    }, true);
  }

  const root = document.documentElement;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const today = new (window.AMTestProfile?.Date || Date)();
  let theme = 'auto', still = motion.matches;
  try {
    const store = window.AMTestProfile?.storage || localStorage;
    theme = store.getItem('mt-launch-theme') || theme;
    still ||= store.getItem('mt-reduce-motion-launch') === '1';
  } catch {}
  const month = today.getMonth();
  const winter = month <= 1 || month >= 10 && !(today.getFullYear() === 2026 && month === 10 && today.getDate() < 3);
  root.classList.toggle('am-launch-winter', theme === 'winter' || (theme === 'auto' && winter));
  root.classList.toggle('am-launch-still', still);
  root.classList.add('am-launch-active');
  const loadingTimeout = setTimeout(() => root.classList.add('am-launch-slow'), 5000);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const minimalIntro = still ? Promise.resolve() : frame().then(() => wait(340));

  // Decode only the first screen. Never gate entry on a slow CDN or all of sync.
  async function prepare(app) {
    await frame();
    let shell;
    do {
      shell = app.firstElementChild;
      const assets = [];
      const candidates = app.querySelectorAll('.mt-cover[data-open-id], img');
      for (let i = 0; i < Math.min(20, candidates.length) && assets.length < 10; i++) {
        const el = candidates[i], rect = el.getBoundingClientRect();
        if (!rect.width || rect.top >= innerHeight || rect.bottom <= 0 || rect.left >= innerWidth || rect.right <= 0) continue;
        let img = el;
        if (el.tagName !== 'IMG') {
          const bg = el.style.backgroundImage;
          if (!bg.startsWith('url("')) continue;
          img = new Image();
          img.src = bg.slice(5, -2);
        }
        if (img.decode) assets.push(img.decode());
      }
      await Promise.allSettled([...assets, document.fonts?.ready]);
      await frame();
    } while (shell !== app.firstElementChild && root.classList.contains('am-launch-active'));
  }

  function onRetry(event) {
    if (event.target.id === 'am-launch-retry') location.reload();
  }
  document.addEventListener('click', onRetry);
  document.addEventListener('am-tracker:ready', async () => {
    clearTimeout(loadingTimeout);
    const app = document.getElementById('app');
    await Promise.allSettled([minimalIntro, Promise.race([prepare(app), wait(900)])]);
    if (!still && !motion.matches && !root.classList.contains('mt-reduce-motion')) {
      root.classList.add('am-launch-leaving');
      await wait(175);
    }
    document.removeEventListener('click', onRetry);
    root.classList.remove('am-launch-active','am-launch-leaving','am-launch-slow','am-launch-winter','am-launch-still');
    document.dispatchEvent(new Event('am-tracker:launchend'));
  }, {once:true});
})();
