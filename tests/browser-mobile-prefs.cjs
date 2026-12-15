const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  const browser = await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE || undefined});
  const root = path.resolve(__dirname, '..');
  try {
    const page = await browser.newPage({viewport:{width:320,height:680},hasTouch:true,serviceWorkers:'block'});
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
        'window.qa={state,get pending(){return pendingStorageWrites;},newManhwa,render,get uiSettings(){return uiSettings;},applyUiSettings}; /* ---------- boot ---------- */')});
      return route.fulfill({path:file});
    });
    await page.clock.setFixedTime(new Date(2026,11,13,12));
    await page.goto('http://mobile.test/');
    const click = selector => page.locator(selector).click();
    await click('[data-winter-entry-close]');
    await click('[data-tab="library"]');
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    async function checkWidth(){
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
        [...document.querySelectorAll('dialog[open]')].every(d=>d.scrollWidth<=d.clientWidth+1)));
    }
    const first=s=>page.locator(s).first();
    await page.evaluate(()=>{
      qa.state.manhwas=Array.from({length:10},(_,i)=>{
        const m=qa.newManhwa('Тайтл '+i);
        m.id='entry'+i;m.rated=true;m.lastRatedAt=new Date(2026,10-Math.max(0,i-5),9).getTime();
        m.criteria.forEach(c=>c.score=Math.max(1,9-i));return m;
      });qa.render();
    });
    await click('[data-tab=awards]');
    const months=page.locator('.mt-award-months');
    assert.equal(await months.evaluate(el=>getComputedStyle(el).scrollbarWidth),'none');
    await months.evaluate(el=>{el.scrollLeft=el.scrollWidth;});
    await page.waitForFunction(()=>document.querySelector('.mt-award-months').scrollLeft>0);
    await click('[data-toggle-candidate=entry5]');
    await click('#suggest-awards');
    assert.equal(await page.locator('#suggest-list .mt-stat-title').count(),3);
    await click('[data-top-count="5"]');
    await checkWidth();
    await click('#suggest-apply');
    assert.equal(await page.locator('.picked[data-toggle-candidate]').count(),6);
    await page.evaluate(()=>{
      const m=qa.state.manhwas[6];
      m.coverUrl='http://mobile.test/assets/winter-globe.svg';
      qa.state.awardWinners['2026-10']=Object.fromEntries(['overall','Рисовка','Сюжет'].map(key=>
        [key,window.AMFeatures.awardSnapshot(m,'2026-10',key,()=>30,false)]));
      qa.render();
    });
    await click('[data-awards-month="2026-10"]');
    const card=first('.mt-winner-card');
    await card.scrollIntoViewIfNeeded();
    assert.deepEqual(await card.evaluate(el=>{
      const css=getComputedStyle(el);
      return [css.backgroundColor,css.backgroundImage,css.boxShadow];
    }),['rgba(0, 0, 0, 0)','none','none']);
    assert.equal(await page.locator('.mt-winner-card .mt-winner-trophy-badge').count(),3);
    await click('[data-tab=journey]');
    await click('[data-journey-section=achievements]');
    const pins=page.locator('.mt-achievement-grid [data-pin]');
    for(let i=0;i<4;i++)await pins.nth(i).click();
    assert.equal(await page.locator('.mt-pinned [data-pin]').count(),3);
    await checkWidth();
    await click('[data-journey-section=goals]');
    await click('#personal-goal-new');
    await page.selectOption('#personal-goal-form select','reviews');
    await page.fill('#personal-goal-form [name=target]','1');
    await checkWidth();
    await click('#personal-goal-form button');
    assert.equal(await page.locator('.mt-goal-card.selected').count(),1);
    await page.evaluate(()=>{qa.state.manhwas[0].ratingReview='Отлично';qa.render();});
    assert.equal(await page.locator('.mt-goal-card.selected').count(),0);
    await click('[data-tab=catalog]');
    await first('.mt-catalog-card').hover();
    await page.mouse.down();await page.waitForTimeout(620);await page.mouse.up();
    await click('[data-catalog-quick=plan]');
    assert.equal(await page.evaluate(()=>qa.state.manhwas.length),11);
    await click('[data-tab=profile]');
    await click('#account-settings-open');
    await page.selectOption('[data-pref=startTab]','catalog');
    await page.selectOption('[data-pref=defaultSort]','rating');
    await click('#tab-order summary');
    await click('[data-move-tab=catalog][data-step="-1"]');
    await click('[data-ui-setting=hideSnow]');
    await click('[data-ui-setting=hideGarland]');
    await checkWidth();
    await page.waitForFunction(()=>qa.pending===0);
    await page.reload();
    await page.waitForSelector('.mt-catalog-card',{state:'attached'});
    assert.deepEqual(await page.evaluate(()=>[qa.state.tab,qa.state.sortMode,qa.uiSettings.order[0],qa.uiSettings.hideSnow,qa.uiSettings.hideGarland,qa.state.profile.journey.pins.length]),['catalog','rating','catalog',true,true,3]);
    assert.deepEqual(errors,[]);
    console.log('PASS mobile preferences, nominations, quick add, personal goals and pins');
  }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
