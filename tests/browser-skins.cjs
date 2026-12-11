const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');

async function main(){
  const root=path.resolve(__dirname,'..');
  const server=http.createServer((request,response)=>{
    const name=new URL(request.url,'http://localhost').pathname.slice(1)||'index.html';
    const file=path.join(root,name);
    if(!/^[\w./-]+$/.test(name)||name.includes('..')||!fs.existsSync(file)||!fs.statSync(file).isFile()){
      response.writeHead(404).end();return;
    }
    const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};
    response.setHeader('Content-Type',mime[path.extname(file)]||'application/octet-stream');
    response.end(name==='sync.js'?'':fs.readFileSync(file));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE||undefined});
    const origin=process.env.AM_APPEARANCE_URL||'http://127.0.0.1:'+server.address().port+'/';
    for(const width of [320,392,1280]){
      const page=await browser.newPage({viewport:{width,height:824},serviceWorkers:'block'});
      page.setDefaultTimeout(7500);
      const errors=[];page.on('pageerror',error=>errors.push(error.message));
      if(!process.env.AM_APPEARANCE_URL)await page.route('https://**/*',route=>route.abort());
      await page.clock.setFixedTime(new Date(2026,11,11,12));
      const settings=origin+'?settings=1';
      await page.goto(settings);
      const option=name=>page.locator('[data-appearance="'+name+'"]');
      const tab=name=>page.locator('[data-tab="'+name+'"]');
      const choose=async name=>{
        await option(name).click();
        assert.equal(await option(name).getAttribute('aria-pressed'),'true');
      };
      async function expectTheme(theme){
        const actual=await page.evaluate(()=>{
          const root=document.documentElement;
          const app=document.getElementById('app');
          const tab=document.querySelector('.mt-tab-v2.active');
          return {
            skins:['mt-winter-site','mt-halloween-site','mt-skin-glow'].filter(name=>root.classList.contains(name)),
            snow:!!document.getElementById('mt-winter-snow'),
            art:getComputedStyle(app).backgroundImage,
            background:getComputedStyle(app).backgroundColor,
            browserColor:document.querySelector('meta[name=theme-color]').content,
            icon:document.querySelector('link[rel=icon]').getAttribute('href'),
            noOverflow:root.scrollWidth<=innerWidth,
            activeSeasonSkin:root.classList.contains('mt-winter-active'),
            winterMasthead:!!document.querySelector('.mt-winter-masthead'),
            halloweenHeader:!!document.querySelector('.mt-season-header'),
            nav:tab?getComputedStyle(tab).color:''
          };
        });
        const skins={winter:['mt-winter-site'],halloween:['mt-halloween-site'],glow:['mt-skin-glow'],classic:[]};
        const colors={winter:'#101a28',halloween:'#12151b',glow:'#0e0c13',classic:'#131216'};
        assert.deepEqual(actual.skins,skins[theme]);
        assert.equal(actual.snow,theme==='winter');
        if(theme==='winter')assert.equal(actual.background,'rgb(16, 26, 40)');
        else assert.doesNotMatch(actual.art,/winter-(valley|mobile-forest)\.svg/);
        assert.equal(/halloween-manor\.svg/.test(actual.art),theme==='halloween');
        assert.equal(actual.browserColor,colors[theme]);
        assert.equal(actual.icon,theme==='winter'?'icons/icon-winter-temp.svg':'icons/mark.svg');
        assert.equal(actual.noOverflow,true);
        assert.equal(actual.activeSeasonSkin,false);
        assert.equal(actual.halloweenHeader,theme==='halloween');
        if(theme!=='winter')assert.equal(actual.winterMasthead,false);
        return actual.nav;
      }
      const navs=new Map();
      for(const theme of ['auto','glow','winter','classic','halloween','winter','glow']){
        const expected=theme==='auto'?'winter':theme;
        await choose(theme);
        navs.set(expected,await expectTheme(expected));
        for(const target of ['library','catalog','journey','awards','profile']){
          await tab(target).click();
          await expectTheme(expected);
        }
        await page.locator('#account-settings-open').click();
      }
      assert.equal(new Set(navs.values()).size,4,'each theme uses its own selected navigation colour');
      await page.goto(settings);
      await option('glow').waitFor();
      assert.equal(await option('glow').getAttribute('aria-pressed'),'true');
      await tab('journey').click();
      await page.locator('[data-journey-section="achievements"]').click();
      const shortcut=page.locator('.mt-journey-stage > .mt-winter-library-event');
      assert.equal(await shortcut.evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(27, 22, 36)');
      await shortcut.click();
      await page.locator('.mt-winter-event').waitFor();
      await expectTheme('glow');
      assert.equal(await page.locator('.mt-journey-winter').count(),0);
      await page.locator('[data-winter-jump="winter-calendar"]').first().click();
      await page.locator('.mt-winter-subhead [data-winter-jump="winter-top"]').click();
      await expectTheme('glow');
      await tab('profile').click();
      await page.locator('#account-settings-open').click();
      await page.clock.setFixedTime(new Date(2026,10,1,12));
      await choose('auto');await expectTheme('halloween');
      await page.clock.setFixedTime(new Date(2026,10,4,12));
      await choose('auto');await expectTheme('winter');
      await page.clock.setFixedTime(new Date(2027,3,5,12));
      await choose('auto');await expectTheme('glow');
      assert.deepEqual(errors,[]);
      await page.close();
      console.log('PASS '+width+'px: all themes, tabs, reload, seasonal overlap and event isolation');
    }
  }finally{
    if(browser)await browser.close();
    await new Promise(resolve=>server.close(resolve));
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
