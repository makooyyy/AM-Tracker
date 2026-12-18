const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main() {
  const listener=net.createServer();
  await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  const root=path.resolve(__dirname,'..');
  const server=spawn(process.execPath,['scripts/serve.cjs'],{cwd:root,env:{...process.env,PORT:String(port)}});
  let browser;
  try {
    await new Promise((resolve,reject)=>{
      server.stdout.once('data',resolve);
      server.once('error',reject);
      server.once('exit',code=>reject(new Error('Preview exited: '+code)));
    });
    browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE || undefined,headless:true});
    const origin='http://127.0.0.1:'+port+'/';
    for(const width of [320,392,1280]){
      const context=await browser.newContext({viewport:{width,height:820},reducedMotion:'reduce'});
      await context.route('https://**/*',route=>route.abort());
      await context.addInitScript(() => {
        if (new URLSearchParams(location.search).get('test-profile')!=='1') return;
        const auth={
          restore:async()=>sessionStorage.getItem('mock-qa-session')==='1',
          signIn:async(email,password)=>{
            if(password!=='fixture password')throw new Error('Неверный пароль.');
            if(email!=='tester@example.invalid')return false;
            sessionStorage.setItem('mock-qa-session','1');return true;
          },
          signOut:async()=>sessionStorage.removeItem('mock-qa-session')
        };
        Object.defineProperty(window,'AMTestProfileAuth',{get:()=>auth,set:()=>{}});
      });
      const page=await context.newPage();
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      await page.clock.setFixedTime(new Date(2026,10,26,12));
      await page.goto(origin+'?test-profile=1');
      const login=page.locator('#mt-test-login-form');
      await page.getByRole('heading',{name:'Вход в тестовый профиль'}).waitFor();
      assert.equal(await login.count(),0);
      assert.equal(await page.locator('.mt-test-bar').count(),0);
      assert.equal(await page.locator('[data-tab]').count(),0);
      assert.equal(await page.evaluate(async()=>(await indexedDB.databases()).some(db=>db.name==='manhwa-tracker-test-db')),false);
      async function signIn(email='tester@example.invalid',password='fixture password'){
        await page.locator('html:not(.am-launch-active) #mt-test-login-form').waitFor();
        await login.locator('[name=email]').fill(email);
        await login.locator('[name=password]').fill(password);
        await login.getByRole('button',{name:'Войти',exact:true}).click();
      }
      await page.getByRole('link',{name:/К настройкам/}).click();
      await page.locator('[data-tab="library"]').click();
      await page.locator('#start-add-manhwa').click();
      await page.locator('#new-title-input').fill('Личная библиотека QA');
      await page.locator('#confirm-add-manhwa').click();
      const personal=page.getByRole('button',{name:'Открыть: Личная библиотека QA',exact:true});
      await personal.waitFor();
      await page.locator('[data-tab="profile"]').click();
      assert.equal(await page.locator('[data-test-switch]').count(),0);
      await page.locator('#account-settings-open').click();
      await page.locator('[data-test-switch="test"]').click();
      await signIn('tester@example.invalid','wrong');
      await login.getByText('Неверный пароль.').waitFor();
      await signIn('other@example.invalid');
      await login.getByText('У этого аккаунта нет доступа к тестовому профилю.').waitFor();
      assert.equal(await page.locator('.mt-test-bar').count(),0);
      await signIn();
      const bar=page.locator('.mt-test-bar');
      await bar.waitFor();
      assert.equal(await personal.count(),0);
      assert.equal(await page.evaluate(()=>typeof window.AMSync),'undefined');
      const panel=page.locator('#mt-test-panel[open]');
      const openPanel=()=>bar.locator('[data-test-open]').click();
      const tab=name=>panel.locator('[data-test-tab="'+name+'"]').click();
      const action=name=>panel.locator('[data-test-action="'+name+'"]').click();
      const route=name=>panel.locator('[data-test-destination="'+name+'"]').click();
      async function confirmedAction(name){
        page.once('dialog',dialog=>dialog.accept());
        await action(name);
      }
      async function metric(name){
        return (await panel.locator('.mt-test-metrics div').filter({hasText:name}).locator('dd').innerText()).replace(/\s/g,'');
      }

      await openPanel();
      assert.equal(await page.locator('[data-test-switch]').count(),0);
      assert.equal(await metric('Монеты'),'100000');
      assert.equal(await metric('Снежинки'),'10000');
      assert.equal(await metric('XP'),'50000');
      const count=(await metric('Украшения')).split('/');
      assert.equal(count[0],count[1]);
      assert.ok(Number(count[0])>30);
      assert.ok(await panel.evaluate(el=>el.scrollWidth===el.clientWidth));
      if(width===392&&process.env.AM_TEST_PROFILE_SCREENSHOT)await page.screenshot({path:process.env.AM_TEST_PROFILE_SCREENSHOT});
      await tab('resources');
      await route('wardrobe');
      assert.equal(await page.locator('.mt-shop-grid .mt-shop-item').count(),Number(count[0]));
      await openPanel();
      await tab('time');
      await action('halloween-last');
      await page.waitForFunction(()=>document.querySelector('#mt-test-date')?.value==='2026-11-02T23:59');
      await tab('scenarios');
      await route('halloween');
      assert.match(await page.locator('.mt-halloween-date').innerText(),/Событие идёт/);
      await openPanel();
      await tab('time');
      await action('halloween-archive');
      await page.waitForFunction(()=>document.querySelector('#mt-test-date')?.value==='2026-11-03T00:00');
      await tab('scenarios');
      await route('halloween');
      assert.match(await page.locator('.mt-halloween-date').innerText(),/Событие завершено/);
      await openPanel();
      await tab('time');
      const date=panel.locator('#mt-test-date');
      await date.fill('2027-01-03T18:35');
      await panel.getByRole('button',{name:'Применить',exact:true}).click();
      await panel.getByText('Дата и время изменены.').waitFor();
      await page.reload();
      await openPanel();
      assert.equal(await date.inputValue(),'2027-01-03T18:35');
      assert.equal(await page.evaluate(()=>new Date().getMonth()),10,'native window clock is unchanged');
      await tab('scenarios');
      await route('winter');
      await page.locator('[data-winter-jump="winter-final-shop"]').first().click();
      await page.locator('#winter-final-shop').waitFor();
      await openPanel();
      await tab('scenarios');
      await confirmedAction('ready-exchange');
      await page.waitForFunction(()=>document.querySelector('.mt-test-metrics dd:nth-child(2)') && document.querySelectorAll('.mt-test-metrics dd')[1].textContent==='600');
      await route('winter');
      const convert=page.locator('[data-winter-convert="coins"]');
      await convert.waitFor();
      page.once('dialog',dialog=>dialog.accept());
      await convert.click();
      await page.getByText('Итоги зимы',{exact:true}).waitFor();
      await openPanel();
      await tab('resources');
      await confirmedAction('empty-shop');
      await page.waitForFunction(()=>document.querySelectorAll('.mt-test-metrics dd')[3]?.textContent.startsWith('0/'));
      await action('low-funds');
      await page.waitForFunction(()=>document.querySelector('.mt-test-metrics dd')?.textContent==='0');
      await tab('scenarios');
      await route('shop');
      await page.locator('[data-shop-cart-toggle]').first().click();
      await page.locator('#shop-cart-open').click();
      await page.locator('.mt-shop-cart-message').getByText(/Не хватает/).waitFor();
      await page.locator('#shop-cart-close').click();
      await openPanel();
      await tab('resources');
      await action('restock');
      await page.waitForFunction(()=>document.querySelector('.mt-test-metrics dd')?.textContent.replace(/\s/g,'')==='100000');
      await tab('scenarios');
      await confirmedAction('library-demo');
      await panel.getByText('Применено к тестовому профилю.').waitFor();
      await route('awards');
      await page.locator('.mt-award-month-progress').waitFor();
      await openPanel();
      await route('diary');
      await page.locator('.mt-chapter-chart').waitFor();
      await page.locator('[data-tab="profile"]').click();
      await page.locator('#account-settings-open').click();
      const downloadPromise=page.waitForEvent('download');
      await page.locator('#export-btn').click();
      const backup=await fs.readFile(await (await downloadPromise).path());
      assert.equal(JSON.parse(backup).testProfile,true);
      const settingsSwitch=page.locator('.mt-profile-switcher [data-test-switch]');
      await settingsSwitch.click();
      await page.locator('.mt-profile-switcher [data-test-switch="test"]').waitFor();
      await page.locator('[data-tab="library"]').click();
      await personal.waitFor();
      assert.equal(await bar.count(),0);
      assert.equal(await page.evaluate(()=>location.search),'');
      assert.ok(await page.evaluate(()=>typeof window.AMSync==='object'));
      await page.locator('[data-tab="profile"]').click();
      await page.locator('#account-settings-open').click();
      await page.locator('#import-file-input').setInputFiles({name:'test-profile.json',mimeType:'application/json',buffer:backup});
      await page.getByText('Эту резервную копию можно открыть только в тестовом профиле.').waitFor();
      assert.equal(await page.locator('#backup-restore-dialog[open]').count(),0);
      await page.locator('[data-test-switch="test"]').click();
      await login.waitFor();
      assert.equal(await bar.count(),0);
      await signIn();
      await openPanel();
      await tab('time');
      assert.equal((await date.inputValue()).slice(0,10),'2027-01-04');
      await tab('scenarios');
      await confirmedAction('library-empty');
      await panel.getByText('Применено к тестовому профилю.').waitFor();
      await route('library');
      assert.equal(await page.locator('#library-titles [data-open-id]').count(),0);
      await page.reload();
      assert.equal(await page.locator('#library-titles [data-open-id]').count(),0);
      assert.deepEqual(errors,[]);
      if(width===392) {
        await page.evaluate(()=>navigator.serviceWorker.ready);
        await page.reload();
        await page.waitForFunction(()=>navigator.serviceWorker.controller);
        await context.setOffline(true);
        await page.reload();
        await openPanel();
        assert.equal(await metric('Монеты'),'100000');
      }
      await context.close();
    }
    console.log('PASS test profile: isolation, switching, balances, event ends, awards, diary and offline at 320/392/1280px');
  } finally {
    if(browser)await browser.close();
    server.kill();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
