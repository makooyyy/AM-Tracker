const fs=require('fs'),path=require('path'),http=require('http');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
const root=path.resolve(__dirname,'..');
const server=http.createServer((req,res)=>{const name=req.url.split('?')[0].replace(/^\//,'')||'index.html';const f=path.join(root,name);if(!fs.existsSync(f)||name.includes('..')){res.writeHead(404).end();return;}
  res.setHeader('Content-Type',({'.js':'text/javascript','.html':'text/html','.css':'text/css','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml','.json':'application/json'})[path.extname(f)]||'application/octet-stream');
  let b=fs.readFileSync(f);if(name==='sync.js')b='';res.end(b);});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
const errs=[];
const classes=page=>page.evaluate(()=>({glow:document.documentElement.classList.contains('mt-skin-glow'),hw:document.documentElement.classList.contains('mt-halloween-site'),winter:document.documentElement.classList.contains('mt-winter-site')}));
async function open(width,date){
  const ctx=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});const page=await ctx.newPage();page.on('pageerror',e=>errs.push(e.message));
  await page.clock.setFixedTime(new Date(date));await page.route('https://**/*',r=>r.abort());
  await page.goto('http://127.0.0.1:'+server.address().port);await page.waitForSelector('[data-tab="library"]');return {ctx,page};
}
async function choose(page,value){
  if(!(await page.locator(`[data-appearance="${value}"]`).count())){await page.click('[data-tab="profile"]');await page.click('#account-settings-open');}
  await page.locator(`[data-appearance="${value}"]`).click();
}
for(const width of [320,390,1280]){
  // outside the event: By season = the main design
  let {ctx,page}=await open(width,'2026-11-20T12:00:00');
  assert.deepEqual(await classes(page),{glow:true,hw:false,winter:false},'default is the new design');
  await page.click('[data-tab="profile"]');await page.click('#account-settings-open');
  const names=await page.$$eval('[data-appearance] strong',e=>e.map(x=>x.textContent));
  assert.deepEqual(names,['По сезону','Зимняя сказка','Сияние','Классический','Ночь историй']);
  await page.locator('[data-appearance="classic"]').click();
  assert.deepEqual(await classes(page),{glow:false,hw:false,winter:false},'classic removes the new design');
  assert.equal(await page.evaluate(()=>getComputedStyle(document.body).backgroundImage==='none'||!/radial/.test(getComputedStyle(document.body).backgroundImage)),true,'classic has no glow background');
  await page.waitForTimeout(400);await page.reload();await page.waitForSelector('[data-tab="library"]');
  assert.deepEqual(await classes(page),{glow:false,hw:false,winter:false},'classic survives a reload');
  await choose(page,'glow');assert.deepEqual(await classes(page),{glow:true,hw:false,winter:false});
  await choose(page,'halloween');assert.deepEqual(await classes(page),{glow:false,hw:true,winter:false},'Halloween does not stack on the new design');
  await choose(page,'auto');assert.deepEqual(await classes(page),{glow:true,hw:false,winter:false});
  await choose(page,'winter');assert.deepEqual(await classes(page),{glow:true,hw:false,winter:true},'winter layers Glow lighting');
  const nav=await page.locator('.mt-tabbar-inner').evaluate(el=>({bg:getComputedStyle(el).backgroundImage,shadow:getComputedStyle(el).boxShadow}));
  assert.match(nav.bg,/linear-gradient/,'winter nav has its own layered surface');
  assert.match(nav.bg,/33, 55, 76/,'winter navigation uses the icy blue palette rather than Glow violet');
  assert.match(nav.shadow,/rgba/,'winter nav has a soft glow');
  await choose(page,'classic');assert.deepEqual(await classes(page),{glow:false,hw:false,winter:false},'classic disables winter and Glow skins');
  await choose(page,'winter');assert.deepEqual(await classes(page),{glow:true,hw:false,winter:true});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no horizontal scroll');
  await ctx.close();
  // in the event window: By season = Halloween, Сияние stays available
  ({ctx,page}=await open(width,'2026-10-25T12:00:00'));
  assert.deepEqual(await classes(page),{glow:false,hw:true,winter:false},'By season shows Halloween during the event');
  await choose(page,'glow');assert.deepEqual(await classes(page),{glow:true,hw:false,winter:false});
  await ctx.close();
}
assert.equal(errs.length,0,errs.join('; '));
console.log('PASS: five looks (By season, Winter Tale, Glow, Classic, Halloween): default, switching, reload, event window, three widths');
await browser.close();server.close();
})().catch(e=>{console.error(e);process.exit(1)});
