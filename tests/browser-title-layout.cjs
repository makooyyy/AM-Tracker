const fs=require('fs'),path=require('path'),http=require('http');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
const root=path.resolve(__dirname,'..');
const server=http.createServer((req,res)=>{const name=req.url.split('?')[0].replace(/^\//,'')||'index.html';const f=path.join(root,name);if(!fs.existsSync(f)||name.includes('..')){res.writeHead(404).end();return;}
  res.setHeader('Content-Type',({'.js':'text/javascript','.html':'text/html','.css':'text/css','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml','.json':'application/json'})[path.extname(f)]||'application/octet-stream');
  let b=fs.readFileSync(f);if(name==='sync.js')b='';
  if(name==='app.js')b=b.toString().replace('/* ---------- boot ---------- */','window.e2e = {state, render, newManhwa, openTitle}; /* ---------- boot ---------- */');
  res.end(b);});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
const errs=[];
for(const skin of ['glow','classic'])for(const width of [320,390,1280]){
  const ctx=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});const page=await ctx.newPage();page.on('pageerror',e=>errs.push(e.message));
  await page.clock.setFixedTime(new Date('2026-11-20T12:00:00'));await page.route('https://**/*',r=>r.abort());
  await page.goto('http://127.0.0.1:'+server.address().port);await page.waitForSelector('[data-tab="library"]');
  await page.evaluate(([skin])=>{const m=e2e.newManhwa('Очень длинное название истории про героя, который вернулся в прошлое','manhwa','');m.id='a';m.status='done';m.rated=true;m.coverColor='#7a8a3a';m.lastRatedAt=Date.now();m.createdAt=m.lastRatedAt-1e9;m.criteria.forEach(c=>c.score=10);e2e.state.manhwas=[m];
    const u=e2e.newManhwa('Ещё не оценена','manga','');u.id='b';e2e.state.manhwas.push(u);e2e.render();e2e.openTitle('a');document.documentElement.classList.toggle('mt-skin-glow',skin==='glow');},[skin]);
  await page.waitForSelector('#back-btn');await page.waitForTimeout(300);
  // every control of the top row must really receive the tap, not be covered by another row
  const hit=await page.evaluate(()=>['#back-btn','#status-picker-toggle'].map(sel=>{const e=document.querySelector(sel),r=e.getBoundingClientRect(),t=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return e===t||e.contains(t);}));
  assert.deepEqual(hit,[true,true],`${skin}@${width}: back and status buttons are tappable`);
  const hero=await page.evaluate(()=>{const t=document.querySelector('.mt-hero-title'),c=document.querySelector('.mt-detail-overview > :first-child'),txt=document.querySelector('.mt-detail-overview > div:not(.mt-hero-title)');return {titleShown:getComputedStyle(t).display!=='none',textTop:txt.getBoundingClientRect().top,coverBottom:c.getBoundingClientRect().bottom,textLeft:txt.getBoundingClientRect().left,coverRight:c.getBoundingClientRect().right,hscroll:document.documentElement.scrollWidth>innerWidth};});
  assert.equal(hero.titleShown,skin==='glow','title inside the hero only in the new look');
  assert.equal(hero.hscroll,false,'no horizontal scroll');
  if(skin==='glow')assert.ok(hero.textLeft>=hero.coverRight-4&&hero.textTop<hero.coverBottom,`${width}: score text sits beside the cover`);
  // an unrated title has a long «Без оценки» in the hero: it must not push the page sideways
  await page.evaluate(skin=>{e2e.openTitle('b');document.documentElement.classList.toggle('mt-skin-glow',skin==='glow');},skin);
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`${skin}@${width}: unrated title has no horizontal scroll`);
  await page.click('#back-btn');await page.waitForSelector('[data-tab="library"]');
  await ctx.close();
}
assert.equal(errs.length,0,errs.join('; '));
console.log('PASS: title page top row is tappable, hero layout holds at 320/390/1280 in both looks');
await browser.close();server.close();
})().catch(e=>{console.error(e);process.exit(1)});
