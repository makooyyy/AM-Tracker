const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  const browser = await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE || undefined});
  const root = path.resolve(__dirname, '..');
  try {
    const page = await browser.newPage({viewport:{width:392,height:844},hasTouch:true,serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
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
    fs.mkdirSync(path.join(root,'test-results'),{recursive:true});
    const errors=[];
    page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(()=>{
      const m=qa.newManhwa('Северный ветер','manhwa','assets/shop/theme-forest.webp');
      m.id='rated';m.genres=['Драма'];m.rated=true;m.lastRatedAt=new Date(2026,10,9).getTime();
      m.ratingReview='Тёплая история с выразительными героями и неожиданным финалом. Эту рецензию удобно читать целиком в карточке.';
      m.criteria.forEach(c=>c.score=8);
      qa.state.manhwas=[m,qa.newManhwa('Без оценки')];
      qa.state.profile.library={collections:[{id:'one',name:'Лучшее'}]};
      qa.render();
    });
    const first=s=>page.locator(s).first();
    const cover=first('.mt-cover[data-open-id=rated]');
    const shot=async n=>{
      await page.waitForTimeout(250);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),n);
      await page.screenshot({path:path.join(root,'test-results','rating-'+n+'.png'),animations:'disabled'});
    };
    await click('#toggle-search');
    await click('.mt-library-menu>summary');
    await click('#bulk-toggle');
    assert.equal(await page.locator('.mt-bulk-dock').count(),0);
    await cover.tap();
    await click('.mt-cover:not([data-open-id=rated])');
    await click('#bulk-compare');
    assert.equal(await page.locator('.mt-compare-covers article').count(),2);
    await shot('compare');
    await click('#compare-close');
    await click('#bulk-done');
    await click('#library-search-close');
    await cover.click();
    await shot('title');
    await click('#back-btn');
    const hold=async()=>{
      await cover.scrollIntoViewIfNeeded();
      await cover.hover();
      await page.mouse.down();
      await page.waitForTimeout(620);
      await page.mouse.up();
      await page.locator('.mt-phone-sheet').waitFor();
    };
    const client=await page.context().newCDPSession(page);
    await cover.scrollIntoViewIfNeeded();
    const box=await cover.boundingBox();
    const point={x:box.x+25,y:box.y+55};
    const touch=(type,touchPoints)=>client.send('Input.dispatchTouchEvent',{type,touchPoints});
    await touch('touchStart',[point]);
    await touch('touchMove',[{x:point.x,y:point.y-40}]);
    await page.waitForTimeout(540);await touch('touchEnd',[]);
    assert.equal(await page.locator('.mt-phone-sheet').count(),0);
    await touch('touchStart',[point]);await page.waitForTimeout(630);await touch('touchEnd',[]);
    await client.detach();
    await page.locator('.mt-phone-sheet').waitFor();
    await shot('actions');
    await click('[data-shortcut=favorite]');
    assert.equal(await page.evaluate(()=>qa.state.manhwas[0].favorite),true);
    await hold();await click('[data-quick-status=done]');
    assert.equal(await page.evaluate(()=>qa.state.manhwas[0].status),'done');
    await hold();await click('.mt-phone-sheet summary');await click('[data-quick-collection]');await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    assert.deepEqual(await page.evaluate(()=>qa.state.manhwas[0].collectionIds),['one']);
    await hold();await click('[data-shortcut=rerate]');
    await shot('edit');
    await first('.mt-score-step[data-step="1"]').click();
    assert.match(await first('#live-score').innerText(),/81\/100/);
    await page.setViewportSize({width:320,height:740});await shot('small');
    assert.ok(await page.evaluate(()=>document.querySelector('.mt-live-save').getBoundingClientRect().bottom<=document.querySelector('.mt-tabbar-inner').getBoundingClientRect().top+1));
    await click('#cancel-rerate-btn');
    assert.equal(await page.evaluate(()=>qa.state.manhwas[0].criteria[0].score),8);
    await click('#rerate-btn');
    await first('.mt-score-step[data-step="1"]').click();
    await page.locator('#rating-confirm').check();
    await click('#finish-rating-btn');
    assert.equal(await page.evaluate(()=>qa.state.manhwas[0].ratingHistory.length),1);
    await page.evaluate(()=>{qa.state.revealManhwaId=null;qa.render()});
    await click('#back-btn');
    await click('[data-tab=profile]');
    await page.evaluate(()=>{qa.state.manhwas[0].coverUrl='';qa.render()});
    assert.equal(await page.locator('.mt-winter-wardrobe + .mt-profile-utilities + .mt-score-summary').count(),1);
    assert.equal(await page.locator('.mt-profile-reviews .mt-review-preview .mt-profile-review').count(),1);
    assert.ok(await page.locator('.mt-profile-reviews .mt-review-preview .mt-cover-art').count());
    for(const width of [320,392,430]){
      await page.setViewportSize({width,height:844});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      const card=await page.locator('.mt-profile-reviews .mt-review-preview .mt-profile-review').boundingBox();
      assert.ok(card.width<=width&&card.height>=76);
    }
    await page.setViewportSize({width:392,height:844});
    await page.locator('#profile-review-list summary').click();
    await page.locator('#profile-review-search').fill('неожиданным финалом');
    assert.equal(await page.locator('#profile-review-results .mt-profile-review').count(),1);
    await page.locator('#profile-review-search').fill('нет совпадений');
    await page.getByText('По этому запросу рецензий нет.').waitFor();
    await page.locator('#profile-review-search').fill('тёплая история');
    await page.locator('.mt-score-summary').scrollIntoViewIfNeeded();
    await shot('stats');
    await click('[data-period-choice=month]');
    await click('[data-breakdown=band][data-value="1"]');await shot('sample');
    assert.equal(await page.locator('.mt-stat-title').count(),1);
    await click('.mt-stat-title');await click('#back-btn');
    await click('[data-breakdown=genre]');await page.keyboard.press('Escape');
    await first('[data-breakdown=criterion]').click();await page.keyboard.press('Escape');
    await click('[data-tab=library]');
    for(const skin of ['winter','classic','glow','halloween']){
      await page.evaluate(appearance=>{qa.uiSettings.appearance=appearance;qa.applyUiSettings();qa.render();},skin);
      await cover.click();
      await click('#unlock-rating-btn');
      await shot(skin);
      await first('[data-step="-1"]').click();
      await click('#finish-rating-btn');
      await click('#back-btn');
    }
    await page.evaluate(()=>{qa.uiSettings.appearance='winter';qa.applyUiSettings();qa.render();});
    await first('.mt-cover:not([data-open-id=rated])').click();
    assert.equal(await first('#finish-rating-btn').isVisible(),false);
    await click('#next-unrated');
    assert.equal(await page.locator('[data-unrated]:focus').count(),1);
    await shot('tap');
    assert.ok(await page.evaluate(()=>[...document.querySelectorAll('.mt-criterion-touch')].every(track=>{
      const r=track.getBoundingClientRect();
      return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===track;
    })));
    for(const track of await page.locator('.mt-criterion-touch').all()){
      await track.evaluate(el=>el.scrollIntoView({block:'center'}));
      await track.tap({position:{x:50,y:10}});
    }
    assert.equal(await page.locator('[data-unrated]').count(),0);
    for(const width of [320,392]){
      await page.setViewportSize({width,height:740});
      await shot('save-'+width);
      assert.ok(await page.locator('.mt-live-save').evaluate(dock=>{
        const label=dock.querySelector('label').getBoundingClientRect();
        return label.height>=44 && label.height<54 && dock.scrollWidth<=dock.clientWidth &&
          dock.getBoundingClientRect().bottom<=document.querySelector('.mt-tabbar-inner').getBoundingClientRect().top+1;
      }));
    }
    await click('#finish-rating-btn');
    assert.match(await first('#rating-confirm-error').innerText(),/подтверди/);
    await page.locator('.mt-rating-confirm').tap();
    assert.equal(await first('#rating-confirm-error').innerText(),'');
    await shot('confirmed');
    await click('#finish-rating-btn');
    assert.equal(await page.evaluate(()=>qa.state.manhwas[1].rated),true);
    await page.evaluate(()=>{
      qa.state.revealManhwaId=null;
      for(const score of [10,9,6,3]){
        const m=qa.newManhwa('Длинное название без обложки, часть '+score);
        m.rated=true;
        m.criteria.forEach(c=>c.score=score);
        qa.state.manhwas.push(m);
      }
      qa.render();
    });
    await click('#back-btn');
    await click('[data-tab=profile]');
    await page.locator('#shop-open.mt-profile-direct-link .mt-profile-link-icon svg').waitFor();
    const groups=page.locator('.mt-profile-page .mt-paper:has(.mt-mini-row)');
    assert.equal(await groups.count(),2);
    for(const width of [320,392,430]){
      await page.setViewportSize({width,height:800});
      await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
      await shot('profile-top-'+width);
      const utilities=page.locator('.mt-profile-utilities');
      await utilities.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
      await shot('profile-links-'+width);
      const gaps=await utilities.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return [r.top-el.previousElementSibling.getBoundingClientRect().bottom,el.nextElementSibling.getBoundingClientRect().top-r.bottom];
      });
      assert.deepEqual(gaps.map(Math.round),[10,10]);
      assert.ok(await page.locator('#shop-open').evaluate(el=>el.clientHeight>=44&&el.scrollWidth<=el.clientWidth));
      await page.evaluate(()=>window.scrollTo({top:document.documentElement.scrollHeight,behavior:'instant'}));
      await shot('profile-bottom-'+width);
      for(const group of await groups.all()){
        assert.equal(await group.locator('.mt-mini-row').count(),3);
        const art=group.locator('.mt-winter-book .mt-cover-art').first();
        assert.ok(await art.isVisible());
        assert.ok(await group.locator('.mt-mini-score').evaluateAll(scores=>scores.every(el=>
          getComputedStyle(el).color!=='rgb(214, 197, 235)' && el.getBoundingClientRect().right<=innerWidth)));
      }
    }
    await click('#shop-open');
    await click('#shop-back');
    await page.locator('.mt-profile-utilities').waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS mobile rating, shortcuts, history and interactive stats');
  }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
