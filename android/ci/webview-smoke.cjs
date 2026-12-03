const assert = require('node:assert/strict');

async function main() {
  const tabs = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const tab = tabs.find(item => item.type === 'page' && item.url.includes('/AM-Tracker/'));
  assert.ok(tab, 'Trusted page unavailable: ' + tabs.map(item => item.url).join(', '));
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once:true});
    socket.addEventListener('error', reject, {once:true});
  });
  let id = 0;
  async function evaluate(expression) {
    const current = ++id;
    const message = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebView response timeout: ' + expression)), 30000);
      function onMessage(event) {
        const response = JSON.parse(event.data);
        if (response.id !== current) return;
        clearTimeout(timer);
        socket.removeEventListener('message', onMessage);
        resolve(response);
      }
      socket.addEventListener('message', onMessage);
      socket.send(JSON.stringify({id:current,method:'Runtime.evaluate',params:{expression,returnByValue:true}}));
    });
    if (message.error || message.result.exceptionDetails) throw new Error(JSON.stringify(message));
    return message.result.result.value;
  }
  try {
    let count = 0;
    for (let attempt=0; attempt<12 && count!==5; attempt++) {
      count = await evaluate('document.querySelectorAll("[data-tab]").length');
      if (count!==5) await new Promise(resolve => setTimeout(resolve,2000));
    }
    const info = await evaluate('({title:document.title, text:document.body?.innerText.slice(0,200), width:innerWidth})');
    assert.equal(count,5,JSON.stringify(info));
    assert.ok(await evaluate('!!window.AndroidBridge && !!window.AMNativeFallbackBack'), 'Android bridge unavailable');
    console.log('AM Tracker loaded, viewport width ' + info.width);
    await evaluate('document.querySelector("[data-winter-entry-close]")?.click()');
    for (const section of ['library','catalog','journey','awards','profile']) {
      const active = await evaluate('document.querySelector("[data-tab=' + section + ']").click(); document.querySelector("[data-tab][aria-current=page]").dataset.tab');
      assert.equal(active, section);
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth+1'), 'Overflow on '+section);
      console.log('Verified tab ' + section);
    }
    await evaluate('document.querySelector("#account-settings-open").click()');
    await new Promise(resolve => setTimeout(resolve,200));
    assert.ok(await evaluate('!!document.querySelector("#native-app-info")'), 'Missing Android settings action');
    console.log('PASS WebView launch, native integration, five tabs, settings, viewport width ' + info.width);
  } finally { socket.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
