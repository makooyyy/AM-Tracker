const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main() {
  const root = path.resolve(__dirname, '..');
  const mime = { '.js':'text/javascript', '.html':'text/html', '.css':'text/css', '.svg':'image/svg+xml', '.json':'application/json' };
  const server = http.createServer((request, response) => {
    const requestPath = new URL(request.url, 'http://localhost').pathname;
    if (requestPath === '/cache-fixture') {
      response.setHeader('Content-Type', 'text/html');
      response.end('<!doctype html><title>Cache fixture</title>');
      return;
    }
    const name = requestPath.replace(/^\/(?:AM-Tracker\/)?/, '') || 'index.html';
    const file = path.join(root, name);
    if (!/^[\w./-]+$/.test(name) || name.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.setHeader('Content-Type', (mime[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8');
    response.end(name === 'sync.js' ? '' : fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const android = devices['Pixel 7'];
  let browser;
  async function launchPage(options, date = new Date(2026, 10, 15, 12)) {
    const context = await browser.newContext(options);
    await context.route('https://**/*', route => route.abort());
    const page = await context.newPage();
    await page.clock.setFixedTime(date);
    return { context, page };
  }
  try {
    browser = await chromium.launch({headless:true, executablePath:process.env.BROWSER_EXECUTABLE || undefined});
    const {context, page} = await launchPage(android, new Date(2026, 11, 3, 12));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url, {waitUntil:'commit'});
    await page.locator('#am-launch').waitFor();
    assert.equal(await page.locator('#winter-entry-advent').count(), 0);
    assert.ok(await page.locator('#am-launch').evaluate(el => el.getBoundingClientRect().width === innerWidth));
    if (process.env.AM_LAUNCH_SCREENSHOT) {
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.am-launch-name')).opacity) > 0.8);
      await page.screenshot({path:process.env.AM_LAUNCH_SCREENSHOT});
    }
    await page.locator('#am-launch').waitFor({state:'hidden'});
    await page.locator('#winter-entry-advent[open]').waitFor();
    await page.locator('[data-winter-entry-close]').click();
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(()=>!!document.fullscreenElement), false, 'fullscreen is off by default');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({waitUntil:'commit'});
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await page.locator('#am-launch').waitFor({state:'hidden'});
    await context.setOffline(true);
    await page.reload({waitUntil:'commit'});
    await page.locator('#am-launch').waitFor();
    await page.locator('#am-launch').waitFor({state:'hidden'});
    await page.locator('#data-status').waitFor();
    assert.equal(await page.locator('#winter-entry-advent[open]').count(), 0, 'later survives offline restart');
    await page.locator('[data-tab="profile"]').click();
    await page.locator('#account-settings-open').click();
    await page.locator('[data-ui-setting="reduceMotion"]').check();
    assert.equal(await page.evaluate(() => localStorage.getItem('mt-reduce-motion-launch')), '1');
    await page.clock.setFixedTime(new Date(2026, 11, 4, 12));
    await page.reload();
    await page.locator('#winter-entry-advent[open]').waitFor();
    assert.match(await page.locator('#winter-entry-advent').innerText(), /Окошко №4/);
    assert.equal(await page.locator('html.am-launch-active').count(), 0);
    await page.locator('[data-winter-entry-close]').click();
    await page.locator('[data-tab="profile"]').click();
    await page.locator('#account-settings-open').click();
    await page.locator('[data-ui-setting="giftStartup"]').uncheck();
    assert.ok(await page.locator('[data-ui-setting="giftReminder"]').isChecked());
    await page.locator('#data-status').filter({hasText:'Сохранено на устройстве'}).waitFor({state:'attached'});
    await page.clock.setFixedTime(new Date(2026, 11, 5, 12));
    await page.reload();
    await page.locator('#data-status').waitFor();
    assert.equal(await page.locator('#winter-entry-advent[open]').count(), 0);
    await page.locator('[data-tab="journey"]').click();
    await page.locator('[data-journey-section="winter"]').click();
    await page.locator('.mt-winter-hero [data-winter-open-today]').click();
    assert.ok(await page.locator('#winter-day-sheet[open]').isVisible());
    await page.locator('#winter-day-close').click();
    await page.locator('[data-tab="library"]').click();
    await page.locator('#start-add-manhwa').click();
    await page.locator('#new-title-input').fill('Дневник офлайн');
    await page.locator('#confirm-add-manhwa').click();
    const title = page.getByRole('button', {name:'Открыть: Дневник офлайн', exact:true});
    await title.click();
    await page.locator('[data-detail-section="journal"]').click();
    await page.locator('#journal-quick').click();
    await page.locator('#chapter-text').fill('Заметка без сети');
    await page.locator('#chapter-form button[type=submit]').first().click();
    await page.locator('.mt-journal-saved').waitFor();
    await page.locator('#journal-library-return').click();
    await title.waitFor();
    await page.reload();
    await title.click();
    await page.locator('.mt-title-v2-tabs [data-detail-section="journal"]').click();
    await page.locator('#journal-records-toggle').click();
    await page.getByText('Заметка без сети', {exact:true}).waitFor();
    assert.deepEqual(errors, []);
    await context.close();

    for (const options of [{}, devices['iPhone 13']]) {
      const {context, page} = await launchPage(options);
      await page.goto(url, {waitUntil:'commit'});
      await page.locator('#am-launch').waitFor();
      assert.equal(await page.locator('#am-launch:visible').count(), 1);
      await page.locator('#am-launch').waitFor({state:'hidden'});
      await page.locator('[data-tab="library"]').waitFor();
      await context.close();
    }

    for (const mode of ['standalone', 'fullscreen', 'reduced-motion']) {
      const options = mode === 'reduced-motion' ? {...android, reducedMotion:'reduce'} : android;
      const {context, page} = await launchPage(options);
      if (mode !== 'reduced-motion') await context.addInitScript(display => {
        const matchMedia = window.matchMedia.bind(window);
        window.matchMedia = query => query === '(display-mode: '+display+')' ? {matches:true} : matchMedia(query);
      }, mode);
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      await page.route('**/app.js', async route => { await gate; await route.continue(); });
      await page.goto(url, {waitUntil:'commit'});
      await page.locator('html.am-launch-winter #am-launch').waitFor();
      if(mode==='reduced-motion')assert.equal(await page.locator('#am-launch').evaluate(el=>el.getAnimations({subtree:true}).length),0);
      release();
      await page.locator('[data-tab="library"]').waitFor();
      await page.locator('#am-launch').waitFor({state:'hidden'});
      assert.equal(await page.locator('#am-launch').isVisible(), false);
      assert.equal(await page.locator('html.am-launch-active').count(), 0);
      if(mode==='standalone'){
        await page.locator('[data-tab="profile"]').click();
        await page.locator('#account-settings-open').click();
        assert.equal(await page.locator('[data-ui-setting="fullscreenMode"]').isChecked(), false);
        await page.locator('[data-ui-setting="fullscreenMode"]').check();
        await page.waitForFunction(()=>document.fullscreenElement===document.documentElement,{},{timeout:4000});
        await page.locator('[data-ui-setting="fullscreenMode"]').uncheck();
        await page.waitForFunction(()=>!document.fullscreenElement,{},{timeout:4000});
      }
      await context.close();
    }

    // Hold a real first-row image past the intro, then simulate Firebase restoring a session.
    const delayed = await launchPage({...android, serviceWorkers:'block'});
    const screen = delayed.page;
    await screen.addInitScript(() => {
      localStorage.setItem('manhwa-tracker:data:v1',JSON.stringify([{
        id:'one',title:'Зима',criteria:[],status:'reading',type:'manhwa',createdAt:Date.now(),coverUrl:'/first.svg'
      }]));
      window.AMSync = {
        isConfigured:()=>false, start(){}, notifyLocalChange(){},
        onStatus(cb){window.authChange=cb;}
      };
    });
    let unblock;
    const pending = new Promise(resolve=>{unblock=resolve;});
    await screen.route('**/first.svg',async route=>{
      await pending;
      await route.fulfill({path:path.join(root,'icons/mark.svg')});
    });
    await screen.goto(url,{waitUntil:'domcontentloaded'});
    await screen.waitForFunction(()=>window.authChange && document.querySelector('.mt-cover[data-open-id]'));
    await screen.waitForTimeout(430);
    assert.equal(await screen.locator('html.am-launch-active:not(.am-launch-leaving)').count(),1);
    unblock();
    await screen.locator('#am-launch').waitFor({state:'hidden'});
    assert.ok(await screen.evaluate(()=>{
      const card = document.querySelector('.mt-grid-card');
      window.authChange({signedIn:true},{signedIn:false});
      window.authChange({signedIn:true,verified:true},{signedIn:true});
      return card.isConnected && getComputedStyle(card).opacity==='1';
    }));
    await delayed.context.close();

    const fallback = await launchPage({...android, serviceWorkers:'block'});
    await fallback.page.route('**/app.js', route => route.abort(), {times:1});
    await fallback.page.goto(url, {waitUntil:'commit'});
    await fallback.page.locator('#am-launch').waitFor();
    const retry = fallback.page.getByRole('button', {name:'Повторить загрузку'});
    await retry.waitFor({timeout:8000});
    assert.equal(await fallback.page.locator('#am-launch:visible').count(), 1);
    await retry.click();
    await fallback.page.locator('[data-tab="library"]').waitFor();
    await fallback.page.locator('#am-launch').waitFor({state:'hidden'});
    await fallback.context.close();

    const native = await launchPage(android, new Date(2026, 11, 3, 12));
    await native.context.addInitScript(() => {
      window.AMNative = { postMessage: message => {
        const data = JSON.parse(message);
        if (data.action === 'ready') window.nativeReady = true;
        if (data.action === 'fullscreen') window.nativeFullscreen = data.enabled;
      } };
    });
    await native.context.addInitScript({path:path.join(root, 'android/app/src/main/assets/host.js')});
    await native.page.goto(url + '/cache-fixture');
    await native.page.evaluate(async () => {
      for (const name of ['another-app', 'manhwa-tracker-v203', 'manhwa-tracker-firebase-sdk']) {
        await (await caches.open(name)).put('/cache-fixture', new Response(name));
      }
    });
    await native.page.goto(url + '/AM-Tracker/');
    await native.page.waitForFunction(() => window.nativeReady && navigator.serviceWorker.controller);
    await native.page.waitForFunction(() => typeof window.nativeFullscreen === 'boolean');
    assert.equal(await native.page.evaluate(() => window.nativeFullscreen), false, 'native fullscreen starts from the loaded app setting, off by default');
    assert.equal(await native.page.locator('html.am-launch-active').count(), 0, 'APK uses its own splash');
    const cacheNames = await native.page.evaluate(() => caches.keys());
    assert.ok(cacheNames.includes('another-app'));
    assert.ok(cacheNames.includes('manhwa-tracker-firebase-sdk'));
    assert.ok(!cacheNames.includes('manhwa-tracker-v203'));

    const back = () => native.page.evaluate(() => window.AMAndroidGoBack());
    await native.page.locator('#winter-entry-advent[open]').waitFor();
    assert.equal(await back(), true, 'dialog closes before leaving the event');
    await native.page.locator('#winter-entry-advent').waitFor({state:'hidden'});
    const eventTab = native.page.locator('.mt-journey-nav [aria-pressed="true"]');
    assert.equal(await eventTab.getAttribute('data-journey-section'), 'winter');
    assert.match(await eventTab.evaluate(button => getComputedStyle(button).backgroundImage), /^linear-gradient/);
    assert.equal(await back(), true, 'event returns to library');
    await native.page.locator('#start-add-manhwa').click();
    await native.page.locator('#new-title-input').fill('Незаконченный тайтл');
    native.page.once('dialog', dialog => dialog.dismiss());
    assert.equal(await back(), true);
    assert.equal(await native.page.locator('#new-title-input').inputValue(), 'Незаконченный тайтл');
    native.page.once('dialog', dialog => dialog.accept());
    assert.equal(await back(), true);
    await native.page.locator('#cancel-add-manhwa').waitFor({state:'hidden'});
    await native.page.locator('#start-add-manhwa').click();
    await native.page.locator('#new-title-input').fill('Проверка выбора');
    await native.page.locator('#confirm-add-manhwa').click();
    await native.page.locator('#toggle-search').click();
    await native.page.locator('.mt-library-menu summary').first().click();
    await native.page.locator('#compare-open').click();
    assert.equal(await back(), true);
    await native.page.locator('#compare-close').waitFor({state:'hidden'});
    await native.page.locator('.mt-library-menu summary').first().click();
    await native.page.locator('#bulk-toggle').click();
    assert.equal(await native.page.locator('.mt-bulk-dock').count(),0);
    await native.page.locator('#bulk-all').click();
    await native.page.locator('.mt-bulk-dock summary').click();
    assert.equal(await back(), true, 'bulk panel closes before ending selection');
    await native.page.locator('#bulk-done').waitFor();
    assert.equal(await back(), true);
    await native.page.locator('#bulk-done').waitFor({state:'hidden'});
    assert.equal(await back(), true, 'back collapses the library search panel');
    await native.page.locator('#search-input').waitFor({state:'hidden'});
    assert.equal(await back(), false, 'root screen can show native exit confirmation');
    await native.page.locator('[data-tab="profile"]').click();
    await native.page.locator('#account-settings-open').click();
    assert.equal(await native.page.locator('[data-ui-setting="fullscreenMode"]').isChecked(), false);
    await native.page.locator('[data-ui-setting="fullscreenMode"]').check();
    await native.page.waitForFunction(() => window.nativeFullscreen === true);
    await native.page.locator('[data-ui-setting="fullscreenMode"]').uncheck();
    await native.page.waitForFunction(() => window.nativeFullscreen === false);
    await native.context.close();
    console.log('PASS web launch: Android, iPhone, desktop, standalone, offline, reduced motion and retry in the same splash');
    console.log('PASS APK bridge: one splash, cache isolation, winter navigation contrast, Android Back');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
