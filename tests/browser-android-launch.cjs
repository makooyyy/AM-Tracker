const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main() {
  const root = path.resolve(__dirname, '..');
  const mime = { '.js':'text/javascript', '.html':'text/html', '.css':'text/css', '.svg':'image/svg+xml', '.json':'application/json' };
  const server = http.createServer((request, response) => {
    const name = new URL(request.url, 'http://localhost').pathname.slice(1) || 'index.html';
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
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({waitUntil:'commit'});
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await page.locator('#am-launch').waitFor({state:'hidden'});
    await context.setOffline(true);
    await page.reload({waitUntil:'commit'});
    await page.locator('#am-launch').waitFor();
    await page.locator('#am-launch').waitFor({state:'hidden'});
    await page.locator('[data-winter-entry-close]').click();
    await page.locator('[data-tab="profile"]').click();
    await page.locator('#account-settings-open').click();
    await page.locator('[data-ui-setting="reduceMotion"]').check();
    assert.equal(await page.evaluate(() => localStorage.getItem('mt-reduce-motion-launch')), '1');
    await page.reload();
    await page.locator('#winter-entry-advent[open]').waitFor();
    assert.equal(await page.locator('html.am-launch-active').count(), 0);
    assert.deepEqual(errors, []);
    await context.close();

    for (const options of [{}, {...android, reducedMotion:'reduce'}]) {
      const {context, page} = await launchPage(options);
      await page.goto(url);
      await page.locator('[data-tab="library"]').waitFor();
      assert.equal(await page.locator('#am-launch').isVisible(), false);
      assert.equal(await page.locator('html.am-launch-active').count(), 0);
      await context.close();
    }

    const fallback = await launchPage({...android, serviceWorkers:'block'});
    await fallback.page.route('**/app.js', route => route.abort());
    await fallback.page.goto(url, {waitUntil:'commit'});
    await fallback.page.locator('#am-launch').waitFor();
    await fallback.page.locator('#am-launch').waitFor({state:'hidden', timeout:2500});
    await fallback.context.close();
    console.log('PASS Android startup: full-screen intro, gift after intro, offline, reduced motion, desktop, timeout');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
