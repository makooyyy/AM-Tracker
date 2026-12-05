const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main() {
  const root = path.resolve(__dirname, '..');
  const server = http.createServer((req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
    const file = path.join(root, name);
    if (!/^[\w./-]+$/.test(name) || name.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const mime = { '.js':'text/javascript', '.html':'text/html', '.css':'text/css', '.svg':'image/svg+xml', '.webp':'image/webp' };
    res.setHeader('Content-Type', (mime[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8');
    let body = fs.readFileSync(file);
    if (name === 'app.js') body = body.toString().replace('/* ---------- boot ---------- */',
      'window.e2e = {state, render, newManhwa, save, saveWinter, finalizeWinterEvent}; /* ---------- boot ---------- */');
    res.end(name === 'sync.js' ? '' : body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({headless:true, executablePath:process.env.BROWSER_EXECUTABLE || undefined});
    for (const width of [320, 1280]) {
      const page = await browser.newPage({viewport:{width,height:844},serviceWorkers:'block'});
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('https://**/*', route => route.abort());
      await page.clock.setFixedTime(new Date(2026, 11, 3, 12));
      await page.goto('http://127.0.0.1:' + server.address().port);
      await page.locator('[data-winter-entry-close]').click();
      await page.locator('.mt-winter-actions [data-winter-open-today]').waitFor();
      assert.ok(await page.locator('[data-winter-open-today]').evaluate(el => el.getBoundingClientRect().bottom < innerHeight - 80));
      const shortcuts = page.getByRole('navigation', {name:'Быстрые переходы'});
      assert.deepEqual(await shortcuts.getByRole('button').allTextContents(), ['Магазин','Задания','История наград','Календарь']);
      assert.ok(await shortcuts.evaluate(el => el.getBoundingClientRect().bottom < document.querySelector('.mt-winter-actions').getBoundingClientRect().top + 1));
      assert.equal(await shortcuts.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), width === 320 ? 2 : 4);
      for (const [label,target] of [['Магазин','winter-shop'],['Задания','winter-quests'],['История наград','winter-history'],['Календарь','winter-calendar']]) {
        await shortcuts.getByRole('button', {name:label}).click();
        await page.waitForFunction(id => {
          const section = document.getElementById(id);
          const top = section.getBoundingClientRect().top;
          const tabs = document.querySelector('.mt-journey-nav').getBoundingClientRect().bottom;
          return document.activeElement === section && top >= Math.max(0, tabs) && top < innerHeight / 2;
        }, target, {timeout:3000});
        const back = target === 'winter-quests'
          ? page.locator('#winter-quests + [data-winter-jump="winter-top"]')
          : page.locator('#'+target).getByRole('button', {name:'К началу ивента'});
        await back.click();
        assert.equal(await page.evaluate(() => document.activeElement.id), 'winter-top');
      }
      await page.locator('.mt-winter-next-quest').click();
      assert.match(await page.evaluate(() => document.activeElement.id), /^winter-quest-/);
      assert.equal(await page.evaluate(() => e2e.state.winter.freezes), 1);
      await page.locator('[data-winter-jump="winter-calendar"]').click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'winter-calendar');
      await page.locator('[data-advent-day="1"]').click();
      assert.match(await page.locator('.mt-winter-reveal-note').innerText(), /−2 ❄/);
      await page.locator('[data-winter-reward-close]').click();
      assert.equal(await page.evaluate(() => e2e.state.winter.freezeUses.includes(1)), true);
      assert.equal(await page.locator('[data-advent-day="2"]').getAttribute('aria-disabled'), 'true');
      await page.locator('[data-winter-try="winter-queen-set"]').click();
      assert.match(await page.locator('#winter-shop .mt-winter-balances').innerText(), /Снежинки.*Покупки здесь.*Монеты.*Покупки в магазине профиля/s);
      assert.equal(await page.locator('.mt-winter-shop-preview li').count(), 3);
      await page.getByRole('button', {name:'Закрыть примерку'}).click();
      assert.equal(await page.evaluate(() => e2e.state.winter.purchases['winter-queen-set:all']), undefined);
      await page.locator('[data-winter-goal="winter-aurora"]').click();
      assert.match(await page.locator('.mt-winter-saving').innerText(), /Северное сияние.*Осталось/s);
      await page.waitForFunction(() => document.querySelector('#data-status')?.textContent === 'Сохранено на устройстве');
      await page.reload();
      await page.locator('#data-status').waitFor();
      assert.equal(await page.locator('#winter-entry-advent[open]').count(), 0);
      await page.locator('[data-tab="journey"]').click();
      await page.locator('[data-journey-section="winter"]').click();
      await page.locator('.mt-winter-saving').waitFor();
      assert.equal(await page.evaluate(() => e2e.state.winter.freezes), 0);

      await page.clock.setFixedTime(new Date(2026, 11, 29, 12));
      await page.evaluate(() => { e2e.state.winter.flakes=200; e2e.render(); });
      await shortcuts.getByRole('button', {name:'Магазин'}).click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'winter-shop');
      await page.locator('#winter-shop [data-winter-jump="winter-final-shop"]').click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'winter-final-shop');
      assert.equal(await page.locator('#winter-final-shop [data-winter-buy="fireworks"]').isEnabled(), true);
      assert.equal(await page.locator('#winter-shop [data-winter-buy="winter-aurora"]').isEnabled(), true);
      await page.clock.setFixedTime(new Date(2027, 0, 3, 23, 59));
      await page.evaluate(() => e2e.render());
      await shortcuts.getByRole('button', {name:'Магазин'}).click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'winter-final-shop');
      assert.equal(await page.locator('#winter-final-shop [data-winter-buy="fireworks"]').isEnabled(), true);
      await page.locator('[data-winter-buy="fireworks"]').click();
      assert.equal(await page.evaluate(() => e2e.state.winter.owned.includes('theme-winter-fireworks')), true);
      assert.equal(await page.evaluate(() => e2e.finalizeWinterEvent('coins')), false);
      await page.clock.setFixedTime(new Date(2027, 0, 4, 0, 1));
      await page.locator('[data-journey-section="archive"]').click();
      await page.locator('[data-archive-open="winter"]').click();
      await page.evaluate(() => { e2e.state.winter.flakes=600; e2e.render(); });
      const before = await page.evaluate(() => ({coins:e2e.state.winter.coins,xp:e2e.state.totalXp}));
      await page.locator('[data-winter-convert="coins"]').waitFor();
      assert.match(await page.locator('[data-winter-convert="coins"]').innerText(), /3750/);
      page.once('dialog', dialog => dialog.accept());
      await page.locator('[data-winter-convert="coins"]').click();
      const after = await page.evaluate(() => ({coins:e2e.state.winter.coins,xp:e2e.state.totalXp,bank:e2e.state.winter.bank}));
      assert.deepEqual(after, {coins:before.coins+3750, xp:before.xp, bank:100});
      assert.equal(await page.evaluate(() => e2e.finalizeWinterEvent('xp')), false);

      await page.evaluate(() => {
        const title=e2e.newManhwa('Дневник из библиотеки');
        title.id='qa-diary';
        title.status='reading';
        title.reading={chapter:12.5,url:'',updatedAt:Date.now()};
        title.journal=[{id:'legacy-note',chapter:3,text:'Моя заметка\nРаскрытие прошлого ГГ',spoiler:true,ts:Date.now()}];
        e2e.state.manhwas=[...Array.from({length:18},(_,i)=>e2e.newManhwa('Альбом '+(i+1))),title];
        e2e.save();
      });
      await page.locator('[data-tab="library"]').click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.locator('[data-sort="title"]').click();
      const rate=page.locator('[data-library-rate="qa-diary"]');
      assert.equal(await rate.innerText(),'Оценить главу 12,5');
      assert.match(await rate.locator('..').locator('.mt-cover-meta').innerText(),/Читаю.*Не оценено/s);
      assert.equal(await page.getByText('Сортировка',{exact:true}).isVisible(),true);
      await rate.scrollIntoViewIfNeeded();
      const beforeSave=await page.evaluate(()=>scrollY);
      assert.ok(beforeSave>0,'the source card is below the first screen');
      await rate.click();
      await page.locator('#chapter-quick-dialog[open]').waitFor();
      assert.equal(await page.locator('#chapter-number').inputValue(), '12.5');
      await page.locator('.mt-quick-notes summary').click();
      await page.locator('[data-quick-note="1"]').click();
      await page.locator('#chapter-form button[type="submit"]:not([name])').click();
      await rate.waitFor();
      assert.equal(await rate.innerText(),'Оценить главу 13,5');
      await page.waitForFunction(scroll=>Math.abs(window.scrollY-scroll)<16,beforeSave);
      assert.ok(await rate.evaluate(el=>el===document.activeElement));
      await page.locator('[data-open-id="qa-diary"]').first().click();
      await page.locator('[data-detail-section="journal"]').click();
      await page.locator('#journal-records-toggle').click();
      await page.locator('#journal-tag').selectOption({label:'Раскрытие прошлого ГГ'});
      assert.equal(await page.locator('#journal-list article').count(),1);
      assert.equal(await page.locator('#journal-list details[open]').count(),0);
      await page.locator('#journal-search').fill('12.5');
      assert.match(await page.locator('#journal-list').innerText(),/Нет записей с этой быстрой заметкой/);
      await page.locator('#journal-tag').selectOption({label:'Ничего не произошло'});
      assert.equal(await page.locator('#journal-list article').count(),1);
      assert.match(await page.locator('#journal-list').innerText(),/Глава 12.5/);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('PASS winter release: catch-up, rewards, preview, goal, finale, conversion and library diary at 320/1280px');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
