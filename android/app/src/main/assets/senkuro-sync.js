// Только читает закладки вошедшего пользователя и кладёт их в window.__amSync
(async () => {
  if (window.__amBusy) return;
  window.__amBusy = true;
  try {
    const host = location.hostname.endsWith('senkuro.com') ? 'com' : 'me';
    const token = (document.cookie.match(/(?:^|; )access_token=([^;]+)/) || [])[1];
    const ask = async (query, variables) => {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = 'Bearer ' + decodeURIComponent(token);
      const r = await fetch(`https://api.senkuro.${host}/graphql`, { method: 'POST', credentials: 'include', headers, body: JSON.stringify({ query, variables }) });
      const body = await r.json();
      if (!body.data) throw new Error('api');
      return body.data;
    };
    const user = (await ask('query viewer { viewer { user { id } } }', {})).viewer?.user;
    if (!user) return;
    const list = [];
    let after = null;
    for (let page = 0; page < 40; page++) {
      const data = (await ask(`query userBookmarks($userId: ID!, $after: String) {
        userBookmarks(subjectType: MANGA, userId: $userId, first: 50, after: $after) {
          pageInfo { hasNextPage endCursor }
          edges { node { number status entity { ... on Manga { slug titles { lang content } originalName { content } cover { original { url } } } } } } } }`,
        { userId: user.id, after })).userBookmarks;
      for (const { node } of data.edges) {
        const m = node.entity;
        const name = m?.titles?.find(t => t.lang === 'RU')?.content || m?.originalName?.content;
        if (name) list.push({ name, chapter: Number(node.number) || 0, url: `${location.origin}/manga/${m.slug}`, cover: m.cover?.original?.url || '',
          alt: [...(m.titles || []).map(t => t.content), m.originalName?.content].filter(Boolean),
          status: { COMPLETED: 'completed', PLANNING: 'planned', WATCHING: 'reading' }[node.status] || 'paused' });
      }
      if (!data.pageInfo.hasNextPage) break;
      after = data.pageInfo.endCursor;
    }
    window.__amSync = JSON.stringify({ user: user.id, list });
  } catch (e) { /* повторим при следующей проверке */ }
  finally { window.__amBusy = false; }
})();
