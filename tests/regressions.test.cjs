const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function harness(saved = new Map()) {
  const elements = new Map();
  function element(attrs = {}) {
    return {
      attrs, style: {}, handlers: {}, value: '', textContent: '',
      addEventListener(name, fn) { this.handlers[name] = fn; },
      getAttribute(name) { return this.attrs[name]; },
      hasAttribute(name) { return name in this.attrs; },
      querySelectorAll() { return []; }, querySelector() { return null; }, closest() { return null; }, focus() {}, scrollIntoView() {},
      set innerHTML(html) {
        this.html = html;
        if (this === app) elements.clear();
        for (const match of html.matchAll(/<[^>]*?\sid="([^"]+)"[^>]*>/g)) {
          const attrs = Object.fromEntries([...match[0].matchAll(/([\w-]+)="([^"]*)"/g)].map(x => [x[1],x[2]]));
          elements.set(match[1], element(attrs));
        }
      },
      get innerHTML() { return this.html || ''; }
    };
  }
  const app = element();
  const fail = new Set();
  // Keep app-side seasonal checks stable across CI dates (notably Dec 1 advent prompts).
  let fixedNow = new Date(2026, 10, 30, 12).getTime();
  const FixedDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  const context = vm.createContext({
    console, URL, Date: FixedDate, setTimeout() {}, clearTimeout() {}, navigator: {},
    document: {
      documentElement: { classList: { contains() { return false; }, toggle() {} }, style: { setProperty() {} } },
      getElementById(id) { return id === 'app' ? app : elements.get(id) || null; }, querySelector() { return null; }, querySelectorAll() { return []; }, activeElement: null,
      createElement() { return { textContent: '', get innerHTML() {
        return String(this.textContent).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      } }; }
    },
    window: { AM_CHANGELOG: [], scrollTo() {}, localStorage: {
      setItem(k,v) { if (fail.has(k)) throw Error('quota'); saved.set(k,v); },
      getItem(k) { return saved.get(k) || null; }
    } }
  });
  vm.runInContext(fs.readFileSync('features.js','utf8'), context);
  let source = fs.readFileSync('app.js','utf8');
  source = source.slice(0, source.indexOf('  /* ---------- boot ---------- */')) + `
    idbAvailable = false;
    window.testApi = { escapeHtml, sanitizeImportedActivityLog, bridge: window.AMApp, saveProfile, loadProfile, buyShopItem, buyShopItems, equipShopItem, activeStyle, loadShop, saveShop, logActivity, state, newManhwa, beginRerating, editableManhwa, commitRerating,
      cancelRerating, saveRatingDrafts, loadRatingDrafts, loadChapterDrafts, save, goBack, render,
      renderLibrary, renderProfile, renderWinterRewardReveal, renderWinterCalendar, aggregateCriteria, sortedManhwas, ratedScore,
      sanitizeImportedManhwa, openWinterAdvent, updateWinterStreak,
      setWinner, getWinner, normalizeWinners, purgeAwardReferences, championsForYear,
      eligibleForMonth, lastCompletedMonthKey, renderAwardsTab, renderComparison, renderYearSummary, yearsWithData,
      openTitle, loadRecentOpened, ACHIEVEMENTS, achievementMetrics, achievementProgress, renderAchievementsTab, checkAchievements,
      persistKey, retryFailedWrites, failedWrites, storageNoticeHtml,
      flush: async function () { await Promise.all(Object.values(storageWrites).map(p => p.catch(() => {}))); },
      setWriter: function (fn) { idbAvailable = true; idbSet = fn; },
      keys: { titles: STORAGE_KEY, drafts: RATING_DRAFTS_KEY, profile: PROFILE_STORAGE_KEY,
        awards: AWARDS_STORAGE_KEY, xp: XP_STORAGE_KEY, log: ACTIVITY_LOG_STORAGE_KEY, achievements: ACHIEVEMENTS_STORAGE_KEY }
    };
  })();`;
  vm.runInContext(source, context);
  return { api: context.window.testApi, saved, fail, app, elements, setTime(date) { fixedNow=date.getTime(); } };
}
test('save remains safe when the optional Reader bridge is unavailable', () => {
  const h = harness();
  assert.doesNotThrow(() => h.api.save());
  assert.equal(h.api.state.error, null);
});

function addRated(api, score = 8) {
  const m = api.newManhwa('Rated title');
  m.rated = true; m.emotionRating = 4; m.lastRatedAt = 1700000000000;
  m.criteria.forEach(c => c.score = score);
  api.state.manhwas.push(m);
  return m;
}

test('empty review has a direct action that opens its editor without starting a rerating draft', () => {
  const h = harness(), a = h.api, m = addRated(a, 8);
  a.state.selectedId = m.id;
  a.render();
  assert.match(h.app.innerHTML, /Рецензия пока не написана/);
  assert.match(h.app.innerHTML, /id="write-rating-review-btn"[^>]*>✎ Написать рецензию/);
  h.elements.get('write-rating-review-btn').handlers.click();
  assert.ok(h.elements.get('rating-review'), 'review editor should open');
  assert.equal(h.elements.get('rating-review').value, '');
  assert.equal(Object.keys(a.state.ratingDrafts).length, 0, 'writing a review must not create a rerating draft');
  assert.equal(m.criteria.every(c => c.score === 8), true, 'saved criteria must remain unchanged');
});

test('title details have a dedicated tab and an independent information editor', () => {
  const h = harness(), a = h.api, m = addRated(a, 8);
  m.genres = ['Фэнтези'];
  a.openTitle(m.id, 'info');
  assert.match(h.app.innerHTML, /data-detail-section="rating"[\s\S]{0,500}Оценка/);
  assert.match(h.app.innerHTML, /data-detail-section="journal"[\s\S]{0,500}Дневник/);
  assert.match(h.app.innerHTML, /data-detail-section="info"[\s\S]{0,500}О тайтле/);
  assert.doesNotMatch(h.app.innerHTML, /data-detail-section="info">О тайтле<\/button><button[^>]*data-title-share/);
  assert.match(h.app.innerHTML, /id="info-edit-toggle"[^>]*>✎ Изменить/);
  h.elements.get('info-edit-toggle').onclick();
  assert.ok(h.elements.get('cover-url-input'), 'cover editor should be available');
  assert.ok(h.elements.get('notes-textarea'), 'notes editor should be available');
  assert.ok(h.elements.get('new-genre-input'), 'genre editor should be available');
  assert.match(h.app.innerHTML, /id="info-edit-toggle"[^>]*>Готово/);
  assert.equal(m.criteria.every(c => c.score === 8), true, 'editing title information must not alter rating criteria');
  h.elements.get('info-edit-toggle').onclick();
  assert.doesNotMatch(h.app.innerHTML, /id="cover-url-input"/);
});

test('legacy titles recover missing main criteria without changing their saved rating',async()=>{
  const h=harness(),a=h.api,m=addRated(a);
  m.criteria.shift();
  const oldScore=a.ratedScore(m);
  a.beginRerating(m.id);
  const added=a.editableManhwa(m.id).criteria.find(criterion=>criterion.name==='Рисовка');
  assert.equal(added.score,null);
  assert.equal(m.criteria.length,4);
  assert.equal(a.ratedScore(m),oldScore);
  await a.flush();
  const reopened=harness(h.saved).api;
  reopened.state.manhwas=[m];
  await reopened.loadRatingDrafts();
  assert.equal(reopened.editableManhwa(m.id).criteria.find(criterion=>criterion.name==='Рисовка').score,null);
  const unrated=reopened.sanitizeImportedManhwa({...m,rated:false},{});
  assert.equal(unrated.criteria.find(criterion=>criterion.name==='Рисовка').score,null);
});

test('rerating stays local as a draft, survives back and reload, and cancels without changing the rating', async () => {
  const h = harness(), a = h.api, m = addRated(a);
  a.beginRerating(m.id);
  a.editableManhwa(m.id).criteria[0].score = 2;
  a.editableManhwa(m.id).notes = 'Draft review';
  a.state.selectedId = m.id;
  a.save(); a.goBack(); await a.flush();
  assert.equal(m.criteria[0].score, 8);
  assert.equal(m.notes, '');
  assert.equal(m.ratingHistory.length, 0);
  assert.equal(JSON.parse(h.saved.get(a.keys.titles))[0].criteria[0].score, 8);
  const reopened = harness(h.saved).api;
  reopened.state.manhwas = JSON.parse(h.saved.get(a.keys.titles));
  await reopened.loadRatingDrafts();
  assert.equal(reopened.editableManhwa(m.id).criteria[0].score, 2);
  assert.equal(reopened.editableManhwa(m.id).notes, 'Draft review');
  reopened.state.selectedId = m.id; reopened.render();
  reopened.cancelRerating(m.id); await reopened.flush();
  assert.equal(reopened.editableManhwa(m.id).criteria[0].score, 8);
  assert.equal(Object.keys(reopened.state.ratingDrafts).length, 0);
});

test('Save rerating button commits exactly one previous rating and clears draft', async () => {
  const h = harness(), a = h.api, m = addRated(a);
  a.state.selectedId = m.id; a.render();
  h.elements.get('rerate-btn').handlers.click();
  a.editableManhwa(m.id).criteria[0].score = 3;
  a.render();
  h.elements.get('rating-confirm').checked = true; h.elements.get('finish-rating-btn').handlers.click();
  await a.flush();
  assert.equal(m.criteria[0].score, 3);
  assert.equal(m.ratingHistory.length, 1);
  assert.equal(m.ratingHistory[0].criteria[0].score, 8);
  assert.equal(m.ratingHistory[0].ts, 1700000000000);
  assert.equal(Object.keys(a.state.ratingDrafts).length, 0);
  assert.equal(a.state.activityLog.filter(e => e.type === 'rerated').length, 1);
  assert.equal(a.commitRerating(m.id), null);
});

test('remote rating change is preserved when committing a stale draft', async () => {
  const {api:a} = harness(), m = addRated(a);
  a.beginRerating(m.id); a.editableManhwa(m.id).criteria[0].score = 2;
  m.criteria[0].score = 9;
  assert.equal(a.commitRerating(m.id), false);
  assert.equal(m.criteria[0].score, 9);
  assert.equal(m.ratingHistory.length, 0);
  await a.flush();
});

