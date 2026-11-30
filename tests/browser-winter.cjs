const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  const server = http.createServer((req, res) => {
    const name = req.url.split('?')[0].replace(/^\//, '') || 'index.html';
    if (!/^[a-zA-Z0-9./_-]+$/.test(name) || name.includes('..')) { res.writeHead(400).end(); return; }
    const file = path.join(root, name);
    if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', ({'.js':'text/javascript','.html':'text/html','.css':'text/css','.svg':'image/svg+xml','.json':'application/json'})[path.extname(file)] || 'application/octet-stream');
    let body = fs.readFileSync(file);
    if (name === 'sync.js') body = '';
    if (name === 'app.js') body = body.toString().replace(
      '/* ---------- boot ---------- */',
      'window.e2e = {state, render, newManhwa, average, openTitle, saveXp, saveWinter, checkAchievements, openWinterAdvent, buyWinterItem, updateWinterStreak, spawnWinterSnowflake}; /* ---------- boot ---------- */'
    );
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({headless:true, ...(process.env.BROWSER_EXECUTABLE ? {executablePath:process.env.BROWSER_EXECUTABLE} : {})});
    const page = await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'});
    await page.clock.setFixedTime(new Date(2026,10,30,23,59,50));
    const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.route('https://**/*',r=>r.abort());
    await page.goto('http://127.0.0.1:'+server.address().port);
    assert.equal(await page.locator('.mt-winter-upcoming').count(),1);
    assert.equal(await page.locator('.mt-winter-countdown-card').count(),1);
    assert.equal(await page.locator('.mt-winter-upcoming-grid article').count(),3);
    assert.equal(await page.locator('.mt-winter-advent').count(),0);
    for(const width of [320,390,768,1280]){await page.setViewportSize({width,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'prelaunch horizontal overflow at '+width);}
    await page.clock.setFixedTime(new Date(2026,11,10,12));
    await page.reload();
    assert.equal(await page.locator('.mt-winter-advent').count(),1);
    assert.equal(await page.locator('.mt-winter-overall').count(),1);
    assert.equal(await page.locator('.mt-winter-milestone').count(),4);
    assert.equal(await page.locator('#winter-entry-advent').count(),1);
    assert.match(await page.locator('#winter-entry-advent').innerText(),/подарок|подарок/i);
    await page.locator('[data-winter-entry-claim]').click();
    assert.ok(await page.evaluate(()=>e2e.state.winter.opened.includes(10)));
    assert.ok(await page.evaluate(()=>e2e.state.winter.history.some(e=>e.id==='advent:10')),'claiming a gift writes a history entry');
    assert.ok(await page.evaluate(()=>e2e.state.winter.history.every(e=>Number.isFinite(e.earned)&&Number.isFinite(e.spent))),'history stores gross earned and spent totals');
    assert.equal(await page.locator('#mt-winter-snow i').count(),28);
    assert.ok(await page.evaluate(()=>document.documentElement.classList.contains('mt-winter-active')));
    assert.ok(await page.evaluate(()=>document.documentElement.classList.contains('mt-winter-site')),'active winter event applies the winter skin');
    assert.ok(await page.evaluate(()=>document.documentElement.classList.contains('mt-skin-glow')),'winter also keeps the Glow lighting system');
    const navStyle=await page.locator('.mt-tabbar-inner').evaluate(el=>({background:getComputedStyle(el).backgroundImage,shadow:getComputedStyle(el).boxShadow}));
    assert.match(navStyle.background,/linear-gradient/,'winter navigation has a layered icy background');
    assert.match(navStyle.background,/33, 55, 76/,'winter navigation is blue-toned rather than violet');
    assert.match(navStyle.shadow,/rgba/,'winter navigation has a soft light halo');
    assert.ok((await page.locator('#app').evaluate(el=>getComputedStyle(el).backgroundImage)).includes('winter-valley.svg'));
    await page.locator('[data-tab="journey"]').click();
    await page.locator('[data-journey-section="winter"]').click();
    assert.equal(await page.locator('.mt-winter-quest').count(),7);
    assert.equal(await page.locator('.mt-winter-quest.earned').count(),0);
    assert.equal(await page.locator('[data-advent-day]').count(),31);
    assert.equal(await page.locator('[data-advent-day="1"] small').textContent(),'🎁');
    assert.equal(await page.locator('[data-advent-day]:not(:disabled)').count(),0);
    await page.evaluate(()=>{e2e.state.winter.lastDay='2026-12-08';e2e.state.winter.freezes=0;e2e.updateWinterStreak();e2e.render();});
    assert.ok(await page.evaluate(()=>e2e.state.winter.freezes===1));
    await page.locator('[data-advent-day="9"]').click();
    assert.ok(await page.evaluate(()=>e2e.state.winter.opened.includes(9)));
    assert.equal(await page.evaluate(()=>e2e.state.winter.freezes),0);
    assert.ok(await page.evaluate(()=>e2e.state.winter.opened.includes(10)));
    assert.ok(await page.evaluate(()=>e2e.state.winter.owned.includes('frame-w26-advent-frost')));
    await page.locator('[data-winter-preview="night"]').click();
    assert.equal(await page.locator('[data-winter-preview="night"][aria-pressed="true"]').count(),1);
    await page.evaluate(()=>{e2e.state.winter.flakes=100;e2e.render();});
    await page.locator('[data-winter-buy="winter-flower"]').click();
    assert.ok(await page.evaluate(()=>e2e.state.winter.owned.includes('badge-winter-flower')));
    assert.equal(await page.evaluate(()=>e2e.state.winter.flakes),80);
    await page.locator('[data-winter-shop-filter="chests"]').click();
    assert.equal(await page.locator('.mt-winter-shop-item').count(),2,'chest filter shows only chest products');
    await page.locator('[data-winter-shop-filter="all"]').click();
    await page.evaluate(()=>{e2e.state.winter.owned.push('badge-w26-advent-star');const old=Math.random;Math.random=()=>0.99;e2e.buyWinterItem('chest',false);Math.random=old;e2e.render();});
    assert.equal(await page.evaluate(()=>e2e.state.winter.flakes),73,'duplicate normal-chest badge is compensated with 8 flakes');
    assert.ok(await page.evaluate(()=>e2e.state.winter.history.some(e=>e.title==='Покупка · Сюрприз-сундук'&&e.earned===8&&e.spent===15)),'chest history records gross cost and compensation');
    await page.evaluate(()=>{const old=Math.random;Math.random=()=>0.2;e2e.spawnWinterSnowflake();Math.random=old;});
    assert.equal(await page.locator('#winter-floating-flake').count(),1);
    const flakesBefore=await page.evaluate(()=>e2e.state.winter.flakes);
    await page.locator('#winter-floating-flake').click();
    assert.ok(await page.evaluate(n=>e2e.state.winter.flakes>n,flakesBefore));
    await page.evaluate(()=>{e2e.state.winter.randomDay='2026-12-10';e2e.state.winter.randomToday=14;e2e.state.winter.lastSpawn=0;const old=Math.random;Math.random=()=>0.2;e2e.spawnWinterSnowflake();Math.random=old;});
    await page.locator('#winter-floating-flake').click();
    assert.equal(await page.evaluate(()=>e2e.state.winter.randomToday),15,'random flakes stop at the 15-per-day cap');
    for(const width of [320,390,768,1280]){await page.setViewportSize({width,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'horizontal overflow at '+width);}
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>{
      const a=e2e.newManhwa('Сказка у ёлки'),b=e2e.newManhwa('Снежный странник');
      a.rated=b.rated=true;a.lastRatedAt=b.lastRatedAt=new Date(2026,11,3,12).getTime();a.genres=['Фэнтези'];
      a.completedAt=a.lastRatedAt;a.status='done';
      a.ratingHistory=[{ts:new Date(2026,11,2,12).getTime(),avg:90}];
      a.journal=Array.from({length:5},(_,i)=>({id:'entry'+i,chapter:i+1,text:'Заметка '+i,rating:9,ts:new Date(2026,11,1+i%3,12).getTime()}));
      b.ratingHistory=[{ts:new Date(2026,11,3,12).getTime(),avg:85}];
      b.journal=[{id:'entry-b',chapter:1,text:'Впечатление',rating:8,ts:new Date(2026,11,3,12).getTime()}];
      e2e.state.manhwas=[a,b];e2e.checkAchievements();e2e.render();
    });
    assert.equal(await page.locator('.mt-winter-quest.earned').count(),7);
    const flakesBeforeMilestone=await page.evaluate(()=>e2e.state.winter.flakes);
    await page.evaluate(()=>{e2e.state.winter.opened=Array.from({length:10},(_,i)=>i+1);e2e.render();});
    assert.ok(await page.locator('.mt-winter-milestone.claimed').count()>=1);
    assert.ok(await page.evaluate(()=>e2e.state.winter.milestones.includes(25)));
    assert.equal(await page.evaluate(n=>e2e.state.winter.flakes,n),flakesBeforeMilestone+5);
    await page.evaluate(()=>e2e.render());
    assert.equal(await page.evaluate(n=>e2e.state.winter.flakes,n),flakesBeforeMilestone+5);
    await page.locator('#winter-wardrobe').click();
    await page.locator('[data-profile-style="theme"]').selectOption('theme-w26-winter');
    await page.locator('#prof-save').click();
    await page.waitForSelector('#prof-edit');
    await page.reload();
    await page.locator('[data-tab="journey"]').click();
    await page.locator('[data-journey-section="winter"]').click();
    assert.equal(await page.locator('.mt-winter-quest.earned').count(),7);
    await page.clock.setFixedTime(new Date(2026,11,31,12));
    await page.evaluate(()=>{e2e.state.winter.flakes=200;e2e.saveWinter();e2e.render();});
    await page.locator('[data-advent-day="31"]').click();
    assert.ok(await page.evaluate(()=>e2e.state.winter.opened.includes(31)));
    await page.locator('[data-winter-buy="fireworks"]').click();
    assert.ok(await page.evaluate(()=>e2e.state.winter.owned.includes('theme-winter-fireworks')));
    await page.locator('[data-winter-buy="final_gift"]').click();
    assert.equal(await page.evaluate(()=>e2e.state.winter.finalGift),true);
    await page.clock.setFixedTime(new Date(2027,0,1,12));
    await page.locator('[data-tab="journey"]').click();
    await page.locator('[data-archive-open="winter"]').click();
    assert.equal(await page.evaluate(()=>e2e.state.winter.converted),true);
    await page.locator('[data-tab="profile"]').click();
    assert.equal(await page.locator('.mt-winter-stats').count(),1);
    assert.deepEqual(errors,[]);
    console.log('PASS Winter Tale: quest count, advent rewards, preview, snowflake shop, mobile widths, all seven quests, profile persistence');
  } finally { if(browser) await browser.close(); await new Promise(resolve=>server.close(resolve)); }
})().catch(e=>{console.error(e);process.exitCode=1;});
