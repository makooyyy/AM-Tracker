(function () {
  if (window.AndroidBridge?.nativeLaunch) return;
  const platform = navigator.userAgentData && navigator.userAgentData.platform;
  const isAndroid = platform === 'Android' || /\bAndroid\b/i.test(navigator.userAgent);
  // An installed Android web app already gets a splash from its manifest.
  if (isAndroid && window.matchMedia('(display-mode: standalone)').matches) return;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (motion.matches || performance.getEntriesByType('navigation')[0]?.type === 'back_forward') return;
  try {
    if ((window.AMTestProfile?.storage || localStorage).getItem('mt-reduce-motion-launch') === '1') return;
  } catch {}

  const root = document.documentElement;
  let ready = false;
  let revealed = false;
  let closing = false;
  let readyTimeout;
  const loadingTimeout = setTimeout(() => root.classList.add('am-launch-slow'), 5000);
  root.classList.add('am-launch-active');

  function finish() {
    if (!root.classList.contains('am-launch-active')) return;
    clearTimeout(loadingTimeout);
    clearTimeout(readyTimeout);
    document.removeEventListener('animationend', onAnimation);
    document.removeEventListener('am-tracker:ready', onReady);
    document.removeEventListener('click', onRetry);
    motion.removeEventListener?.('change', onMotionChange);
    root.classList.remove('am-launch-active', 'am-launch-leaving', 'am-launch-slow');
    document.dispatchEvent(new Event('am-tracker:launchend'));
  }

  function leave() {
    if (closing || !root.classList.contains('am-launch-active')) return;
    closing = true;
    if (motion.matches || root.classList.contains('mt-reduce-motion')) {
      finish();
      return;
    }
    root.classList.add('am-launch-leaving');
    setTimeout(finish, 240);
  }

  function onAnimation(event) {
    if (event.animationName !== 'am-launch-wordmark' || !event.target.matches('#am-launch .am-launch-name')) return;
    revealed = true;
    if (ready) leave();
  }

  function onReady() {
    ready = true;
    clearTimeout(loadingTimeout);
    if (root.classList.contains('mt-reduce-motion') || motion.matches) finish();
    else if (revealed) leave();
    else readyTimeout = setTimeout(leave, 680);
  }

  function onMotionChange(event) {
    if (event.matches) finish();
  }

  function onRetry(event) {
    if (event.target.id === 'am-launch-retry') location.reload();
  }

  document.addEventListener('animationend', onAnimation);
  document.addEventListener('am-tracker:ready', onReady, { once: true });
  document.addEventListener('click', onRetry);
  motion.addEventListener?.('change', onMotionChange);
})();