test('unrated titles are excluded from averages, radar and rankings and display an unrated badge', () => {
  const {api:a} = harness(), rated = addRated(a, 4);
  const fresh = a.newManhwa('Unrated title');
  a.state.manhwas.push(fresh);
  assert.equal(a.ratedScore(fresh), null);
  assert.ok(a.aggregateCriteria().every(c => c.score === 4 && c.count === 1));
  a.state.sortMode = 'rating';
  assert.equal(a.sortedManhwas()[0].id, rated.id);
  assert.match(a.renderLibrary(), /Не оценено/);
  const profile = a.renderProfile();
  assert.match(profile, /data-profile-average[^>]*>40</);
  assert.ok(!profile.includes('Unrated title'));
});

test('profile reviews panel is rendered immediately below the collection panel', () => {
  const app = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'app.js'), 'utf8');
  const profile = app.slice(app.indexOf('  function renderProfile()'), app.indexOf('  function ', app.indexOf('  function renderProfile()') + 10));
  const collectionIndex = profile.indexOf('Твоя коллекция');
  const reviewsIndex = profile.indexOf('renderProfileReviews()');
  assert.ok(collectionIndex >= 0, 'collection panel should be present');
  assert.ok(reviewsIndex > collectionIndex, 'reviews panel should follow the collection panel');
});

test('errors for every user dataset remain visible until successfully retried', async () => {
  const h = harness(), a = h.api;
  for (const key of Object.values(a.keys)) {
    h.fail.add(key);
    await assert.rejects(a.persistKey(key, { value: key }));
  }
  a.state.tab = 'achievements'; a.render();
  assert.match(h.elements.get('storage-notice').innerHTML, /Повторить сохранение/);
  await a.retryFailedWrites();
  assert.equal(Object.keys(a.failedWrites).length, Object.keys(a.keys).length);
  h.fail.clear();
  await a.retryFailedWrites();
  assert.equal(Object.keys(a.failedWrites).length, 0);
  for (const key of Object.values(a.keys)) assert.equal(JSON.parse(h.saved.get(key)).value, key);
});

test('legacy imported ratings still count; a completely unrated library has no rating average', () => {
  const {api:a} = harness();
  const legacy = a.newManhwa('Legacy'); delete legacy.rated;
  assert.equal(a.ratedScore(a.sanitizeImportedManhwa(legacy, {})), 50);
  a.state.manhwas.push(a.newManhwa('Not rated'));
  assert.equal(a.aggregateCriteria().length, 0);
  assert.match(a.renderProfile(), /data-profile-average[^>]*>—</);
  assert.ok(!a.renderProfile().includes('ТОП ПО ОЦЕНКЕ'));
});

test('writes snapshot values and serialize updates; retry never restores an older value', async () => {
  const h = harness(), a = h.api, key = a.keys.profile;
  h.fail.add(key); await assert.rejects(a.persistKey(key, {n:'old'}));
  let release;
  a.setWriter((k,v) => new Promise(resolve => { release = () => { h.saved.set(k,JSON.stringify(v)); resolve(); }; }));
  const value = {n:'new'};
  const writing = a.persistKey(key,value); value.n = 'mutated later';
  const retry = a.retryFailedWrites();
  await new Promise(resolve => setImmediate(resolve));
  release(); await writing; await retry;
  assert.equal(JSON.parse(h.saved.get(key)).n, 'new');
  assert.equal(Object.keys(a.failedWrites).length, 0);
});

test('recent title metadata survives reload without exposing the removed reading shelf', async () => {
  const h = harness(), a = h.api, m = addRated(a);
  a.openTitle(m.id); await a.flush(); a.goBack();
  assert.doesNotMatch(a.renderLibrary(), /Продолжить читать|data-quick-title|mt-list-continue/);
  const b = harness(h.saved).api; b.state.manhwas = [m]; await b.loadRecentOpened();
  assert.ok(b.state.recentOpened[m.id] > 0);
  m.status = 'done';
  assert.ok(!b.renderLibrary().includes('class="mt-continue-card"'));
});

test('rerating captures review and reason, and compares added and removed criteria', async () => {
  const h = harness(), a = h.api, m = addRated(a);
  m.notes = 'Original review'; m.ratingReason = 'Original reason';
  a.beginRerating(m.id); const d = a.editableManhwa(m.id);
  d.notes = 'New review'; d.ratingReason = 'New chapters';
  d.criteria[0].score = 10; d.criteria.pop(); d.criteria.push({id:'extra',name:'Translation',score:9});
  a.state.selectedId = m.id; a.render(); h.elements.get('rating-confirm').checked = true; h.elements.get('finish-rating-btn').handlers.click();
  assert.equal(m.ratingHistory[0].notes, 'Original review');
  assert.equal(m.ratingHistory[0].reason, 'Original reason');
  assert.equal(m.ratingReason, 'New chapters');
  const html = a.renderComparison(m);
  assert.match(html, /New chapters/); assert.match(html, /Новый/); assert.match(html, /Убран/);
  await a.flush();
});


test('monthly award picker shows cover cards, searchable filters and explicit winner confirmation', () => {
  const {api:a} = harness(), m = addRated(a), key = a.lastCompletedMonthKey();
  m.lastRatedAt = new Date(key + '-15T12:00:00').getTime();
  m.coverUrl = 'https://example.com/cover.jpg';
  a.state.awardsMonth = key;
  a.state.awardsCategory = 'overall';
  let html = a.renderAwardsTab();
  assert.match(html, /mt-award-step active/);
  assert.match(html, /id="award-candidate-search"/);
  assert.match(html, /data-award-candidate-filter="picked"/);
  assert.match(html, /class="mt-nominee-cover"/);
  assert.match(html, /data-toggle-candidate=/);
  a.state.awardCandidates[key] = { overall: [m.id] };
  a.state.awardsCandidatesConfirmed = true;
  a.state.confirmWinnerPick = key + '|overall|' + m.id;
  html = a.renderAwardsTab();
  assert.match(html, /Кандидаты · 1/);
  assert.match(html, /data-pick-winner=/);
  assert.match(html, /id="confirm-award-winner"/);
  assert.match(html, /Подтвердить победителя/);
});

test('worst monthly award is opt-in and does not block the regular ceremony', () => {
  const {api:a} = harness(), m = addRated(a, 8), key = a.lastCompletedMonthKey();
  m.lastRatedAt = new Date(key + '-15T12:00:00').getTime();
  a.state.awardsMonth = key;
  a.state.awardsCategory = 'overall';
  let html = a.renderAwardsTab();
  assert.doesNotMatch(html, /data-award-category="worst"/);
  assert.doesNotMatch(html, /data-award-enable-worst=/);
  a.state.awardOptionalWorstMonth = key;
  a.state.awardsCategory = 'worst';
  html = a.renderAwardsTab();
  assert.match(html, /Худший тайтл месяца/);
  assert.match(html, /data-award-disable-worst=/);
  assert.match(html, /mt-award-step active/);
});

test('award snapshots survive rerating, renaming, deleting and backup normalization', async () => {
  const {api:a} = harness(), m = addRated(a), key = a.lastCompletedMonthKey();
  m.lastRatedAt = new Date(key+'-15T12:00:00').getTime(); m.coverUrl = 'https://example.com/old.png';
  a.state.awardCandidates[key] = {overall:[m.id]};
  assert.equal(a.setWinner(key,'overall',m.id), true);
  assert.equal(a.setWinner(key,'overall',m.id), false);
  m.title = 'Changed'; m.coverUrl = 'https://example.com/new.png'; m.criteria[0].score = 1;
  a.purgeAwardReferences(m.id); a.state.manhwas = [];
  a.state.awardWinners = a.normalizeWinners(JSON.parse(JSON.stringify(a.state.awardWinners)));
  const w = a.getWinner(key,'overall');
  assert.equal(w.title,'Rated title'); assert.equal(w.avg,80);
  assert.equal(w.coverUrl,'https://example.com/old.png'); assert.equal(w.criteria[0].score,8);
  assert.equal(a.championsForYear(Number(key.slice(0,4)))[0].manhwa.title,'Rated title');
  await a.flush();
});

test('historic rating remains eligible in its original month and archive is read-only', async () => {
  const {api:a} = harness(), m = addRated(a), key = a.lastCompletedMonthKey();
  const old = new Date(key+'-15T12:00:00').getTime();
  m.ratingHistory = [{ts:old,avg:60,criteria:m.criteria.map(c=>({...c,score:6}))}];
  m.lastRatedAt = Date.now();
  assert.equal(a.eligibleForMonth(key)[0].criteria[0].score,6);
  a.state.awardWinners['2020-01'] = {overall:m.id};
  a.state.awardWinners = a.normalizeWinners(a.state.awardWinners);
  a.state.awardsMonth = '2020-01';
  const html = a.renderAwardsTab();
  assert.match(html,/АРХИВ ПРЕМИИ/); assert.ok(!html.includes('data-pick-winner'));
  assert.ok(!html.includes('Все месяцы')); assert.ok(!html.includes('mt-month-expand'));
  assert.match(html,/class="mt-award-months"/); assert.match(html,/data-awards-month="2020-01"/);
  assert.equal(a.setWinner('2020-01','overall',m.id),false);
  assert.equal(a.getWinner('2020-01','overall').legacy,true);
  await a.flush();
});

test('comparison calculates signed deltas and handles zero change', () => {
  const f = require('../features.js');
  const d = f.comparison({avg:72,criteria:[{name:'Plot',score:7},{name:'Art',score:8}]},
    {avg:86,criteria:[{name:'Plot',score:9},{name:'Art',score:8}]});
  assert.equal(d.delta,14); assert.equal(d.rows[0].delta,2); assert.equal(d.rows[1].delta,0);
});

