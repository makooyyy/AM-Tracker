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
    page.on('pageerror',err=>errors.push(err.message));
    const rail=page.locator('[data-awards-month="2026-12"]');
    const shot=async n=>{
      if(!process.env.STUDIO_SHOTS)return;
      await page.waitForTimeout(500);
      await page.screenshot({path:path.join(root,'test-results','rating-'+n+'.png'),animations:'disabled'});
    };
    async function checkLights(selector){
      for(const width of [320,375,392,430]){
        await page.setViewportSize({width,height:780});
        const edges=await page.locator(selector).evaluate(el=>{
          const rect=el.getBoundingClientRect(),css=getComputedStyle(el,'::after');
          return [rect.left+parseFloat(css.left),innerWidth-rect.right+parseFloat(css.right),document.documentElement.scrollWidth-innerWidth];
        });
        assert.ok(edges.every(x=>Math.abs(x)<1),selector+width+JSON.stringify(edges));
      }
    }
    await checkLights('.mt-winter-masthead');
    await click('[data-tab=catalog]');
    await checkLights('.mt-catalog-top');
    await shot('lights');
    await page.setViewportSize({width:320,height:780});
    await click('[data-tab=awards]');
    assert.equal(await rail.count(),0);
    await page.evaluate(()=>{
      const s=qa.state;
      s.manhwas=['Снег','Лёд','Новый тайтл'].map((title,i)=>{
        const m=qa.newManhwa(title);
        m.id='book'+i;m.rated=true;m.lastRatedAt=new Date(2026,[8,9,11][i],4).getTime();
        m.coverUrl='http://mobile.test/assets/winter-globe.svg';
        m.criteria.forEach(c=>c.score=8);return m;
      });
      s.awardCandidates['2026-12']={overall:['book2']};
      ['2026-09','2026-10'].forEach((date,i)=>{
        s.awardWinners[date]={};
        for(const key of ['Сюжет','Персонажи'])s.awardWinners[date][key]=window.AMFeatures.awardSnapshot(s.manhwas[i],date,key,()=>80,false);
      });
      qa.render();
    });
    assert.match(await rail.innerText(),/Кандидаты/);
    assert.equal(await page.locator('.mt-upcoming-candidate').count(),0);
    await rail.click();
    assert.equal(await page.locator('.mt-upcoming-candidate').count(),1);
    assert.equal(await page.locator('[data-pick-winner],#suggest-awards').count(),0);
    await shot('upcoming');
    await page.evaluate(()=>{qa.state.awardCandidates['2026-12'].overall=[];qa.render();});
    assert.equal(await rail.count(),0);
    assert.equal(await page.locator('.mt-award-month.active').getAttribute('data-awards-month'),'2026-11');
    await click('.mt-awards-head [data-awards-view=year]');
    const tie='[data-annual-tie="Сюжет"]';
    assert.equal(await page.locator('[data-annual-tie]').count(),0);
    assert.match(await page.locator('.mt-annual-season').innerText(),/1 января 2027/i);
    assert.equal(await page.locator('.mt-annual-winner').count(),2);
    await shot('season');
    await page.clock.setFixedTime(new Date(2026,11,31,23,59,59));
    await page.evaluate(()=>qa.render());
    assert.equal(await page.locator('[data-annual-tie]').count(),0);
    await page.clock.setFixedTime(new Date(2027,0,1,0,0,0));
    await page.waitForSelector('[data-annual-tie]');
    assert.equal(await page.locator('[data-annual-tie]').count(),3);
    await click(tie);
    await click('[data-finalist="0"]');
    await page.clock.setFixedTime(new Date(2026,11,31,23,59,59));
    await click('#annual-confirm');
    assert.equal(await page.evaluate(()=>qa.state.profile.journey?.annualPicks?.length||0),0);
    await page.clock.setFixedTime(new Date(2027,0,1));
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForSelector('[data-annual-tie]');
    await click(tie);
    assert.match(await page.locator('.mt-phone-sheet').innerText(),/изменить победителя нельзя/);
    await click('[data-finalist="1"]');
    await shot('tie');
    await click('#annual-confirm');
    assert.equal(await page.locator(tie).count(),0);
    assert.equal(await page.locator('[data-annual-result="Сюжет"] [data-preview-month]').count(),1);
    assert.equal(await page.locator('[data-annual-tie="Персонажи"]').count(),1);
    await shot('category');
    await click('[data-annual-tie=year]');
    await click('[data-finalist="0"]');
    await click('#annual-confirm');
    assert.equal(await page.locator('.mt-annual-winner').count(),1);
    assert.equal(await page.locator('.mt-annual-runner').first().locator('[data-place]').getAttribute('data-place'),'1');
    assert.equal(await page.locator('[data-annual-tie=year]').count(),0);
    await page.evaluate(()=>{
      const s=qa.state;
      s.awardWinners['2026-08']={'Сюжет':window.AMFeatures.awardSnapshot(s.manhwas[2],'2026-08','Сюжет',()=>80,false)};
      qa.render();
    });
    assert.equal(await page.locator(tie).count(),0);
    assert.equal(await page.locator('[data-annual-result="Сюжет"] [data-preview-month]').count(),1);
    await page.waitForFunction(()=>qa.pending===0);
    assert.equal(await page.evaluate(()=>qa.state.profile.journey.annualPicks.length),2);
    await page.clock.setFixedTime(new Date(2026,11,30));
    await page.evaluate(()=>qa.render());
    assert.equal(await page.locator('[data-annual-tie]').count(),0);
    assert.equal(await page.locator('.mt-annual-winner').count(),2);
    await page.clock.setFixedTime(new Date(2027,0,1));
    await page.evaluate(()=>qa.render());
    assert.equal(await page.locator('[data-annual-tie=year]').count(),0);
    assert.equal(await page.locator('.mt-annual-winner').count(),1);
    await page.evaluate(()=>{delete qa.state.awardWinners['2026-09']['Сюжет'];qa.render();});
    assert.equal(await page.locator(tie).count(),0);
    await page.reload();
    await page.waitForFunction(()=>window.qa?.state.profile.journey?.annualPicks?.length===2);
    assert.deepEqual(errors,[]);
    console.log('PASS edge-to-edge lights, next awards, final tie selection and persistence');
  }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
