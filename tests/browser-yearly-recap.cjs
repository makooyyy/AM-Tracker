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
    let file = path.join(root, name);
    if (name.startsWith('icons/') && !fs.existsSync(file)) file = path.join(root, '.publish-am-tracker', name);
    if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', ({'.js':'text/javascript','.html':'text/html','.css':'text/css','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml','.json':'application/json'})[path.extname(file)] || 'application/octet-stream');
    let body = fs.readFileSync(file);
    if (name === 'sync.js') body = '';
    if (name === 'app.js') body = body.toString().replace('/* ---------- boot ---------- */', 'window.e2e = {state, render, newManhwa, average, save, openTitle, saveXp}; /* ---------- boot ---------- */');
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({headless:true, ...(process.env.BROWSER_EXECUTABLE ? {executablePath:process.env.BROWSER_EXECUTABLE} : {})});
    await checkCeremony(browser,'http://127.0.0.1:'+server.address().port);
    const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'});
    await page.clock.setFixedTime(new Date(2026,11,31,23,59));
    await page.route('https://**/*',r=>r.abort());
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.locator('[data-winter-entry-close]').click();
    await page.evaluate(()=>{const m=e2e.newManhwa('История года');m.createdAt=new Date(2026,0,1).getTime();e2e.state.manhwas=[m];e2e.state.tab='awards';e2e.state.awardsView='year';e2e.state.awardsYear=2026;e2e.render();});
    assert.equal(await page.locator('#recap-download').count(),0);
    await page.clock.setFixedTime(new Date(2027,0,1,0,1));await page.evaluate(()=>e2e.render());
    assert.equal(await page.locator('#recap-download').count(),1);
    for(const width of [320,390,1280]){await page.setViewportSize({width,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
    const [file]=await Promise.all([page.waitForEvent('download'),page.locator('#recap-download').click({timeout:8000})]);
    assert.equal(file.suggestedFilename(),'AM-Tracker-2026.png');
    await file.saveAs(path.join(root,'test-results','annual-personal-recap.png'));
    await page.locator('[data-tab="profile"]').click();assert.equal(await page.locator('#recap-download,#recap-month').count(),0);
    console.log('PASS yearly recap: hidden Dec 31, available Jan 1, responsive, PNG download, absent from profile');
  }finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(e=>{console.error(e);process.exitCode=1;});


async function checkCeremony(browser, url) {
  const page = await browser.newPage({viewport:{width:320,height:740},hasTouch:true,serviceWorkers:'block',reducedMotion:'reduce'});
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror',e=>errors.push(e.message));
  await page.clock.setFixedTime(new Date(2026,11,14,12));
  await page.route('https://**/*',r=>r.abort());
  await page.goto(url);
  const el = selector => page.locator(selector).first();
  const tap = selector => el(selector).click();
  await tap('[data-winter-entry-close]');
  await tap('[data-tab=awards]');
  assert.ok(await el('.mt-month-awards .mt-empty').isVisible());
  await page.evaluate(()=>{
    const {state,newManhwa,render} = e2e;
    state.manhwas = ['Север','Юг','Запад','Восток','Длинное название тайтла для узкого экрана'].map((name,i)=>{
      const m = newManhwa(name);
      m.id = 'entry'+i;
      m.rated = true;
      m.criteria = [{name:'Рисовка',score:9-i}];
      m.lastRatedAt = new Date(2026,10,20).getTime();
      return m;
    });
    for (const month of ['2025-01','2025-02','2025-03']) {
      const winner = AMFeatures.awardSnapshot(state.manhwas[0],month,'overall',e2e.average,false);
      state.awardWinners[month] = {overall:winner};
    }
    e2e.save();
    render();
  });
  assert.ok(await el('.mt-award-months').isVisible());
  await tap('[data-awards-month="2025-01"]');
  await tap('.mt-winner-card');
  await tap('#close-award-preview');
  await tap('[data-awards-month="2026-11"]');
  await tap('.mt-award-month-progress summary');
  await tap('[data-award-jump=overall]');
  await tap('[data-award-candidate-filter=picked]');
  assert.ok(await el('#award-candidate-empty').isVisible());
  await tap('[data-award-candidate-filter=all]');
  await tap('[data-toggle-candidate=entry0]');
  await el('#award-candidate-search').fill('юг');
  await tap('[data-toggle-candidate=entry1]');
  assert.equal(await page.locator('[data-toggle-candidate]:visible').count(),1);
  await tap('#confirm-candidates-btn');
  assert.equal(await page.locator('[data-pick-winner]:visible').count(),2);
  await tap('.mt-award-compare summary');
  assert.deepEqual(await page.locator('.mt-award-compare tbody tr:last-child td').allTextContents(),['9.0','8.0']);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await tap('[data-pick-winner=entry1]');
  await tap('#cancel-award-winner');
  await tap('#edit-candidates-btn');
  assert.equal(await page.locator('.mt-nominee-card.picked').count(),2);
  const finish = async()=>{
    await tap('#confirm-candidates-btn');
    await tap('[data-pick-winner]');
    assert.ok(await el('.confirming + .mt-award-confirm-panel').isVisible());
    await tap('#confirm-award-winner');
  };
  await finish();
  assert.equal(await el('.mt-award-month-progress progress').getAttribute('value'),'1');
  await tap('.mt-award-panel [data-award-next]');
  await tap('[data-toggle-candidate=entry0]');
  await finish();
  assert.equal(await page.locator('.mt-winner-card').count(),2);
  await tap('[data-award-enable-worst]');
  await tap('[data-award-disable-worst]');
  await tap('[data-award-enable-worst]');
  assert.equal(await el('[data-toggle-candidate]').getAttribute('data-toggle-candidate'),'entry4');
  await tap('[data-toggle-candidate]');
  await finish();
  assert.equal(await page.locator('.mt-winner-card').count(),3);
  await page.waitForFunction(()=>document.querySelector('#data-status')?.textContent.includes('Сохранено'));
  await page.reload();
  await el('[data-tab=awards]').waitFor();
  if (await el('[data-winter-entry-close]').isVisible()) await tap('[data-winter-entry-close]');
  await tap('[data-tab=awards]');
  assert.equal(await page.locator('.mt-winner-card').count(),3);
  await tap('#edit-winners-btn');
  await tap('#cancel-edit-winners');
  assert.equal(await page.locator('.mt-winner-card').count(),3);
  await tap('#edit-winners-btn');
  await tap('#edit-winners-btn');
  assert.ok(await page.evaluate(()=>e2e.state.awardEditUsed['2026-11']));
  assert.equal(await page.locator('.mt-nominee-card.picked').count(),2);
  await tap('[data-awards-view=year]');
  await tap('[data-awards-year="2025"]');
  assert.equal(await page.locator('.mt-annual-month:visible').count(),3);
  await tap('.mt-other-months summary');
  assert.equal(await page.locator('.mt-annual-month:visible').count(),12);
  await tap('.mt-annual-winner');
  await tap('#close-award-preview');
  await tap('.mt-annual-rules summary');
  for(const width of [320,392,430,1280]){
    await page.setViewportSize({width,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await tap('[data-year-month="2025-01"]');
  assert.equal(await el('.mt-award-month.active').getAttribute('data-awards-month'),'2025-01');
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS winter awards, filters, finalists, archive, optional award, edit and calendar');
}