test('annual awards share tied places, exclude anti-awards and unfinished months, and preserve snapshots', () => {
  const f = require('../features.js');
  const a = {id:'a',title:'Alpha',avg:80,awardSnapshot:1}, b = {id:'b',title:'Beta',avg:90,awardSnapshot:1};
  const winners = {'2025-01':{overall:a,Art:a,Plot:b,worst:b},'2025-02':{overall:b,Art:b,Plot:a},'2026-01':{overall:a}};
  const data = f.annualAwards(winners,2025,new Date(2026,1,1).getTime());
  assert.equal(data.awardCount,6);
  assert.equal(data.leaders.length,2);
  assert.deepEqual(data.ranking.map(r=>r.place),[1,1]);
  assert.equal(data.categories.Art.length,2);
  assert.equal(data.months['2025-01'].count,3);
  assert.equal(data.leaders[0].winner.month,'2025-02');
  a.title = 'Renamed'; assert.equal(data.leaders[0].winner.title,'Alpha');
  const unfinished = f.annualAwards(winners,2025,new Date(2025,1,15).getTime());
  assert.equal(unfinished.awardCount,3);
  assert.equal(unfinished.leaders[0].winner.id,'a');
  assert.equal(f.annualAwards({},2025).ranking.length,0);
});

test('annual recap uses historical scores from the selected year, even for titles added earlier', () => {
  const {api:a} = harness(), m = addRated(a);
  m.createdAt = new Date(2020,1,1).getTime(); m.lastRatedAt = new Date(2026,1,1).getTime();
  m.ratingHistory = [{ts:new Date(2024,4,1).getTime(),avg:60,criteria:m.criteria.map(c=>({...c,score:6}))},
    {ts:new Date(2024,8,1).getTime(),avg:70,criteria:m.criteria.map(c=>({...c,score:7}))}];
  a.state.awardsYear = 2024;
  assert.ok(a.yearsWithData().includes(2024));
  assert.match(a.renderYearSummary(), /<strong>70<\/strong><span>средняя оценка года/);
  assert.match(a.renderYearSummary(), /Оценено тайтлов: 1/);
});

test('achievement progress measures targets, preserves earned medals and never grants XP on render', () => {
  const {api:a} = harness();
  for (let i=0;i<6;i++) addRated(a);
  const collection = a.ACHIEVEMENTS.find(x=>x.id==='collect_10');
  let progress = a.achievementProgress(collection,a.achievementMetrics());
  assert.equal(progress.current,6); assert.equal(progress.target,10); assert.equal(progress.fraction,.6);
  a.state.unlockedAchievements.collect_10 = 1700000000000;
  a.state.manhwas = [];
  progress = a.achievementProgress(collection,a.achievementMetrics());
  assert.equal(progress.current,10); assert.equal(progress.unlocked,true);
  const xp = a.state.totalXp, medals = JSON.stringify(a.state.unlockedAchievements);
  assert.match(a.renderAchievementsTab(), /КОЛЛЕКЦИЯ НАГРАД.*1 <span>из \d+<\/span>.*15 XP за достижения/);
  assert.equal(a.state.totalXp,xp); assert.equal(JSON.stringify(a.state.unlockedAchievements),medals);
  a.state.achievementFilter='earned'; a.state.achievementCategory='Библиотека';
  assert.match(a.renderAchievementsTab(), /Показано: 1/);
});

test('40 new achievements use consistent metrics and award XP only once', async () => {
  const f = require('../features.js');
  const {api:a} = harness();
  assert.equal(a.ACHIEVEMENTS.length,new Set(a.ACHIEVEMENTS.map(x=>x.id)).size);
  const m = addRated(a); m.notes = '   '; m.coverUrl = 'https://example.com/cover.png';
  m.ratingHistory = [{ts:1700000000000,avg:70,criteria:m.criteria}];
  a.state.activityLog = [{ts:1700000000000,type:'add'},{ts:1700000001000,type:'rated'}];
  let metrics = a.achievementMetrics();
  assert.equal(metrics.rerated,1); assert.equal(metrics.activeDays,1); assert.equal(metrics.covered,1); assert.equal(metrics.annotated,0);
  const newGoals = a.ACHIEVEMENTS.filter(x=>x.metric);
  assert.equal(newGoals.length,40);
  for (const goal of newGoals) {
    const p = a.achievementProgress(goal,metrics);
    assert.equal(goal.check(),metrics[goal.metric] >= goal.target);
    assert.equal(p.current,Math.min(metrics[goal.metric],goal.target));
  }
  a.checkAchievements(); const xp = a.state.totalXp;
  assert.ok(a.state.unlockedAchievements.journey_rerated_1);
  a.checkAchievements(); assert.equal(a.state.totalXp,xp);
  a.state.manhwas = []; a.checkAchievements();
  assert.ok(a.state.unlockedAchievements.journey_rerated_1);
  await a.flush();
});

