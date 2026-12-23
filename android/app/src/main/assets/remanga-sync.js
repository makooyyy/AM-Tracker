// Только читает закладки вошедшего пользователя и кладёт их в window.__amSync
(async () => {
  if (window.__amBusy) return;
  window.__amBusy = true;
  try {
    const raw = (document.cookie.match(/(?:^|; )(?:auth:)?token=([^;]+)/) || [])[1];
    if (!raw) return;
    const headers = { Authorization: 'Bearer ' + decodeURIComponent(raw) };
    const get = async path => {
      const r = await fetch('https://api.remanga.org/api' + path, { headers });
      if (!r.ok) throw new Error(r.status);
      return r.json();
    };
    const me = await get('/users/current/');
    const id = me.content?.id ?? me.id;
    if (!id) return;
    const list = new Map();
    for (let type = 0; type <= 5; type++) {
      for (let page = 1; page <= 30; page++) {
        let body;
        try { body = await get(`/users/${id}/bookmarks/?type=${type}&count=30&page=${page}`); } catch (e) { break; }
        const items = body.content || body.results || [];
        for (const item of items) {
          const t = item.title || item;
          const name = t.rus_name || t.main_name || t.secondary_name || t.en_name;
          if (name) list.set(name, { name, chapter: 0, url: `${location.origin}/manga/${t.dir || ''}` });
        }
        if (items.length < 30) break;
      }
    }
    window.__amSync = JSON.stringify([...list.values()]);
  } catch (e) { /* повторим при следующей проверке */ }
  finally { window.__amBusy = false; }
})();
