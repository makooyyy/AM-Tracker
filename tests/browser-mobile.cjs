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
    await page.evaluate(()=>{
      qa.state.manhwas=['Северный ветер и последняя звезда зимы','Песнь моря','Поднятие уровня в одиночку','Сверхдлинноеназваниебезпробелов'].map((name,i)=>({
        ...qa.newManhwa(name),rated:true,criteria:qa.newManhwa(name).criteria.map(c=>({...c,score:9})),genres:['Фэнтези',i?'Драма':'Приключения'],id:'book'+i,createdAt:Date.now()-i,status:i?'done':'reading',reading:{chapter:i?0:12.5,url:'',updatedAt:Date.now()}
      }));
      qa.render();
    });
    const shot = async name => {
      if(process.env.MOBILE_SHOTS) await page.screenshot({path:path.join(process.env.MOBILE_SHOTS,name+'.png'),animations:'disabled'});
    };
    for(const width of [320,392,430,1280]){
      await page.setViewportSize({width,height:844});
      for(const skin of ['winter','classic','glow','halloween']){
        await page.evaluate(appearance=>{
          qa.uiSettings.appearance=appearance;qa.applyUiSettings();qa.render();
        },skin);
        const label=skin+width;
        assert.equal(await page.locator('html.mt-winter-site').count(),Number(skin==='winter'),label);
        assert.equal(await page.locator('#mt-winter-snow i').count(),skin==='winter'?(width<=600?12:20):0,label);
        assert.doesNotMatch(await page.locator('#library-titles').innerText(),/12,5|Гл\./);
        assert.equal(await page.locator('#library-titles .mt-cover-score').count(),4);
        assert.equal(await page.locator('#library-titles .mt-cover-score[data-tone=gold]').count(),skin==='winter'?4:0,label);
        if(width<600)assert.equal(await page.locator('#library-titles').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),3);
        if(skin!=='winter')assert.match(await page.locator('.mt-winter-widget summary').innerText(),/снежин/);
        assert.equal(await page.locator('#library-layout').count(),1);
        assert.ok(await page.locator('#library-layout').evaluate(el=>el.offsetWidth>=44&&el.offsetHeight>=44));
        if(width<=392)await shot(label);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),label);
        await click('#library-layout');
        await page.locator('#library-titles.mt-library-list').waitFor();
        assert.ok(await page.locator('.mt-cover-title').evaluateAll(titles=>titles.every(el=>el.scrollHeight<=el.clientHeight+1&&el.scrollWidth<=el.clientWidth+1)),label);
        if(skin==='winter'&&width===392)await shot('list');
        await click('#library-layout');
        if(width<600){
          await click('#start-add-manhwa');
          await page.locator('#library-add-sheet[open]').waitFor();
          const addFont = await page.locator('#library-add-title').evaluate(el=>getComputedStyle(el).fontFamily);
          await shot('add'+skin+width);
          await page.locator('#new-title-input').fill('Новая история');
          await click('[data-pick-type="manga"]');
          assert.equal(await page.locator('#new-title-input').inputValue(),'Новая история');
          assert.equal(await page.locator('[data-pick-type="manga"]').getAttribute('aria-pressed'),'true');
          await page.locator('#new-title-input').fill('');
          await click('#cancel-add-manhwa');
          await click('#toggle-search');
          if(skin==='winter')assert.equal(await page.locator('.mt-search-head h2').evaluate(el=>getComputedStyle(el).fontFamily),addFont);
          await shot('search'+skin+width);
          await page.locator('#search-input').fill('Север');
          assert.equal(await page.locator('#library-titles .mt-cover').count(),1);
          await click('#search-clear-btn');
          await click('.mt-sort-picker summary');
          await shot('sort'+skin+width);
          await click('[data-sort="rating"]');
          await click('#genre-filter-toggle');
          await shot('genres'+skin+width);
          await click('[data-genre-filter="Фэнтези"]');
          await click('.mt-library-menu summary[aria-label]');
          await shot('menu'+skin+width);
          assert.ok(await page.locator('.mt-library-menu-content').evaluate(el=>{
            const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight;
          }),label);
          await click('#library-menu-close');
          await click(skin==='winter'?'#library-search-close':'#toggle-search');
          await click('[data-library-clear="genre"]');
          if(skin!=='winter')continue;
          await page.evaluate(()=>{qa.uiSettings.largeText=true;qa.render()});
          await shot('large'+width);
          assert.equal(await page.locator('#library-titles').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),3);
          await page.evaluate(()=>{qa.uiSettings.largeText=false;qa.render()});
        }
      }
      console.log('PASS mobile library',width);
    }
    await page.setViewportSize({width:392,height:844});
    await page.evaluate(()=>{qa.uiSettings.appearance='winter';qa.render();});
    await click('#start-add-manhwa');
    await page.locator('#new-title-input').fill('Башня звёзд');
    await click('#add-cover-toggle');
    await page.locator('#new-cover-input').fill('http://mobile.test/assets/winter-globe.svg');
    await page.locator('#new-cover-input').blur();
    await page.locator('#add-preview').waitFor();
    await page.evaluate(()=>{
      document.documentElement.classList.add('mt-keyboard-open');
      document.documentElement.style.setProperty('--app-visible-height','338px');
    });
    await shot('keyboard');
    assert.ok(await page.locator('#add-and-rate').evaluate(button=>button.getBoundingClientRect().bottom<=338));
    await page.evaluate(()=>{
      document.documentElement.classList.remove('mt-keyboard-open');
      document.documentElement.style.removeProperty('--app-visible-height');
    });
    page.once('dialog',d=>d.dismiss());
    await click('#cancel-add-manhwa');
    assert.equal(await page.locator('#new-title-input').inputValue(),'Башня звёзд');
    await click('#anilist-search-btn');
    await click('[data-anilist-pick="0"]');
    await page.locator('#add-preview').waitFor();
    assert.equal(await page.locator('[data-pick-type=manga]').getAttribute('aria-pressed'),'true');
    await shot('picked');
    await click('#add-and-rate');
    await page.locator('[data-detail-panel=rating]').waitFor();
    assert.equal(await page.locator('[data-title-continue],.mt-title-reading-panel').count(),0);
    assert.equal(await page.evaluate(()=>qa.state.manhwas.filter(m=>m.anilistId===102).length),1);
    await shot('rating');
    await click('#back-btn');
    await click('#start-add-manhwa');
    await page.locator('#new-title-input').fill('Моя оценка');
    await click('#confirm-add-manhwa');
    await page.getByRole('button',{name:'Открыть: Моя оценка'}).waitFor();
    // The bottom edge must track the IME even when Android pans the visual viewport.
    await page.evaluate(()=>{window.gridBeforeAdd=document.querySelector('#library-titles');});
    await click('#start-add-manhwa');
    const title=page.locator('#new-title-input');
    await title.pressSequentially('Новый тайтл');
    await page.evaluate(()=>{window.editingTitle=document.activeElement;});
    async function keyboard(height,top){
      await page.evaluate(async ({height,top})=>{
        Object.defineProperties(visualViewport,{
          height:{value:height,configurable:true},offsetTop:{value:top,configurable:true}
        });
        visualViewport.dispatchEvent(new Event('resize'));
        visualViewport.dispatchEvent(new Event('scroll'));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      },{height,top});
      const box=await page.locator('#library-add-sheet').boundingBox();
      assert.ok(Math.abs(box.y+box.height-top-height)<1,'sheet attached to keyboard at '+height+' + '+top);
      assert.ok(box.y>=top,'header in the visible viewport');
      assert.ok(await page.evaluate(()=>{
        const input=document.activeElement;
        const rect=input.getBoundingClientRect();
        const fields=document.querySelector('.mt-add-fields').getBoundingClientRect();
        return input.matches('#new-title-input,#new-cover-input') && rect.top>=fields.top-1 && rect.bottom<=fields.bottom+1;
      }),'focused input above footer');
    }
    for(const h of [810,710,680,600,532])await keyboard(h,0);
    await shot('keyboard-title');
    assert.ok((await page.locator('#library-add-sheet').boundingBox()).y>100);
    await keyboard(468,52);
    await click('#add-cover-toggle');
    await keyboard(338,42);
    await shot('keyboard-cover');
    await keyboard(532,0);
    await click('#add-cover-toggle');
    await title.focus();
    await keyboard(844,0);
    await page.evaluate(()=>{
      delete visualViewport.height;
      delete visualViewport.offsetTop;
      visualViewport.dispatchEvent(new Event('resize'));
    });
    let release,seen;
    const pending=new Promise(resolve=>release=resolve);
    const started=new Promise(resolve=>seen=resolve);
    await page.route('https://graphql.anilist.co',async route=>{
      seen();
      await pending;
      await route.fulfill({json:{data:{Page:{media:[]}}}}).catch(()=>{});
    },{times:1});
    await click('#anilist-search-btn');await started;
    await title.fill('Исправленное название');
    assert.ok(await page.locator('#anilist-search-btn').isEnabled());
    await click('#anilist-search-btn');
    await click('[data-anilist-pick="0"]');
    release();
    page.once('dialog',dialog=>dialog.dismiss());
    await click('#confirm-add-manhwa');
    assert.equal(await title.inputValue(),'Исправленное название','duplicate AniList ID with another title');
    await click('#add-unpick');
    assert.equal(await page.locator('[data-pick-type=manhwa]').getAttribute('aria-pressed'),'true');
    assert.ok(await page.evaluate(()=>editingTitle===document.querySelector('#new-title-input')&&gridBeforeAdd===document.querySelector('#library-titles')));
    await title.fill('Сохранить один раз');
    await page.evaluate(()=>{
      const input=document.querySelector('#new-title-input');
      input.focus(); input.setSelectionRange(3,3);
      qa.render();
      if(document.activeElement!==input||input.selectionStart!==3)throw new Error('lost caret');
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true}));
    });
    assert.ok(await title.isVisible());
    await page.evaluate(()=>{
      const button=document.querySelector('#confirm-add-manhwa');
      button.click();button.click();
    });
    assert.equal(await page.evaluate(()=>qa.state.manhwas.filter(m=>m.title==='Сохранить один раз'&&!m.anilistId).length),1);
    await click('#start-add-manhwa');
    await title.fill('Сохранить один раз');
    page.once('dialog',dialog=>dialog.dismiss());
    await title.press('Enter');
    assert.equal(await title.inputValue(),'Сохранить один раз');
    await page.route('https://graphql.anilist.co',route=>route.fulfill({status:429,json:{}}),{times:1});
    await click('#anilist-search-btn');
    await page.locator('.mt-anilist-error').waitFor();
    assert.ok(await page.locator('#anilist-search-btn').isEnabled());
    await title.fill('Добавление без сети');
    await title.press('Enter');
    assert.equal(await page.evaluate(()=>qa.state.manhwas.filter(m=>m.title==='Добавление без сети').length),1);
    await click('#start-add-manhwa');
    await title.fill('Проверка выхода');
    page.once('dialog',d=>d.dismiss());
    await click('[data-library-catalog]');
    assert.equal(await title.inputValue(),'Проверка выхода');
    page.once('dialog',d=>d.accept());
    await click('[data-library-catalog]');
    await page.locator('#catalog-search-toggle').waitFor();
    assert.equal(await page.locator('#library-add-sheet').count(),0);
    await click('[data-tab=library]');
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.waitForFunction(()=>!document.querySelector('#mt-winter-snow'));
    console.log('PASS mobile sheets, keyboard, cover preview, AniList, rating, manual add and reduced motion');
  } finally {await browser.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