const J = require('../features.js');
test('first rating requires selected criteria and confirmation and never grants XP on accidental save',async()=>{
 const h=harness(),a=h.api,m=a.newManhwa('Unrated');a.state.manhwas=[m];a.state.selectedId=m.id;a.render();
 const xp=a.state.totalXp;
 h.elements.get('finish-rating-btn').handlers.click();
 assert.equal(m.rated,false);assert.equal(a.state.totalXp,xp);
 assert.match(h.elements.get('rating-confirm-error').textContent,/каждому критерию/);
 h.elements.get('rating-confirm').checked=true;h.elements.get('finish-rating-btn').handlers.click();
 assert.equal(m.rated,false);
 m.criteria.forEach(criterion=>criterion.score=7);
 h.elements.get('rating-confirm').checked=false;h.elements.get('finish-rating-btn').handlers.click();
 assert.match(h.elements.get('rating-confirm-error').textContent,/подтверди/);
 h.elements.get('rating-confirm').checked=true;h.elements.get('finish-rating-btn').handlers.click();
 assert.equal(m.rated,true);await a.flush();
});
test('chapter draft survives render but is cleared with account data',async()=>{
 const h=harness(),a=h.api,m=addRated(a);a.state.selectedId=m.id;a.render();
 const input=h.elements.get('chapter-text');input.value='Private chapter draft';input.handlers.input();
 a.render();assert.equal(h.elements.get('chapter-text').value,'Private chapter draft');
 const reopened=harness(h.saved);reopened.api.state.manhwas=[m];reopened.api.loadChapterDrafts();reopened.api.state.selectedId=m.id;reopened.api.render();
 assert.equal(reopened.elements.get('chapter-text').value,'Private chapter draft');
 await a.bridge.wipeLocal();a.state.manhwas=[m];a.state.selectedId=m.id;a.render();
 assert.equal(h.elements.get('chapter-text').value,'');
 const next=harness(h.saved);next.api.state.manhwas=[m];next.api.loadChapterDrafts();next.api.state.selectedId=m.id;next.api.render();
 assert.equal(next.elements.get('chapter-text').value,'');
});
test('chapter drafts from a previous reading pass are not restored into the new pass',()=>{
 const h=harness(),m=addRated(h.api);h.api.state.selectedId=m.id;h.api.render();
 const input=h.elements.get('chapter-text');input.value='Old pass';input.handlers.input();
 m.readingRun=2;const next=harness(h.saved);next.api.state.manhwas=[m];next.api.loadChapterDrafts();next.api.state.selectedId=m.id;next.api.render();
 assert.equal(next.elements.get('chapter-text').value,'');
});
test('reading links are safe and legacy chapter scores remain intact',()=>{
 assert.equal(J.readingUrl('javascript:alert(1)'),'');
 assert.equal(J.readingUrl('https://user:password@example.com'),'');
 assert.equal(J.readingUrl('https://senkuro.com/manga/test'),'https://senkuro.com/manga/test');
 const entries=[{id:'later',chapter:12,ts:200,rating:1},{id:'first',chapter:12,ts:100,rating:10},{id:'next',chapter:14,ts:300,text:'note'}];
 assert.equal(J.hasChapterRating(entries,12),true);assert.equal(J.hasChapterRating(entries,14),false);
 assert.deepEqual(J.chapterScores(entries).map(x=>x.id),['first']);assert.equal(entries.length,3);
 assert.equal(J.readingProgress({journal:entries}).chapter,14);
 assert.equal(J.readingProgress({journal:entries,reading:{chapter:5}}).chapter,5);
});
test('reading progress and recommendation feedback survive backup normalization and cloud roundtrip',async()=>{
 const a=harness().api,m=addRated(a);m.reading={chapter:42.5,url:'https://senkuro.com/manga/test',updatedAt:100};
 a.state.profile.journey={feedback:[{id:102,action:'like',ts:100,genres:['Фэнтези']}],goals:[],duels:[]};
 assert.deepEqual(JSON.parse(JSON.stringify(a.sanitizeImportedManhwa(m,{}).reading)),m.reading);
 const cloud=syncHarness();await cloud.engine(a).sync();const b=harness().api;await cloud.engine(b).sync();
 assert.deepEqual(JSON.parse(JSON.stringify(b.state.manhwas[0].reading)),m.reading);
 assert.equal(b.state.profile.journey.feedback[0].action,'like');
 assert.equal(J.cleanFeedback([{id:1,action:'hide',ts:1},{id:1,action:'read',ts:2},{id:2,action:'invalid',ts:3}]).length,1);
});
test('annual personal recap spans months and appears only for completed years, never in profile',()=>{
 const a=harness().api,y=new Date().getFullYear()-1,m=a.newManhwa('Year test');
 m.createdAt=new Date(y,0,1).getTime();m.journal=[{id:'a',chapter:1,text:'one',ts:new Date(y,0,5).getTime()},{id:'b',chapter:1,text:'again',ts:new Date(y,8,5).getTime()},{id:'c',chapter:2,rating:9,ts:new Date(y,11,31,23).getTime()},{id:'d',chapter:3,rating:10,ts:new Date(y+1,0,1).getTime()}];
 a.state.manhwas=[m];a.state.awardsYear=y;
 const d=J.monthlyRecap(String(y),[m],[],{},[],{},()=>0);assert.equal(d.chapters,2);assert.equal(d.chapterBest.rating,9);
 assert.match(a.renderYearSummary(),/recap-download/);assert.doesNotMatch(a.renderProfile(),/recap-download|recap-month/);
 m.createdAt=Date.now();a.state.awardsYear=y+1;assert.doesNotMatch(a.renderYearSummary(),/recap-download/);
});
test('AniList requests omit inactive filters rather than sending null',()=>{
 const raw={page:1,search:null,country:null,genre:'',status:undefined,sort:['POPULARITY_DESC','ID']};
 assert.deepEqual(J.aniListVariables(raw),{page:1,sort:['POPULARITY_DESC','ID']});
 assert.deepEqual(J.aniListVariables({...raw,search:'Solo Leveling',country:'KR'}),{page:1,search:'Solo Leveling',country:'KR',sort:['POPULARITY_DESC','ID']});
 assert.equal(raw.country,null);
});
test('Halloween uses event dates and unique chapters, excludes future and old activity',()=>{
 const now=new Date(2026,9,22,12).getTime(),ts=new Date(2026,9,20,12).getTime();
 const m={id:'a',rated:true,lastRatedAt:ts,genres:['Ужасы'],completedAt:ts,journal:[{id:'a',chapter:1,ts,text:'Note',rating:8},{id:'b',chapter:1,ts,text:'Again',rating:9},{id:'c',chapter:2,ts:new Date(2026,9,1).getTime(),text:'Old'},{id:'d',chapter:3,ts:now+1000,text:'Future'}]};
 const p=J.halloweenProgress([m],[],{},now);
 assert.equal(p.notes,1);assert.equal(p.ratings,1);assert.equal(p.dark,1);assert.equal(p.finished,1);assert.equal(p.days,1);
 assert.equal(J.halloweenWindow(new Date(2026,10,2,23,59).getTime()).active,true);
 assert.equal(J.halloweenWindow(new Date(2026,10,3).getTime()).active,false);
 assert.equal(J.halloweenWindow(new Date(2026,9,17).getTime()).upcoming,true);
});
test('Halloween cosmetics require earned quests and cannot be bought or imported as purchases',()=>{
 const a=harness().api,id='theme-h26-harvest';a.state.totalXp=10000;
 assert.equal(a.buyShopItem(id),false);assert.deepEqual(J.cleanShop({[id]:123},10000),{});
 a.state.profile.style={theme:id};assert.equal(a.activeStyle().theme,'');
 a.state.unlockedAchievements.h26_stories=123;assert.equal(a.activeStyle().theme,id);
});
test('different offline Halloween rewards merge once and preserve cosmetics',async()=>{
 const cloud=syncHarness(),a=harness().api,b=harness().api;
 a.state.totalXp=1060;a.state.unlockedAchievements={h26_lantern:12};
 b.state.totalXp=1100;b.state.unlockedAchievements={h26_stories:13};
 await cloud.engine(a).sync();await cloud.engine(b).sync();await cloud.engine(a).sync();
 assert.equal(a.state.totalXp,1160);assert.ok(a.state.unlockedAchievements.h26_stories);
 const c=harness().api;await cloud.engine(c).sync();assert.equal(c.state.totalXp,1160);
 assert.equal(J.goalRewardXp(Object.fromEntries(J.halloweenQuests.map(q=>[q.id,1]))),800);
});
test('monthly recap counts saved activity only within selected month',()=>{
 const ts=new Date(2026,8,15).getTime(),later=new Date(2026,9,1).getTime();
 const m={id:'a',title:'History',rated:true,criteria:[{score:40}],lastRatedAt:later,completedAt:ts,
 ratingHistory:[{ts,criteria:[{score:90}]}],journal:[{id:'1',chapter:1,ts,rating:8},{id:'2',chapter:1,ts:ts+1,text:'Note'},{id:'3',chapter:2,ts:later,rating:10}]};
 const data=J.monthlyRecap('2026-09',[m],[{ts,type:'rate',xp:20},{ts,type:'note'},{ts:later,type:'rate',xp:100},{ts,type:'status',manhwaId:'a',extra:{status:'done'}}],{goal_reward_test:ts,other:later},[{id:'goal_reward_test',xp:150},{id:'other',xp:500}],{note:5},c=>c[0].score);
 assert.equal(data.chapters,1);assert.equal(data.finished,1);assert.equal(data.goals,1);assert.equal(data.xp,175);
 assert.equal(data.best.score,90);assert.equal(data.chapterBest.rating,8);
 const empty=J.monthlyRecap('2025-01',[m],[],{},[],{},c=>c[0].score);
 assert.equal(empty.xp,0);assert.equal(empty.best,null);assert.equal(empty.chapterBest,null);
});
test('shop collections contain valid public theme frame and badge',()=>{
 for(const set of J.shopCollections){
  const items=set.items.map(J.shopItem);assert.ok(items.every(i=>i&&!i.exclusive));
  assert.deepEqual(items.map(i=>i.kind).sort(),['badge','frame','theme']);
 }
});
test('profile outfits sanitize duplicates and survive cloud roundtrip',async()=>{
 const a=harness().api,cloud=syncHarness();
 const outfit={id:'night',name:'Night',a:{t:'letter',c:1},style:{theme:'theme-forest'}};
 a.state.profile=a.bridge.sanitizeProfile({outfits:[outfit,outfit,{id:'',name:'Bad'}]});
 assert.equal(a.state.profile.outfits.length,1);
 await cloud.engine(a).sync();const b=harness().api;await cloud.engine(b).sync();
 assert.equal(b.state.profile.outfits[0].name,'Night');assert.equal(b.state.profile.outfits[0].style.theme,'theme-forest');
 assert.equal(b.state.profile.outfits[0].a.t,'letter');
});
test('duels avoid repeats in either direction, filter by genre and handle exhausted pools',()=>{
  const list=[{id:'a',rated:true,genres:['Драма']},{id:'b',rated:true,genres:['Драма']},{id:'c',rated:false}];
  assert.equal(J.duelPair(list,[],'Драма',0).length,2);
  assert.equal(J.duelPair(list,[{a:'b',b:'a',winner:'b'}],'',0),null);
  assert.equal(J.duelPair(list,[],'Комедия',0),null);
});
test('journal validation and goal snapshots exclude existing results and duplicate genres',()=>{
  assert.deepEqual(J.journal([null,{id:'x',text:'x',chapter:-1,ts:1}]),[]);
  const list=[{id:'a',status:'done',rated:true,genres:['Драма','Драма'],journal:[{id:'n',text:'note',chapter:1,ts:1}]}];
  assert.deepEqual(J.goalKeys(list,'done'),['a']);
  assert.deepEqual(J.goalKeys(list,'genres'),['Драма']);
  assert.deepEqual(J.goalKeys(list,'journal'),['a:n']);
  assert.deepEqual(J.cleanJourney({goals:[{id:'bad',started:1}],duels:[{a:'a',b:'a',winner:'a'}]}),{annualPicks:[],pins:[],personal:[],feedback:[],goals:[],duels:[]});
});

test('personal goals and pinned achievements survive profile validation without duplicates',()=>{
  const goal={id:'personal_x',metric:'reviews',name:'Критик',started:1,target:2,baseline:['a'],earned:['b']};
  const journey=J.cleanJourney({pins:['a','a',null,'b','c','d'],personal:[
    {...goal,metric:'invalid'},{...goal,target:0},{...goal,earned:['b','b']},goal
  ]});
  assert.deepEqual(journey.pins,['a','b','c']);
  assert.deepEqual(journey.personal,[goal]);
  assert.deepEqual(J.goalKeys([{id:'a',rated:true,ratingReview:' '},{id:'b',rated:true,ratingReview:'Отлично'}],'reviews'),['b']);
});

test('chosen goals count only new results, persist progress and survive backup sanitization', async()=>{
  const {api,saved}=harness();const m=addRated(api);m.status='reading';
  api.state.profile.journey={goals:[{id:'finish3',started:Date.now(),baseline:[],earned:[]}],duels:[{a:m.id,b:'other',winner:m.id}]};
  m.status='done';api.save();await api.flush();
  assert.equal(api.state.profile.journey.goals[0].earned.length,1);
  api.save();await api.flush();assert.equal(api.state.profile.journey.goals[0].earned.length,1);
  api.state.manhwas=[];api.save();await api.flush();assert.equal(api.state.profile.journey.goals[0].earned.length,1);
  const stored=JSON.parse(saved.get(api.keys.profile));assert.equal(stored.journey.goals[0].earned.length,1);
  const clean=api.sanitizeImportedManhwa({...m,journal:[{id:'note',ts:1,chapter:74,text:'Текст',spoiler:true}]},{});
  assert.equal(clean.journal[0].chapter,74);
});

test('random duels share a genre and replace both participants when possible',()=>{
  const list=['a','b','c','d'].map(id=>({id,rated:true,genres:['Фэнтези']}));
  list.push({id:'e',rated:true,genres:['Спорт']});
  const pair=J.duelPair(list,[],'',['a','b'],()=>0);
  assert.deepEqual(pair.map(m=>m.id),['c','d']);
  assert.equal(J.duelPair([{id:'a',rated:true,genres:['Фэнтези']},{id:'b',rated:true,genres:['Спорт']}],[],'',[],()=>0),null);
  assert.notDeepEqual(J.duelPair(list,[],'',[],()=>0).map(m=>m.id).sort(),J.duelPair(list,[],'',[],()=>.99).map(m=>m.id).sort());
});
test('discovery uses latest reading and excludes saved IDs, translations and aliases',()=>{
  const list=[{id:'a',title:'Поднятие уровня в одиночку',rated:true,status:'done',completedAt:20},{id:'b',title:'Other',status:'reading',journal:[{id:'n',text:'t',chapter:1,ts:30}]},{id:'c',title:'Plan',rated:true,status:'plan',lastRatedAt:100},{id:'d',title:'Stored',anilistId:12,status:'plan'}];
  assert.deepEqual(J.recentReading(list).map(m=>m.id),['b','a']);
  const media=[{id:10,title:{english:'Solo Leveling'},synonyms:['Поднятие уровня в одиночку']},{id:11,title:{english:'New title'}},{id:12,title:{english:'Unrelated spelling'}}];
  assert.deepEqual(J.unseenMedia(media,list).map(m=>m.id),[11]);
});

