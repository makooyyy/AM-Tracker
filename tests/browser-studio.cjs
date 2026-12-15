const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  const browser = await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE || undefined});
  const root = path.resolve(__dirname, '..');
  try {
    const page = await browser.newPage({viewport:{width:320,height:740},hasTouch:true,serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if(url.hostname==='graphql.anilist.co')return route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{data:{Page:{media:[{
        id:102,countryOfOrigin:'JP',genres:['Fantasy'],title:{romaji:'Tower of Stars'},
        coverImage:{large:'http://mobile.test/assets/winter-globe.svg'}
      }]}}}});
      if (url.hostname !== 'mobile.test') return route.abort();
      const name = url.pathname.slice(1) || 'index.html';
      const file = path.join(root,name);
      if (!fs.existsSync(file)) return route.fulfill({status:404});
      if (name === 'sync.js') return route.fulfill({body:'',contentType:'text/javascript'});
      if (name === 'app.js') return route.fulfill({contentType:'text/javascript',body:fs.readFileSync(file,'utf8').replace('/* ---------- boot ---------- */',
        'window.qa={state,newManhwa,render,get uiSettings(){return uiSettings;},applyUiSettings}; /* ---------- boot ---------- */')});
      return route.fulfill({path:file});
    });
    await page.clock.setFixedTime(new Date(2026,11,13,12));
    await page.goto('http://mobile.test/');
    const click = selector => page.locator(selector).click();
    await click('[data-winter-entry-close]');
    await click('[data-tab="library"]');
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    await page.evaluate(()=>{
      qa.state.shop=Object.fromEntries(window.AMFeatures.shopItems.map(i=>[i.id,true]));
      qa.render();
    });
    const check=async name=>{
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.STUDIO_SHOTS)await page.screenshot({path:path.join(root,'test-results','rating-'+name+'.png'),animations:'disabled'});
    };
    await click('[data-tab=profile]');
    await click('#account-settings-open');
    await click('#prof-edit');
    assert.equal(await page.locator('.mt-settings-page').count(),0);
    await page.waitForSelector('.mt-profile-studio #prof-back');
    await check('studio');
    await click('[data-editor-section=avatar] summary');
    assert.ok(await page.evaluate(()=>new Set(Array.from(document.querySelectorAll('.mt-swatch'),el=>getComputedStyle(el).backgroundImage)).size>1));
    await click('[data-editor-section=avatar] summary');
    await page.locator('#prof-save').scrollIntoViewIfNeeded();
    await check('bottom');
    assert.ok(await page.locator('#prof-save').evaluate(el=>el.scrollWidth<=el.clientWidth && el.offsetHeight<58));
    await page.fill('#prof-nick','Черновик');
    await click('#prof-back');
    await click('#leave-stay');
    await page.goBack();
    await click('#leave-discard');
    await page.waitForSelector('#prof-edit');
    await click('#prof-edit');
    assert.notEqual(await page.inputValue('#prof-nick'),'Черновик');
    await page.fill('#prof-nick','Снежинка');
    await click('#prof-save');
    await page.waitForSelector('#prof-edit');
    await click('#prof-edit');
    assert.equal(await page.inputValue('#prof-nick'),'Снежинка');
    await page.goBack();
    await page.waitForSelector('#prof-edit');
    await page.goForward();
    await click('#prof-back');
    await page.waitForSelector('#prof-edit');
    await click('#account-settings-back');
    await page.waitForSelector('#account-settings-open');
    assert.deepEqual(errors,[]);
    console.log('PASS profile studio, swatches, draft, history, save and return');
  }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
