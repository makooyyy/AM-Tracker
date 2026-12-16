(() => {
  if (window !== window.top || !/^\/AM-Tracker(?:\/|$)/.test(location.pathname)) return;
  const post = (action, data = {}) => AMNative.postMessage(JSON.stringify({action,...data}));
  window.AndroidBridge = {
    nativeLaunch: true,
    saveFile: (name, body) => post('save', {name,body}),
    setFullscreen: enabled => post('fullscreen', {enabled:!!enabled})
  };

  window.AMNativeFallbackBack = () => {
    const dialogs = [...document.querySelectorAll('dialog[open]')];
    const dialog = dialogs.at(-1);
    if (dialog) {
      if (dialog.requestClose) dialog.requestClose();
      else if (dialog.dispatchEvent(new Event('cancel',{cancelable:true}))) dialog.close();
      return true;
    }
    const close = document.querySelector('#extras-close, #compare-close, #collection-close, #shop-back, #account-settings-back, #catalog-back, #changelog-back-btn, #back-btn');
    if (close && close.getClientRects().length) { close.click(); return true; }
    const panel = document.querySelector('.mt-library-menu[open], .mt-menu-reading[open]');
    if (panel) { panel.open = false; return true; }
    const active = document.querySelector('[data-tab][aria-current="page"], [data-tab].active');
    if (active && active.dataset.tab !== 'library') {
      document.querySelector('[data-tab="library"]')?.click();
      return true;
    }
    return false;
  };

  function download(anchor) {
    if (!/\.(json|png)$/i.test(anchor.download) || !/^(?:blob:|data:)/.test(anchor.href)) return false;
    fetch(anchor.href).then(async response => {
      const blob = await response.blob();
      if (blob.size > 25 * 1024 * 1024) return;
      if (anchor.download.endsWith('.json')) post('save',{name:anchor.download,body:await blob.text()});
      else {
        const reader = new FileReader();
        reader.onload = () => post('save',{name:anchor.download,body:String(reader.result).split(',')[1]});
        reader.readAsDataURL(blob);
      }
    }).catch(() => {});
    return true;
  }
  const linkClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!download(this)) linkClick.call(this);
  };

  document.addEventListener('click', event => {
    const anchor = event.target.closest?.('a[href]');
    if (anchor && download(anchor)) { event.preventDefault(); return; }
    if (!event.isTrusted) return;
    if (event.target.closest?.('#acct-google')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      window.alert('В Android используй вход по почте. Вход через Google доступен в браузере.');
      return;
    }
    if (!anchor) return;
    const url = new URL(anchor.href);
    const internal = url.origin === location.origin && /^\/AM-Tracker(?:\/|$)/.test(url.pathname);
    if (internal && anchor.target === '_blank') { event.preventDefault(); location.assign(url.href); }
    else if (!internal && ['https:','http:','mailto:','tel:'].includes(url.protocol)) {
      event.preventDefault();
      post('external',{url:url.href});
    }
  }, true);

  document.addEventListener('DOMContentLoaded', () => {
    let lastColor;
    let ready = false;
    function refresh() {
      const html = document.documentElement;
      // Older offline copies can still start their own intro.
      if (html.classList.contains('am-launch-active')) {
        html.classList.remove('am-launch-active', 'am-launch-leaving');
        document.dispatchEvent(new Event('am-tracker:launchend'));
      }
      const color = html.classList.contains('mt-winter-site') ? '#101c2d' :
        html.classList.contains('mt-halloween-site') ? '#211820' : '#131216';
      if (lastColor !== color) { lastColor = color; post('theme',{color}); }
      if (!ready && document.querySelector('#data-status')) {
        ready = true;
        post('ready');
      }
      const settings = document.querySelector('.mt-settings-page');
      if (settings && !settings.querySelector('#native-app-info')) {
        const button = document.createElement('button');
        button.type = 'button';
        button.id = 'native-app-info';
        button.className = 'mt-ghost-btn';
        button.textContent = 'Версия Android и обновления';
        button.addEventListener('click', () => post('info'));
        settings.append(button);
      }
    }
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement,{attributes:true,attributeFilter:['class']});
    const app = document.getElementById('app');
    if (app) observer.observe(app,{childList:true});
    refresh();
  }, {once:true});
})();