function syncHarness() {
  const ctx=vm.createContext({window:{},console});
  const source=fs.readFileSync('sync.js','utf8').replace('root.AMSync = setupBrowserApi();','root.syncTest = {createEngine, freshMeta};');
  vm.runInContext(source,ctx);
  const docs=new Map();let clock=100;
  const remote={pull:async()=>({docs:[...docs.values()],maxSrv:clock}),push:async(items,confirm)=>{items.forEach(d=>docs.set(d.key,JSON.parse(JSON.stringify(d))));confirm(items.map(d=>d.key));}};
  return {docs,engine(api,meta){return ctx.window.syncTest.createEngine({host:api.bridge,remote,meta:meta||ctx.window.syncTest.freshMeta('test',''),saveMeta:async()=>{},clock:()=>++clock});}};
}
test('the advent double survives activity and applies once to a gift',()=>{
  const h=harness(),{api}=h;
  h.setTime(new Date(2026,11,13,12));
  assert.equal(api.openWinterAdvent(13),true);
  api.state.winter.lastSpawn=new Date(2026,11,13,12).getTime();
  api.logActivity('add','a','Demo title');
  assert.equal(api.state.winter.doubleNext,true);
  h.setTime(new Date(2026,11,14,12));
  assert.equal(api.openWinterAdvent(14),true);
  assert.equal(api.state.winter.history.find(entry=>entry.id==='advent:14').xp,80);
  assert.equal(api.state.winter.doubleUsed,true);
  h.setTime(new Date(2026,11,15,12));
  assert.equal(api.openWinterAdvent(15),true);
  assert.equal(api.state.winter.history.find(entry=>entry.id==='advent:15').xp,20);
});

test('moving the clock backwards does not award the same winter day again',()=>{
  const h=harness(),{api}=h;
  for(const day of [1,2]){h.setTime(new Date(2026,11,day,12));api.updateWinterStreak();}
  const flakes=api.state.winter.flakes;
  h.setTime(new Date(2026,11,1,18));api.updateWinterStreak();
  assert.equal(api.state.winter.flakes,flakes);
  assert.equal(api.state.winter.lastDay,'2026-12-02');
  h.setTime(new Date(2026,11,3,12));api.updateWinterStreak();
  assert.equal(api.state.winter.streak,3);
});

test('a stale device cannot restore a redeemed advent double',async()=>{
  const cloud=syncHarness(),a=harness().api,b=harness().api;
  Object.assign(a.state.winter,{opened:[13],doubleNext:true});
  Object.assign(b.state.winter,{opened:[13,14],doubleNext:false,doubleUsed:true});
  const ea=cloud.engine(a),eb=cloud.engine(b);
  await ea.sync();await eb.sync();await ea.sync();
  for(const api of [a,b]){
    assert.equal(api.state.winter.doubleNext,false);
    assert.equal(api.state.winter.doubleUsed,true);
  }
});

test('winter sync keeps one exchange and never restores spent freezes or a cleared goal', async()=>{
  const cloud=syncHarness(),a=harness().api,b=harness().api;
  const entry=(ts,xp,coins)=>({id:'winter-convert',title:'Exchange',type:'convert',ts,xp,coins,flakes:-100,spent:100,earned:0});
  Object.assign(a.state.winter,{converted:true,convertedAmount:100,bank:20,coins:40,spent:102,
    history:[entry(100,500,0)],freezeGrants:[0],freezeUses:[1],shopGoal:{id:'',at:102}});
  Object.assign(b.state.winter,{converted:true,convertedAmount:100,bank:10,coins:790,spent:100,
    history:[entry(101,0,750)],freezeGrants:[0],freezeUses:[],freezes:1,shopGoal:{id:'winter-aurora',at:99}});
  a.state.totalXp=600;
  b.state.totalXp=100;
  const ea=cloud.engine(a),eb=cloud.engine(b);
  await ea.sync();await eb.sync();await ea.sync();
  for(const api of [a,b]){
    assert.equal(api.state.totalXp,600);
    assert.equal(api.state.winter.coins,40);
    assert.equal(api.state.winter.bank,20);
    assert.equal(api.state.winter.flakes,0);
    assert.equal(api.state.winter.freezes,0);
    assert.equal(api.state.winter.conversionChoice,'xp');
    assert.equal(api.state.winter.shopGoal.id,'');
    assert.equal(api.state.winter.history.filter(e=>e.id==='winter-convert').length,1);
  }
});
test('selected goals and earned progress survive cloud sign-in, local reload and removal',async()=>{
  const cloud=syncHarness(),a=harness();
  a.api.state.profile.journey={goals:[{id:'finish3',started:10,baseline:['old'],earned:['new']}],duels:[{a:'one',b:'two',winner:'one'}]};
  a.api.saveProfile();await a.api.flush();
  const engine=cloud.engine(a.api);await engine.sync();
  assert.equal(JSON.parse(cloud.docs.get('profile').json).journey.goals[0].id,'finish3');
  const signedIn=harness();await cloud.engine(signedIn.api).sync();await signedIn.api.flush();
  assert.equal(signedIn.api.state.profile.journey.goals[0].id,'finish3');
  assert.deepEqual(Array.from(signedIn.api.state.profile.journey.goals[0].earned),['new']);
  assert.equal(signedIn.api.state.profile.journey.duels.length,1);
  const reloaded=harness(signedIn.saved);await reloaded.api.loadProfile();
  assert.equal(reloaded.api.state.profile.journey.goals[0].id,'finish3');
  a.api.state.profile.journey.goals=[];a.api.saveProfile();engine.noteChange();await engine.sync();
  const another=harness();await cloud.engine(another.api).sync();
  assert.equal(another.api.state.profile.journey.goals.length,0,'removed goals must not return');
});

test('upgrade restores goals omitted by old cloud parser without reviving removed goals',async()=>{
  const cloud=syncHarness(),device=harness();
  device.api.state.profile.n='Reader';
  const old=cloud.engine(device.api);await old.sync();
  const doc=cloud.docs.get('profile');
  const remoteProfile=JSON.parse(doc.json);
  remoteProfile.journey={goals:[{id:'notes10',started:10,baseline:[],earned:['a:n']}],duels:[]};
  doc.json=JSON.stringify(remoteProfile);
  delete old.meta.profileJourneyVersion;old.meta.watermark=999999;
  const repaired=cloud.engine(device.api,old.meta);
  assert.equal(repaired.meta.watermark,0);
  await repaired.sync();await device.api.flush();
  assert.equal(device.api.state.profile.journey.goals[0].id,'notes10');
  assert.equal(device.api.state.profile.journey.goals[0].earned.length,1);
  device.api.state.profile.journey.goals=[];
  repaired.noteChange();
  doc.updatedAt=repaired.meta.profile.u; // stale remote echo ties with pending edit
  await repaired.sync();
  assert.equal(device.api.state.profile.journey.goals.length,0);
  assert.equal(JSON.parse(cloud.docs.get('profile').json).journey.goals.length,0);
});

test('shop earns alongside XP, charges once, preserves rank XP and rejects unaffordable items',async()=>{
  const {api,saved}=harness();api.state.totalXp=200;
  assert.equal(J.coinBalance(api.state.totalXp,api.state.shop),200);
  assert.equal(api.buyShopItem('theme-dusk'),true);
  assert.equal(api.state.totalXp,200);
  assert.equal(J.coinBalance(200,api.state.shop),50);
  assert.equal(api.buyShopItem('theme-dusk'),false);
  assert.equal(api.buyShopItem('frame-crown'),false);
  api.equipShopItem('theme-dusk');assert.equal(api.activeStyle().theme,'theme-dusk');
  api.equipShopItem('frame-crown');assert.equal(api.activeStyle().frame,'');
  const before=api.state.totalXp;api.logActivity('add','new','New',{});
  assert.ok(api.state.totalXp>before);
  assert.equal(J.coinBalance(api.state.totalXp,api.state.shop),50+api.state.totalXp-before);
  await api.flush();const again=harness(saved);again.api.state.totalXp=api.state.totalXp;
  await again.api.loadShop();await again.api.loadProfile();
  assert.equal(again.api.activeStyle().theme,'theme-dusk');assert.equal(J.coinBalance(again.api.state.totalXp,again.api.state.shop),J.coinBalance(api.state.totalXp,api.state.shop));
});
test('checkout rejects a partial purchase and saves the full batch as one shop snapshot',async()=>{
  const {api,saved}=harness();
  const ids=['theme-dusk','frame-orbit'];
  const shopKey='manhwa-tracker:shop:v1';
  api.state.totalXp=269;
  assert.equal(api.buyShopItems(ids),false);
  assert.deepEqual(Object.keys(api.state.shop),[]);
  assert.equal(saved.has(shopKey),false);
  api.state.totalXp=270;
  assert.equal(api.buyShopItems([...ids,'badge-w26-snowflake']),false);
  assert.deepEqual(Object.keys(api.state.shop),[]);
  assert.equal(api.buyShopItems([...ids,ids[0]]),true);
  assert.equal(api.buyShopItems(ids),false);
  await api.flush();
  assert.deepEqual(Object.keys(JSON.parse(saved.get(shopKey))),ids);
  assert.equal(J.coinBalance(270,api.state.shop),0);
});
test('shop merge deduplicates purchases and deterministically resolves simultaneous overspending',()=>{
  const a={'theme-dusk':10},b={'theme-ocean':11};
  assert.deepEqual(J.mergeShop(a,b,300),{'theme-dusk':10});
  assert.deepEqual(J.mergeShop(b,a,300),J.mergeShop(a,b,300));
  assert.deepEqual(J.mergeShop(a,{'theme-dusk':12},300),a);
  assert.equal(J.coinBalance(300,J.mergeShop(a,b,300)),150);
  assert.deepEqual(J.cleanShop({'unknown':1,'frame-orbit':-1,'theme-dusk':NaN},999),{});
});
test('cloud roundtrip preserves bought items, equipped style and spent balance',async()=>{
  const cloud=syncHarness(),a=harness();a.api.state.totalXp=1000;
  a.api.buyShopItem('theme-ocean');a.api.buyShopItem('frame-frost');a.api.equipShopItem('theme-ocean');a.api.equipShopItem('frame-frost');
  await cloud.engine(a.api).sync();
  const b=harness();await cloud.engine(b.api).sync();await b.api.flush();
  assert.equal(b.api.state.totalXp,1000);
  assert.equal(J.coinBalance(b.api.state.totalXp,b.api.state.shop),530);
  assert.equal(b.api.activeStyle().theme,'theme-ocean');assert.equal(b.api.activeStyle().frame,'frame-frost');
  assert.equal(Object.keys(b.api.state.shop).length,2);
});
test('user text is safe in quoted HTML attributes',()=>{
  const {api}=harness();
  assert.equal(api.escapeHtml('Title "quoted" & <tag>'), 'Title &quot;quoted&quot; &amp; &lt;tag&gt;');
});
test('invalid dates in imported activity do not reach cloud month grouping',async()=>{
  const {api}=harness();
  api.state.activityLog=api.sanitizeImportedActivityLog([{ts:1e100,type:'add'},{ts:100,type:'add'}]);
  assert.equal(api.state.activityLog.length,1);
  const cloud=syncHarness();await cloud.engine(api).sync();
  assert.ok(cloud.docs.has('log:1970-01'));
});
test('account wipe discards pending recommendations and previous reader context',()=>{
  const {api}=harness();let aborted=false;
  api.state.journeyUI.results=[{id:123}];
  api.state.journeyUI.discoveryAbort={abort(){aborted=true;}};
  api.state.journeyUI.discoveryKey='previous-user';
  api.bridge.wipeLocal();
  assert.equal(aborted,true);
  assert.equal(api.state.journeyUI.results.length,0);
  assert.equal(api.state.journeyUI.discoveryKey,undefined);
});
test('cloud rejects non-finite XP and invalid activity timestamps',async()=>{
 const cloud=syncHarness(),h=harness();
 cloud.docs.set('progress',{kind:'progress',id:'',json:'{"x":1e999,"a":{},"shop":{}}',epoch:0,updatedAt:10});
 cloud.docs.set('log:1970-01',{kind:'log',id:'1970-01',json:JSON.stringify([{ts:1e100,type:'add'},{ts:100,type:'add'}]),epoch:0,updatedAt:10});
 await cloud.engine(h.api).sync();
 assert.equal(h.api.state.totalXp,0);
 assert.equal(h.api.state.activityLog.length,1);
});
test('shop catalog references existing assets and unique valid items',()=>{
 assert.equal(new Set(J.shopItems.map(x=>x.id)).size,J.shopItems.length);
 for(const item of J.shopItems){assert.ok(((item.exclusive||item.eventOnly)?item.price===0:item.price>0)&&Number.isInteger(item.price));assert.ok(J.shopRarities[item.rarity]);if(item.image)assert.ok(fs.existsSync(item.image),item.image);}
});
test('all 21 refreshed classic profile ornaments have dedicated SVG artwork',()=>{
 const ids=['theme-rose','theme-gold','frame-frost','badge-legend','theme-aurora','theme-ink','badge-quill','badge-sakura','badge-moon','frame-silver','frame-eclipse','frame-petals','theme-lavender','theme-seafoam','frame-chalk','frame-copper','frame-denim','frame-lilac','badge-tea','badge-compass','badge-spark'];
 assert.equal(ids.length,21);
 for(const id of ids){
  const item=J.shopItem(id),expected='assets/shop/profile/'+id+'.svg';
  assert.ok(item,item.id||id);assert.equal(item.image,expected,id);
  const svg=fs.readFileSync(expected,'utf8');
  assert.match(svg,/<svg(?:\s|>)/,id);assert.match(svg,/<title(?:\s|>)/,id);
 }
 assert.equal(ids.filter(id=>J.shopItem(id).kind==='theme').length,6);
 assert.equal(ids.filter(id=>J.shopItem(id).kind==='frame').length,8);
 assert.equal(ids.filter(id=>J.shopItem(id).kind==='badge').length,7);
});
test('exclusive cosmetics cannot be bought or granted by importing purchases',()=>{
 const {api}=harness();api.state.totalXp=100000;
 for(const id of ['theme-freefall','frame-freefall','badge-owner']){
   assert.equal(api.buyShopItem(id),false);
   api.state.shop[id]=1;api.equipShopItem(id);
 }
 assert.equal(api.activeStyle().theme,'');
 assert.deepEqual(J.cleanShop({'theme-freefall':1,'badge-owner':1},100000),{});
 assert.deepEqual(J.mergeShop({'frame-freefall':1},{},100000),{});
});
test('owner eligibility requires the verified account, not nickname or imported profile',async()=>{
 const ctx=vm.createContext({window:{},console,crypto:require('node:crypto').webcrypto,TextEncoder,Uint8Array});
 vm.runInContext(fs.readFileSync('sync.js','utf8').replace('root.AMSync = setupBrowserApi();','root.checkOwner = verifiedOwner;'),ctx);
 assert.equal(await ctx.window.checkOwner({email:'other@example.test',emailVerified:true}),false);
 assert.equal(await ctx.window.checkOwner(null),false);
 ctx.crypto={subtle:{digest:async()=>Uint8Array.from(Buffer.from('342f6208633b9708f2eec434d8f9c89eb36871c0c5f3f082bb6727754c73ca92','hex')).buffer}};
 assert.equal(await ctx.window.checkOwner({email:'owner@example.test',emailVerified:true}),true);
 assert.equal(await ctx.window.checkOwner({email:'owner@example.test',emailVerified:false}),false);
});
test('completed goals grant XP and coins once, including already completed goals',async()=>{
 const h=harness(),a=h.api;
 a.ACHIEVEMENTS.filter(x=>!x.id.startsWith('goal_reward_')).forEach(x=>a.state.unlockedAchievements[x.id]=1);
 a.state.totalXp=1000;
 a.state.profile.journey={goals:[{id:'finish3',started:10,baseline:[],earned:['one','two']}],duels:[]};
 a.render();assert.equal(a.state.totalXp,1000);
 const m=a.newManhwa('Third');m.id='three';m.status='done';a.state.manhwas=[m];a.save();
 assert.equal(a.state.totalXp,1150);assert.equal(J.coinBalance(a.state.totalXp,a.state.shop),1150);
 a.render();a.save();assert.equal(a.state.totalXp,1150);
 await a.flush();
 const b=harness(h.saved).api;b.state.totalXp=1150;
 b.state.unlockedAchievements=JSON.parse(h.saved.get(a.keys.achievements));
 await b.loadProfile();b.render();assert.equal(b.state.totalXp,1150);
 b.state.profile.journey.goals=[];b.save();
 b.state.profile.journey.goals=[{id:'finish3',started:20,baseline:[],earned:['x','y','z']}];b.render();
 assert.equal(b.state.totalXp,1150);
 const legacy=harness().api;
 legacy.ACHIEVEMENTS.filter(x=>!x.id.startsWith('goal_reward_')).forEach(x=>legacy.state.unlockedAchievements[x.id]=1);
 legacy.state.profile.journey={goals:[{id:'notes10',started:10,baseline:[],earned:Array.from({length:10},(_,i)=>'n'+i)}],duels:[]};
 legacy.render();assert.equal(legacy.state.totalXp,200);
 legacy.render();assert.equal(legacy.state.totalXp,200);
});
test('goal reward merge deduplicates same goals and preserves different offline rewards',async()=>{
 const cloud=syncHarness(),a=harness().api,b=harness().api;
 a.state.totalXp=1150;a.state.unlockedAchievements={goal_reward_finish3:10};
 b.state.totalXp=1200;b.state.unlockedAchievements={goal_reward_notes10:11};
 const ea=cloud.engine(a),eb=cloud.engine(b);
 await ea.sync();await eb.sync();await ea.sync();
 assert.equal(a.state.totalXp,1350);assert.equal(b.state.totalXp,1350);
 await eb.sync();await ea.sync();assert.equal(a.state.totalXp,1350);
 const same=harness().api;same.state.totalXp=1150;same.state.unlockedAchievements={goal_reward_finish3:12};
 await cloud.engine(same).sync();assert.equal(same.state.totalXp,1350);
});
test('chapter ratings accept rating-only records and preserve legacy notes',()=>{
 const old={id:'old',text:'Note',chapter:1,ts:100,spoiler:true};
 assert.deepEqual(J.journal([old]),[old]);
 const records=J.journal([{id:'score',chapter:2,ts:200,rating:9},{id:'bad',chapter:3,ts:300,rating:11},{id:'tooLow',chapter:4,ts:400,rating:0.4},{id:'tenth',chapter:5,ts:500,rating:2.5}]);
 assert.equal(records.length,2);assert.deepEqual(records.map(r=>r.rating),[9,2.5]);assert.equal(records[0].text,'');
 const {api}=harness();const m=api.newManhwa('Chapter test');m.journal=records;
 assert.equal(api.sanitizeImportedManhwa(m,{}).journal[0].rating,9);
});
test('chapter ratings survive cloud roundtrip without changing title scores',async()=>{
 const cloud=syncHarness(),a=harness().api,m=addRated(a);
 const score=a.ratedScore(m);m.journal=[{id:'chapter',chapter:74.5,ts:100,text:'',rating:8,spoiler:false}];
 await cloud.engine(a).sync();const b=harness().api;await cloud.engine(b).sync();
 assert.equal(b.state.manhwas[0].journal[0].rating,8);
 assert.equal(b.ratedScore(b.state.manhwas[0]),score);
 b.state.manhwas[0].journal[0].rating=10;
 const eb=cloud.engine(b);await eb.sync();
 const c=harness().api;await cloud.engine(c).sync();assert.equal(c.state.manhwas[0].journal[0].rating,10);
});

test('collections, showcase, trash and rereading survive cloud and backup roundtrips',async()=>{
 const cloud=syncHarness(),a=harness().api,m=addRated(a);
 m.collectionIds=['shelf'];m.readingRun=2;m.readingRuns=[{run:1,ended:200,chapter:40,score:80}];
 m.reading={chapter:4,url:'https://senkuro.com/manga/test',updatedAt:300};
 m.journal=[{id:'first',chapter:1,ts:100,text:'first',rating:8},{id:'second',run:2,chapter:1,ts:300,text:'second',rating:10}];
 const deleted=a.newManhwa('In trash');deleted.collectionIds=['shelf'];
 a.state.profile.library={collections:[{id:'shelf',name:'Перечитать'}],trash:[{ts:400,title:deleted}],showcase:{titles:[m.id],achievement:'first_add',item:'frame-white'}};
 await cloud.engine(a).sync();const b=harness().api;await cloud.engine(b).sync();
 assert.equal(b.state.profile.library.collections[0].name,'Перечитать');
 assert.equal(b.state.profile.library.trash[0].title.title,'In trash');
 assert.equal(b.state.profile.library.showcase.titles[0],m.id);
 assert.equal(b.state.manhwas[0].readingRun,2);
 assert.equal(b.state.manhwas[0].journal[0].run,undefined);
 assert.equal(b.state.manhwas[0].journal[1].run,2);
 assert.equal(b.state.manhwas[0].readingRuns[0].score,80);
 assert.equal(b.sanitizeImportedManhwa(JSON.parse(JSON.stringify(m)),{}).collectionIds[0],'shelf');
 const profile=b.bridge.sanitizeProfile(JSON.parse(JSON.stringify(b.state.profile)));
 assert.equal(profile.library.trash[0].title.id,deleted.id);
});
test('invalid library metadata is bounded and legacy chapter entries keep pass one implicit',()=>{
 const a=harness().api;
 const profile=a.bridge.sanitizeProfile({library:{collections:[{id:'a',name:'First'},{id:'a',name:'Duplicate'},{id:'b',name:''}],trash:[{ts:1,title:null}],showcase:{titles:['x','x','y','z','w']}}});
 assert.equal(profile.library.collections.length,1);
 assert.equal(profile.library.trash.length,0);
 assert.equal(profile.library.showcase.titles.length,3);
 const journal=J.journal([{id:'a',chapter:1,ts:1,rating:8,run:-3},{id:'b',chapter:1,ts:2,rating:9,run:2}]);
 assert.equal(journal[0].run,undefined);assert.equal(journal[1].run,2);
 const m=a.newManhwa('Legacy');delete m.readingRun;
 assert.equal(a.sanitizeImportedManhwa(m,{}).readingRun,1);
});

test('profile save waits for durable storage and preserves showcase slots across reload', async () => {
  const {api, elements, saved}=harness();
  api.state.tab='profile';api.state.profileEdit=true;
  api.state.profileDraft={n:'Reader',b:'',a:null,library:{showcase:{titles:['','','favorite'],achievement:'',item:''}}};
  api.render();
  let release;
  api.setWriter((key,value)=>new Promise(resolve=>{release=()=>{saved.set(key,JSON.stringify(value));resolve();};}));
  const pending=elements.get('prof-save').handlers.click();
  assert.equal(api.state.profileEdit,true);
  await Promise.resolve();await Promise.resolve();
  release();await pending;
  assert.equal(api.state.profileEdit,false);
  const fresh=harness(saved).api;await fresh.loadProfile();
  assert.equal(JSON.stringify(fresh.state.profile.library.showcase.titles),'["","","favorite"]');
});
test('failed profile save keeps the editor and selection available for retry', async () => {
  const {api,elements,fail}=harness();
  api.state.tab='profile';api.state.profileEdit=true;
  api.state.profileDraft={n:'Reader',b:'',a:null,library:{showcase:{titles:['favorite']}}};
  api.render();fail.add(api.keys.profile);
  await elements.get('prof-save').handlers.click();
  assert.equal(api.state.profileEdit,true);
  assert.equal(api.state.profileDraft.library.showcase.titles[0],'favorite');
  assert.match(elements.get('prof-msg').textContent,/Не удалось сохранить/);
});

test('list import helpers: MAL xml, statuses and duplicates', () => {
  const f = require('../features.js');
  const xml = '<myanimelist><manga><manga_mangadb_id>1</manga_mangadb_id><manga_title><![CDATA[Solo &amp; Leveling]]></manga_title><my_read_chapters>12</my_read_chapters><my_score>9</my_score><my_status>On-Hold</my_status></manga><manga><manga_title>Berserk</manga_title><my_status>Completed</my_status></manga><manga><manga_title></manga_title></manga></myanimelist>';
  const parsed = f.parseMalXml(xml);
  assert.equal(parsed.error, '');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].title, 'Solo & Leveling');
  assert.equal(parsed.entries[0].status, 'reading');
  assert.equal(parsed.entries[0].progress, 12);
  assert.equal(parsed.entries[1].status, 'done');
  assert.equal(f.parseMalXml('<html></html>').error, 'format');
  assert.equal(f.parseMalXml('<myanimelist></myanimelist>').error, 'empty');
  assert.deepEqual(['CURRENT', 'PLANNING', 'DROPPED', 'PAUSED', 'unknown'].map(f.listStatusToApp), ['reading', 'plan', 'dropped', 'reading', 'plan']);
  const split = f.splitKnownEntries(
    [{ title: 'Berserk!' }, { title: 'New', anilistId: 7 }, { title: 'new again', anilistId: 7 }, { title: 'Other', altTitles: ['SOLO leveling'] }],
    [{ title: 'berserk', altTitles: {} }, { title: 'Solo Leveling', altTitles: { en: '' } }]
  );
  assert.deepEqual(split.fresh.map(e => e.title), ['New']);
  assert.equal(split.known.length, 3);
  assert.equal(f.importNote('AniList', { progress: 5, score: 8 }), 'Перенесено из AniList · прочитано глав: 5 · там оценка: 8/10');
});

test('goal catalog: many unique goals, three at a time, finished ones are not offered again', () => {
  const f = require('../features.js');
  const ids = f.goalOptions.map(o => o.id);
  assert.ok(ids.length >= 40);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(f.GOAL_LIMIT, 3);
  ['finish3', 'finish12', 'notes10', 'reviews5', 'genres3'].forEach(id => assert.ok(ids.includes(id), 'historic goal id kept: ' + id));
  f.goalOptions.forEach(o => {
    assert.ok(f.goalGroups.some(g => g.id === o.group), 'group for ' + o.id);
    assert.ok(o.target >= 1 && o.reward > 0 && o.name && o.text);
    assert.ok(Array.isArray(f.goalKeys([], o.metric, () => 0)), 'metric supported: ' + o.metric);
  });
  const day = 86400000, now = 1760000000000;
  const list = [
    { id: 'a', rated: true, status: 'done', type: 'manga', genres: ['x'], tags: ['t'], emotionRating: 4, notes: 'n', journal: [{ id: '1', chapter: 1, ts: now, rating: 8, text: 'hi' }, { id: '2', chapter: 2, ts: now - day, rating: 0, text: 'two' }] },
    { id: 'b', rated: true, status: 'plan', type: 'manhwa', genres: [], tags: [], notes: '', journal: [] },
  ];
  const keys = m => f.goalKeys(list, m, t => (t.id === 'a' ? 95 : 70));
  assert.deepEqual(keys('rated'), ['a', 'b']);
  assert.deepEqual(keys('added'), ['a', 'b']);
  assert.deepEqual(keys('plan'), ['b']);
  assert.deepEqual(keys('types').sort(), ['manga', 'manhwa']);
  assert.deepEqual(keys('high'), ['a']);
  assert.deepEqual(keys('chapterrated'), ['a:1']);
  assert.equal(keys('chapternotes').length, 2);
  assert.equal(keys('days').length, 2);
  assert.deepEqual(keys('emotion'), ['a']);
  assert.deepEqual(keys('tagged'), ['a']);
  const opt = f.goalOptions.find(o => o.id === 'rate3');
  assert.equal(f.goalDone({ earned: ['a', 'b'] }, opt, {}), false);
  assert.equal(f.goalDone({ earned: ['a', 'b', 'c'] }, opt, {}), true);
  assert.equal(f.goalDone(null, opt, { goal_reward_rate3: 1 }), true);
  const journey = f.cleanJourney({ goals: f.goalOptions.map(o => ({ id: o.id, started: 1, baseline: [], earned: [] })) });
  assert.equal(journey.goals.length, f.goalOptions.length, 'finished goals are kept in the record');
});

test('goals: titles from the list import do not count as new additions', () => {
  const f = require('../features.js');
  const list = [
    { id: 'own', status: 'plan', notes: '' },
    { id: 'imp', status: 'plan', notes: 'Перенесено из AniList · прочитано глав: 3' },
  ];
  assert.deepEqual(f.goalKeys(list, 'added'), ['own']);
  assert.deepEqual(f.goalKeys(list, 'plan'), ['own']);
  assert.ok(f.goalOptions.filter(o => o.metric === 'days').every(o => /в течение \d+ разных дней$/.test(o.text)));
});

test('chapter ratings accept whole points and tenths only', () => {
  const f = require('../features.js');
  assert.equal(f.chapterRating(8), 8);
  assert.equal(f.chapterRating(8.7), 8.7);
  assert.equal(f.chapterRating(9.95), 10);
  assert.equal(f.chapterRating(8.75), 8.8);
  for (const bad of [0, 0.9, 10.1, -3, NaN, Infinity, '9', null, undefined]) assert.equal(f.chapterRating(bad), null, String(bad));
  assert.equal(f.formatChapterRating(9), '9');
  assert.equal(f.formatChapterRating(8.7), '8.7');
  assert.equal(f.formatChapterRating(0), '');
  const kept = f.journal([
    { id: 'a', ts: 1, chapter: 1, text: '', rating: 9.9 },
    { id: 'b', ts: 2, chapter: 2, text: '', rating: 8 },
    { id: 'c', ts: 3, chapter: 3, text: 'note', rating: 10.5 },
    { id: 'd', ts: 4, chapter: 4, text: '', rating: 0.5 },
  ]);
  assert.deepEqual(kept.map(e => [e.chapter, e.rating]), [[1, 9.9], [2, 8], [3, undefined]]);
});

test('advent reward reveal shows the exact reward contents and missed-day freeze details', () => {
  const {api:a} = harness();
  a.state.winter.history = [{
    id: 'advent:24', ts: 1, type: 'reward', title: 'Подарок адвента · день 24',
    flakes: 5, earned: 8, spent: 5, xp: 30, coins: 100,
    item: 'Значок «Подарок»'
  }];
  const html = a.renderWinterRewardReveal(24);
  assert.match(html, /Подарок открыт/);
  assert.match(html, /24 декабря/);
  assert.match(html, /\+30 XP/);
  assert.match(html, /\+100 монет/);
  assert.match(html, /\+8 снежинок/);
  assert.match(html, /Значок «Подарок»/);
  assert.match(html, /Использована заморозка/);
  assert.match(html, /data-winter-reward-close/);
  assert.equal(a.renderWinterRewardReveal(25), '');
});

test('cover loader refuses unsafe addresses and has no failure text by default', async () => {
  const f = require('../features.js');
  for (const bad of ['', null, undefined, 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<b>x</b>', 'ftp://example.com/a.png']) {
    assert.equal(await f.coverImage(bad), null, String(bad));
    assert.equal(f.coverFailureText(), '');
  }
});


test('monthly award confirmation buttons stay horizontal and side-by-side on mobile', () => {
  const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'design.css'), 'utf8');
  assert.match(css, /@media\(max-width:600px\)[\s\S]*?\.mt-award-confirm-panel\s*\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\);\}/);
  assert.match(css, /\.mt-award-confirm-panel \.mt-primary-btn,\s*\.mt-award-confirm-panel \.mt-ghost-btn\s*\{[^}]*grid-row:auto;grid-column:auto;[^}]*writing-mode:horizontal-tb;/);
});


test('Advent calendar uses uniform cells and labels its visual states', () => {
  const a = harness().api;
  const html = a.renderWinterCalendar(12, [1], true);
  assert.equal((html.match(/data-advent-day=/g) || []).length, 31);
  assert.doesNotMatch(html, /size-feature|size-wide|size-tall/);
  assert.match(html, /Пропущен/);
  assert.match(html, /Бонусный день/);
  assert.match(html, /aria-current="date"/);
});


test('Halloween event ornaments and owner badge use detailed profile artwork', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const f = require('../features.js');
  const css = fs.readFileSync(path.join(__dirname, '..', 'design.css'), 'utf8');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'service-worker.js'), 'utf8');
  const ids = [
    'badge-h26-pumpkin', 'badge-h26-bat', 'badge-h26-keeper',
    'frame-h26-thorns', 'frame-h26-spectral',
    'theme-h26-harvest', 'theme-h26-manor', 'badge-owner'
  ];
  const items = ids.map(id => f.shopItem(id));
  assert.equal(items.length, 8);
  for (const item of items) {
    assert.ok(item && item.image, 'Missing artwork mapping: ' + item?.id);
    assert.ok(fs.existsSync(path.join(__dirname, '..', item.image)), 'Missing artwork file: ' + item.image);
  }
  assert.match(css, /halloween-profile\/frame-h26-thorns\.svg/);
  assert.match(css, /halloween-profile\/frame-h26-spectral\.svg/);
  assert.match(css, /halloween-profile\/theme-h26-harvest\.svg/);
  assert.match(css, /halloween-profile\/theme-h26-manor\.svg/);
  for (const item of items) assert.ok(sw.includes('./' + item.image), 'Missing offline cache entry: ' + item.image);
});


test('profile ornament redesigns preserve shop mappings and offline artwork', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const f = require('../features.js');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'design.css'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8');
  const ids = [
    'theme-slate','theme-aurora','theme-gold','theme-lavender',
    'frame-silver','frame-lilac','frame-h26-spectral','frame-eclipse',
    'badge-compass','badge-dragon','badge-moon'
  ];
  for (const id of ids) {
    const item = f.shopItem(id);
    assert.ok(item, 'Missing shop item: ' + id);
    assert.ok(item.image, 'Missing image mapping: ' + id);
    assert.ok(fs.existsSync(path.join(root, item.image)), 'Missing image file: ' + item.image);
    assert.ok(sw.includes('./' + item.image), 'Missing offline cache: ' + item.image);
  }
  assert.equal(f.shopItem('badge-dragon').image, 'assets/shop/badge-dragon.webp');
  assert.ok(fs.existsSync(path.join(root, 'assets/shop/profile/badge-dragon-mark.svg')));
  assert.match(app, /badge-dragon-mark\.svg/);
  assert.match(css, /theme-slate\.svg/);
  assert.match(css, /frame-h26-spectral\.svg/);
  assert.match(css, /badge-dragon \.mt-shop-badge>img/);
  assert.ok(Number(sw.match(/CACHE_PREFIX \+ "(\d+)"/)?.[1]) >= 233);
  for (const id of ids) {
    const item = f.shopItem(id);
    if (!item.image.endsWith('.svg')) continue;
    const svg = fs.readFileSync(path.join(root, item.image), 'utf8');
    assert.ok(svg.includes('<title') && svg.includes('</title>'), 'SVG title missing: ' + id);
    assert.ok(svg.includes('viewBox='), 'SVG viewBox missing: ' + id);
  }
});


test('seven achievement profile rewards are mapped, earned by their original achievements and cached offline', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const features = require('../features.js');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8');
  const rewards = [
    ['badge-editorial-column','journey_review_50','badge','Авторская колонка'],
    ['frame-two-views','journey_rerated_30','frame','Два взгляда'],
    ['theme-last-station','completed_150','theme','Последняя станция'],
    ['frame-everlight','streak_100','frame','Непогасший свет'],
    ['theme-ceremony-hall','journey_ceremonies_12','theme','Зал церемоний'],
    ['badge-master-index','rated_250','badge','Главный указатель'],
    ['theme-endless-archive','collect_1000','theme','Архив без конца']
  ];
  for (const [id,achievementId,kind,name] of rewards) {
    const item = features.shopItem(id);
    assert.ok(item, 'Missing achievement reward: '+id);
    assert.equal(item.kind,kind);
    assert.equal(item.name,name);
    assert.equal(item.eventOnly,achievementId);
    assert.ok(item.image && fs.existsSync(path.join(root,item.image)), 'Missing artwork: '+id);
    assert.ok(sw.includes('./'+item.image), 'Missing offline cache: '+id);
    assert.ok(app.includes(achievementId+':\''+id+'\''), 'Achievement reward mapping missing: '+achievementId);
  }
  assert.ok(Number(sw.match(/CACHE_PREFIX \+ "(\d+)"/)?.[1]) >= 233);
  assert.match(app,/mt-achievement-style-reward/);
  assert.match(app,/Features\.shopItem\(a\.reward\)/);
  assert.match(app,/if\(item\.eventOnly\)return !!state\.unlockedAchievements\[item\.eventOnly\]/);
});


test('winter library widget keeps its fixed slot and presents a richer seasonal dashboard', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'winter.css'), 'utf8');
  assert.match(app,/function renderWinterLibraryEvent\(\)/);
  assert.match(app,/data-winter-go aria-label=/);
  assert.match(app,/Подарок дня ждёт/);
  assert.match(app,/Подарок дня забран/);
  assert.match(app,/Адвент · день/);
  assert.match(app,/Серия активности:/);
  assert.match(app,/flakes\.toLocaleString\('ru-RU'\)/);
  assert.match(app,/Серия \'\+winterDays\(streak\)/);
  assert.match(app,/mt-library-widget-stats/);
  assert.match(app,/mt-winter-snowglobe/);
  assert.match(css,/grid-row:span 2/);
  assert.match(css,/min-height:51px;width:100%;padding:7px 10px/);
  assert.match(css,/information hierarchy and rebalanced composition/);
  assert.match(css,/mt-library-widget-status/);
  assert.match(app,/assets\/winter-globe\.svg/);
  assert.match(css,/mt-library-widget-stats/);
  assert.match(css,/@media\(max-width:370px\)/);
});
test('test profile password authentication is isolated and requires an authorized verified account',async()=>{
  const auth={currentUser:null,authStateReady:async()=>{}};
  const calls=[];
  const accounts={
    'reader@example.invalid':{emailVerified:true,claims:{}},
    'tester@example.invalid':{emailVerified:true,claims:{amTrackerTester:true}},
    'unverified@example.invalid':{emailVerified:false,claims:{amTrackerTester:true}},
    'dedicated@example.invalid':{uid:'dedicated-fixture-uid',emailVerified:false,claims:{}}
  };
  const module={
    browserSessionPersistence:{name:'tab'},inMemoryPersistence:{name:'memory'},
    initializeAuth(app,options){calls.push([app.name,...options.persistence.map(p=>p.name)]);return auth;},
    async signInWithEmailAndPassword(instance,email,password){
      assert.equal(instance,auth);
      if(password!=='fixture password')throw Object.assign(new Error('Invalid credentials'),{code:'auth/invalid-credential'});
      const account=accounts[email];
      if(!account)throw Error('Missing fixture');
      auth.currentUser={...account,email,providerData:[{providerId:'password'}]};
      return {user:auth.currentUser};
    },
    signOut:async()=>{auth.currentUser=null;},
    reload:async()=>{},
    getIdTokenResult:async user=>({claims:user.claims})
  };
  const ctx=vm.createContext({
    window:{AMTestProfile:{},AM_FIREBASE_CONFIG:{apiKey:'mock',projectId:'mock',testProfileAccount:{uid:'dedicated-fixture-uid',email:'dedicated@example.invalid'}}},console,TextEncoder,
    crypto:{subtle:{digest:async()=>new Uint8Array(32).buffer}},
    mockImport:async path=>path.endsWith('firebase-app.js')?{initializeApp:(config,name)=>({name})}:module
  });
  const source=fs.readFileSync('sync.js','utf8').replaceAll('import(CDN_BASE','mockImport(CDN_BASE');
  vm.runInContext(source,ctx);
  const gate=ctx.window.AMTestProfileAuth;
  assert.equal(ctx.window.AMSync,undefined);
  assert.equal(await gate.restore(),false);
  await assert.rejects(gate.signIn('tester@example.invalid','wrong'));
  assert.equal(await gate.signIn('reader@example.invalid','fixture password'),false);
  assert.equal(await gate.signIn('unverified@example.invalid','fixture password'),false);
  assert.equal(auth.currentUser,null);
  assert.equal(await gate.signIn('tester@example.invalid','fixture password'),true);
  assert.equal(await gate.restore(),true);
  assert.deepEqual(calls,[['am-tracker-test-profile','tab','memory']]);
  auth.currentUser.claims={};
  assert.equal(await gate.restore(),false);
  assert.equal(auth.currentUser,null);
  assert.equal(await gate.signIn('dedicated@example.invalid','fixture password'),true);
  assert.equal(await gate.restore(),true);
  await gate.signOut();
  accounts['dedicated@example.invalid'].uid='different-uid';
  assert.equal(await gate.signIn('dedicated@example.invalid','fixture password'),false);
  delete ctx.window.AMTestProfile;
  vm.runInContext(source,ctx);
  await assert.rejects(ctx.window.AMSync.signIn('Dedicated@example.invalid','fixture password'),/Настройки/);
});
