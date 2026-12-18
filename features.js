/* Pure helpers and the standalone PNG renderer used by AM Tracker. */
(function (root, Date) {
  "use strict";
  if (root.AMTestProfile) Date = root.AMTestProfile.Date;
  function copy(value) { return JSON.parse(JSON.stringify(value)); }
  // AniList treats explicit null filters differently from omitted variables.
  function aniListVariables(raw){var out={};Object.keys(raw).forEach(function(k){if(raw[k]!==null&&raw[k]!==undefined&&raw[k]!=='')out[k]=raw[k];});return out;}
  function title(m) { return (m.altTitles && m.altTitles.ru && m.altTitles.ru.trim()) || m.title; }
  function month(ts) {
    var d = new Date(ts);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
  }
  function ratings(m, score) {
    return (m.ratingHistory || []).map(function (h) { return copy(h); }).concat([{
      ts: m.lastRatedAt || m.createdAt, avg: score(m.criteria), criteria: copy(m.criteria),
      notes: m.notes || "", reason: m.ratingReason || ""
    }]);
  }
  function ratingInMonth(m, key, score) {
    if (!m.rated) return null;
    // Keep the first rating on equal timestamps, as in the stable sorted history.
    // Only the chosen criteria need a detached copy for the monthly snapshot.
    var found = null;
    function consider(r) {
      if (Number.isFinite(r.ts) && (!found || r.ts > found.ts) && month(r.ts) === key) found = r;
    }
    (m.ratingHistory || []).forEach(consider);
    consider({ts:m.lastRatedAt || m.createdAt, criteria:m.criteria, notes:m.notes, reason:m.ratingReason});
    return found ? Object.assign({}, m, { criteria: copy(found.criteria), lastRatedAt: found.ts,
      notes: found.notes || "", ratingReason: found.reason || "" }) : null;
  }
  function comparison(before, after) {
    var names = [];
    before.criteria.concat(after.criteria).forEach(function (c) { if (names.indexOf(c.name) < 0) names.push(c.name); });
    return { delta: Math.round(after.avg) - Math.round(before.avg), rows: names.map(function (name) {
      var a = before.criteria.find(function (c) { return c.name === name; });
      var b = after.criteria.find(function (c) { return c.name === name; });
      return { name: name, before: a ? a.score : null, after: b ? b.score : null,
        delta: a && b ? Math.round((b.score - a.score) * 10) / 10 : null };
    }) };
  }
  function continueReading(titles, opened) {
    function time(m){return Math.max(opened[m.id]||0,readingProgress(m).updatedAt||0,m.createdAt||0);}
    return titles.filter(function (m) { return m.status === "reading"; })
      .sort(function (a, b) { return time(b)-time(a); }).slice(0, 8);
  }
  function readingProgress(m){
    var r=m&&m.reading||{},chapters=journal(m&&m.journal).map(function(e){return e.chapter;});
    return {chapter:Number.isFinite(r.chapter)&&r.chapter>=0&&r.chapter<=1000000?r.chapter:(chapters.length?Math.max.apply(null,chapters):0),url:readingUrl(r.url),updatedAt:Number.isFinite(r.updatedAt)?r.updatedAt:0};
  }
  function readingUrl(raw){
    if(typeof raw!=='string'||raw.length>2000)return '';
    try{var u=new URL(raw.trim());return /^https?:$/.test(u.protocol)&&!u.username&&!u.password?u.href:'';}catch(e){return '';}
  }
  function chapterScores(raw){
    var seen=new Set();return journal(raw).filter(function(e){return e.rating;}).sort(function(a,b){return a.ts-b.ts||a.id.localeCompare(b.id);}).filter(function(e){if(seen.has(e.chapter))return false;seen.add(e.chapter);return true;}).sort(function(a,b){return a.chapter-b.chapter;});
  }
  function hasChapterRating(raw,chapter){return journal(raw).some(function(e){return e.chapter===chapter&&!!e.rating;});}
  function cleanFeedback(raw){
    var byId=new Map();(Array.isArray(raw)?raw:[]).forEach(function(f){if(!f||!Number.isInteger(f.id)||f.id<=0||!['hide','read','like'].includes(f.action)||!Number.isFinite(f.ts))return;var old=byId.get(f.id);if(!old||old.ts<=f.ts)byId.set(f.id,{id:f.id,action:f.action,ts:f.ts,genres:Array.isArray(f.genres)?f.genres.filter(function(g){return typeof g==='string'&&g.length<80;}).slice(0,20):[]});});return Array.from(byId.values()).sort(function(a,b){return a.ts-b.ts;}).slice(-500);
  }
  function awardSnapshot(m, key, category, score, legacy) {
    return { awardSnapshot: 1, id: String(m.id), title: title(m), altTitles: {}, type: m.type || "manhwa",
      coverUrl: m.coverUrl || "", criteria: copy(m.criteria || []), avg: score(m.criteria || []),
      notes: m.notes || "", lastRatedAt: m.lastRatedAt || m.createdAt || null,
      month: key, category: category, legacy: !!legacy, awardedAt: legacy ? null : Date.now() };
  }
  // Why the last cover could not be drawn: '', 'offline', 'timeout' or 'blocked'
  // (the image host did not allow its use in a picture).
  var coverFailure = '';
  function coverFailureText() {
    return ({
      offline: 'Нет интернета: картинка сохранена без обложки.',
      timeout: 'Обложка не успела загрузиться, поэтому картинка сохранена без неё. Попробуй ещё раз при более быстром соединении.',
      blocked: 'Сервер обложки не разрешил использовать её в картинке, поэтому она сохранена без обложки.'
    })[coverFailure] || '';
  }
  function blobToImage(blob) {
    return new Promise(function (resolve, reject) {
      if (!blob || !/^image\//i.test(blob.type || '')) { reject(new Error('not an image')); return; }
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('read')); };
      reader.onload = function () {
        var img = new Image();
        img.onload = function () { resolve(img); };
        img.onerror = function () { reject(new Error('decode')); };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(blob);
    });
  }
  // The old way: a plain <img crossorigin>. Only used when fetch() is missing.
  function coverImageByTag(url, limit) {
    return new Promise(function (resolve) {
      var img = new Image(), finished = false;
      var timer = setTimeout(function () { done(null, 'timeout'); }, limit);
      function done(result, why) { if (finished) return; finished = true; clearTimeout(timer); if (!result) coverFailure = why || 'blocked'; resolve(result); }
      img.crossOrigin = "anonymous";
      img.onload = function () { done(img); };
      img.onerror = function () { done(null, typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'blocked'); };
      img.src = url;
    });
  }
  // Loads a cover so it can be drawn on a canvas without tainting it.
  // fetch() in CORS mode with cache "reload" asks the image host again, so a copy
  // that the browser cached earlier for a plain <img> (without CORS headers)
  // cannot break the request; the slow mobile network gets 10 s instead of 2.5.
  function coverImage(url, timeoutMs) {
    coverFailure = '';
    if (!url || !/^(https?:|data:image\/(png|jpeg|webp);)/i.test(url)) return Promise.resolve(null);
    var limit = timeoutMs || 10000;
    if (typeof fetch !== 'function') return coverImageByTag(url, limit);
    return new Promise(function (resolve) {
      var finished = false, controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = setTimeout(function () { if (controller) controller.abort(); done(null, 'timeout'); }, limit);
      function done(result, why) { if (finished) return; finished = true; clearTimeout(timer); if (!result) coverFailure = why || 'blocked'; resolve(result); }
      fetch(url, { mode: 'cors', credentials: 'omit', cache: 'reload', signal: controller ? controller.signal : undefined })
        .then(function (response) { if (!response.ok) throw new Error('status ' + response.status); return response.blob(); })
        .then(blobToImage)
        .then(function (img) { done(img); })
        .catch(function () { done(null, typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'blocked'); });
    });
  }
  // Wrap by characters too: long unbroken titles must not escape the card.
  function textLines(g, text, width, maxLines) {
    var lines = [], remaining = String(text || "").replace(/\s+/g, " ").trim();
    while (remaining && lines.length < maxLines) {
      var chars = Array.from(remaining), count = 0;
      while (count < chars.length && g.measureText(chars.slice(0, count + 1).join("")).width <= width) count++;
      if (count === chars.length) { lines.push(remaining); break; }
      count = Math.max(1, count);
      var line = chars.slice(0, count).join("");
      if (lines.length === maxLines - 1) {
        while (line && g.measureText(line + "…").width > width) line = Array.from(line).slice(0, -1).join("");
        lines.push(line.trimEnd() + "…"); break;
      }
      var space = line.lastIndexOf(" ");
      if (space > 0 && chars[count] !== " ") count = Array.from(line.slice(0, space)).length;
      lines.push(chars.slice(0, count).join("").trim());
      remaining = chars.slice(count).join("").trimStart();
    }
    return lines;
  }
  function drawText(g, text, x, y, width, lineHeight, maxLines) {
    textLines(g, text, width, maxLines).forEach(function (s, i) { g.fillText(s, x, y + i * lineHeight); });
  }
  function drawCard(data, cover) {
    var canvas = document.createElement("canvas"); canvas.width = 1080; canvas.height = 1350;
    var g = canvas.getContext("2d");
    if (!g) throw new Error("Не удалось создать изображение в этом браузере.");
    var bg = g.createLinearGradient(0, 0, 1080, 1350);
    bg.addColorStop(0, "#272730"); bg.addColorStop(1, "#0e0e10");
    g.fillStyle = bg; g.fillRect(0, 0, 1080, 1350);
    g.fillStyle = "#c9bfa8"; g.font = "700 27px sans-serif"; g.fillText("AM • TRACKER", 64, 76);
    g.fillStyle = "#f2f0ed"; g.font = "700 48px sans-serif";
    drawText(g, data.title, 64, 160, 952, 59, 2);
    g.fillStyle = "#acabb2"; g.font = "23px sans-serif";
    g.fillText(new Date(data.ts || Date.now()).toLocaleDateString("ru-RU"), 64, 265);
    g.fillStyle = "#34333b"; g.fillRect(64, 310, 334, 470);
    if (cover) {
      var ratio = Math.min(334 / cover.width, 470 / cover.height);
      var w = cover.width * ratio, h = cover.height * ratio;
      g.drawImage(cover, 64 + (334 - w) / 2, 310 + (470 - h) / 2, w, h);
    } else {
      g.fillStyle = "#c9bfa8"; g.font = "700 80px sans-serif";
      g.fillText("AM", 108, 550);
    }
    g.fillStyle = "#c9bfa8"; g.font = "700 110px sans-serif"; g.fillText(String(Math.round(data.avg)), 472, 415);
    g.fillStyle = "#acabb2"; g.font = "26px sans-serif"; g.fillText("/ 100", 665, 410);
    var criteria = data.criteria.slice(0, 8), n = criteria.length, cx = 738, cy = 636, radius = 125;
    if (n >= 3) {
      function polygon(scale, values) {
        g.beginPath();
        criteria.forEach(function (c, i) {
          var a = i * Math.PI * 2 / n - Math.PI / 2, r = radius * (values ? c.score / 10 : scale);
          var x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
          if (i) g.lineTo(x, y); else g.moveTo(x, y);
        }); g.closePath();
      }
      g.strokeStyle = "#55525d"; g.lineWidth = 1;
      [0.25, 0.5, 0.75, 1].forEach(function (s) { polygon(s); g.stroke(); });
      polygon(1, true); g.fillStyle = "rgba(201,191,168,0.25)"; g.fill(); g.strokeStyle = "#c9bfa8"; g.lineWidth = 3; g.stroke();
      g.fillStyle = "#e7e3dc"; g.font = "18px sans-serif"; g.textAlign = "center";
      criteria.forEach(function (c, i) {
        var a = i * Math.PI * 2 / n - Math.PI / 2;
        drawText(g, c.name + " " + c.score, cx + Math.cos(a) * 165, cy + Math.sin(a) * 165, 145, 22, 2);
      }); g.textAlign = "left";
    } else {
      g.fillStyle = "#e7e3dc"; g.font = "26px sans-serif";
      criteria.forEach(function (c, i) { drawText(g, c.name + " — " + c.score, 475, 565 + i * 70, 480, 30, 2); });
    }
    g.fillStyle = "#202025"; g.fillRect(64, 868, 952, 324);
    g.fillStyle = "#c9bfa8"; g.font = "700 21px sans-serif"; g.fillText(data.notes ? "МОЯ РЕЦЕНЗИЯ" : "МОЯ ОЦЕНКА", 94, 915);
    g.fillStyle = "#e7e3dc"; g.font = "27px sans-serif";
    drawText(g, data.notes || "Личные впечатления — в каждой оценке.", 94, 967, 886, 38, 5);
    g.fillStyle = "#acabb2"; g.font = "23px sans-serif";
    drawText(g, data.nick || "Моя библиотека", 64, 1260, 530, 28, 1);
    g.textAlign = "right"; g.font = "18px sans-serif"; g.fillText("AM TRACKER · ЛИЧНЫЕ ВПЕЧАТЛЕНИЯ", 1016, 1260);
    return canvas;
  }
  function createShareCard(data) {
    return coverImage(data.coverUrl).then(function (cover) {
      var canvas = drawCard(data, cover);
      return new Promise(function (resolve, reject) {
        try {
          canvas.toBlob(function (blob) {
            if (blob) resolve({ blob: blob, missingCover: !!data.coverUrl && !cover });
            else reject(new Error("Не удалось сохранить изображение."));
          }, "image/png");
        } catch (err) { reject(err); }
      });
    });
  }
  // Every positive monthly nomination is one vote. Equal totals share a place.
  function annualAwards(winners, year, now) {
    var current = month(now === undefined ? Date.now() : now), total = {}, categories = {}, months = {}, count = 0;
    function add(map, w, key, category) {
      var id = String(w.id);
      if (!map[id]) map[id] = { winner: copy(w), count: 0, months: [], categories: [] };
      var row = map[id]; row.winner = Object.assign(copy(w), {month:key, category:category}); row.count++;
      if (row.months.indexOf(key) < 0) row.months.push(key);
      if (row.categories.indexOf(category) < 0) row.categories.push(category);
    }
    Object.keys(winners).sort().forEach(function (key) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key) || Number(key.slice(0,4)) !== year || key >= current) return;
      Object.keys(winners[key]).forEach(function (category) {
        var w = winners[key][category];
        if (category === 'worst' || !w || typeof w !== 'object' || !w.id) return;
        add(total,w,key,category);
        if (!categories[category]) categories[category] = {};
        add(categories[category],w,key,category);
        if (!months[key]) months[key] = {count:0, overall:null};
        months[key].count++; count++;
        if (category === 'overall') months[key].overall = Object.assign(copy(w),{month:key,category:category});
      });
    });
    function rank(map) {
      var rows = Object.keys(map).map(function (id) { return map[id]; }).sort(function (a,b) {
        return b.count-a.count || title(a.winner).localeCompare(title(b.winner),'ru') || String(a.winner.id).localeCompare(String(b.winner.id));
      });
      rows.forEach(function (r,i) { r.place = i && rows[i-1].count === r.count ? rows[i-1].place : i+1; });
      return rows;
    }
    var leaders = rank(total), categoryLeaders = {};
    Object.keys(categories).forEach(function (c) { var rows = rank(categories[c]); categoryLeaders[c] = rows.filter(function (r) { return r.place === 1; }); });
    return {ranking:leaders, leaders:leaders.filter(function (r) { return r.place === 1; }), categories:categoryLeaders, months:months, awardCount:count};
  }
  // Goals are grouped for the picker. Ids of the first five are historic and
  // must never change: saved profiles and reward achievements refer to them.
  var GOAL_LIMIT = 3;
  var goalGroups = [{id:'read',name:'Чтение'},{id:'rate',name:'Оценки'},{id:'diary',name:'Дневник'},{id:'library',name:'Библиотека'},{id:'taste',name:'Вкус'}];
  var goalOptions = [
    {id:'finish1',group:'read',reward:60,name:'Первый финал',text:'Заверши 1 тайтл',metric:'done',target:1},
    {id:'finish3',group:'read',reward:150,name:'Три истории до финала',text:'Заверши 3 тайтла',metric:'done',target:3},
    {id:'finish5',group:'read',reward:250,name:'Пятёрка финалов',text:'Заверши 5 тайтлов',metric:'done',target:5},
    {id:'finish12',group:'read',reward:600,name:'Большое путешествие',text:'Заверши 12 тайтлов',metric:'done',target:12},
    {id:'finish20',group:'read',reward:1000,name:'Марафонец',text:'Заверши 20 тайтлов',metric:'done',target:20},
    {id:'finish30',group:'read',reward:1500,name:'Легенда финалов',text:'Заверши 30 тайтлов',metric:'done',target:30},
    {id:'days3',group:'read',reward:100,name:'Три вечера',text:'Отмечай главы в течение 3 разных дней',metric:'days',target:3},
    {id:'days7',group:'read',reward:250,name:'Неделя историй',text:'Отмечай главы в течение 7 разных дней',metric:'days',target:7},
    {id:'days14',group:'read',reward:550,name:'Две недели с книгой',text:'Отмечай главы в течение 14 разных дней',metric:'days',target:14},
    {id:'days30',group:'read',reward:1200,name:'Месяц в историях',text:'Отмечай главы в течение 30 разных дней',metric:'days',target:30},
    {id:'rate3',group:'rate',reward:120,name:'Первые оценки',text:'Оцени 3 тайтла',metric:'rated',target:3},
    {id:'rate5',group:'rate',reward:200,name:'Пятёрка оценок',text:'Оцени 5 тайтлов',metric:'rated',target:5},
    {id:'rate10',group:'rate',reward:450,name:'Десятка',text:'Оцени 10 тайтлов',metric:'rated',target:10},
    {id:'rate25',group:'rate',reward:1100,name:'Дегустатор',text:'Оцени 25 тайтлов',metric:'rated',target:25},
    {id:'reviews1',group:'rate',reward:60,name:'Первое слово',text:'Напиши рецензию к 1 тайтлу',metric:'reviews',target:1},
    {id:'reviews5',group:'rate',reward:250,name:'Своё мнение',text:'Напиши рецензии к 5 тайтлам',metric:'reviews',target:5},
    {id:'reviews10',group:'rate',reward:500,name:'Критик',text:'Напиши рецензии к 10 тайтлам',metric:'reviews',target:10},
    {id:'high1',group:'rate',reward:100,name:'Шедевр',text:'Поставь тайтлу оценку от 90',metric:'high',target:1},
    {id:'high5',group:'rate',reward:500,name:'Пятёрка шедевров',text:'Поставь 5 тайтлам оценку от 90',metric:'high',target:5},
    {id:'emo5',group:'rate',reward:150,name:'Первые впечатления',text:'Выбери эмоцию-впечатление для 5 тайтлов',metric:'emotion',target:5},
    {id:'emo15',group:'rate',reward:400,name:'Читатель-эмпат',text:'Выбери эмоцию-впечатление для 15 тайтлов',metric:'emotion',target:15},
    {id:'journal5',group:'diary',reward:100,name:'Первые строки',text:'Сделай 5 записей по главам',metric:'journal',target:5},
    {id:'notes10',group:'diary',reward:200,name:'Летописец',text:'Сделай 10 записей по главам',metric:'journal',target:10},
    {id:'journal25',group:'diary',reward:400,name:'Хроникёр',text:'Сделай 25 записей по главам',metric:'journal',target:25},
    {id:'journal50',group:'diary',reward:700,name:'Страж глав',text:'Сделай 50 записей по главам',metric:'journal',target:50},
    {id:'journal100',group:'diary',reward:1200,name:'Архивариус',text:'Сделай 100 записей по главам',metric:'journal',target:100},
    {id:'chrate10',group:'diary',reward:200,name:'Строгий критик',text:'Оцени 10 глав',metric:'chapterrated',target:10},
    {id:'chrate30',group:'diary',reward:500,name:'Оценка каждой главы',text:'Оцени 30 глав',metric:'chapterrated',target:30},
    {id:'chrate75',group:'diary',reward:1000,name:'Глаз-алмаз',text:'Оцени 75 глав',metric:'chapterrated',target:75},
    {id:'chnote5',group:'diary',reward:150,name:'Слово о главе',text:'Напиши текстовые заметки к 5 главам',metric:'chapternotes',target:5},
    {id:'chnote20',group:'diary',reward:450,name:'Автор заметок',text:'Напиши текстовые заметки к 20 главам',metric:'chapternotes',target:20},
    {id:'chnote50',group:'diary',reward:900,name:'Редактор',text:'Напиши текстовые заметки к 50 главам',metric:'chapternotes',target:50},
    {id:'add3',group:'library',reward:100,name:'Новые страницы',text:'Добавь 3 тайтла в библиотеку',metric:'added',target:3},
    {id:'add10',group:'library',reward:350,name:'Растущая полка',text:'Добавь 10 тайтлов в библиотеку',metric:'added',target:10},
    {id:'add25',group:'library',reward:800,name:'Целая библиотека',text:'Добавь 25 тайтлов в библиотеку',metric:'added',target:25},
    {id:'plan5',group:'library',reward:150,name:'Список желаний',text:'Добавь 5 тайтлов в «В планах»',metric:'plan',target:5},
    {id:'plan15',group:'library',reward:400,name:'Читать — не перечитать',text:'Добавь 15 тайтлов в «В планах»',metric:'plan',target:15},
    {id:'tag5',group:'library',reward:150,name:'Метки порядка',text:'Добавь теги к 5 тайтлам',metric:'tagged',target:5},
    {id:'genres3',group:'taste',reward:150,name:'За пределами привычного',text:'Оцени тайтлы 3 новых для тебя жанров',metric:'genres',target:3},
    {id:'genres5',group:'taste',reward:300,name:'Вкусовые горизонты',text:'Оцени тайтлы 5 новых для тебя жанров',metric:'genres',target:5},
    {id:'genres8',group:'taste',reward:500,name:'Без границ',text:'Оцени тайтлы 8 новых для тебя жанров',metric:'genres',target:8},
    {id:'types3',group:'taste',reward:250,name:'Три мира',text:'Оцени тайтлы всех трёх видов: манга, манхва и маньхуа',metric:'types',target:3}
  ];
  function goalRewardXp(achievements){return goalOptions.reduce(function(sum,o){return sum+(achievements&&achievements['goal_reward_'+o.id]?o.reward:0);},0)+halloweenQuests.reduce(function(sum,q){return sum+(achievements&&achievements[q.id]?q.xp:0);},0)+winterQuests.reduce(function(sum,q){return sum+(achievements&&achievements[q.id]?q.xp:0);},0);}
  var winterQuests=[
    {id:'w26_sparkle',name:'Зажги первую искру',text:'Напиши текстовые заметки к 3 разным главам.',metric:'notes',target:3,xp:120,reward:'badge-w26-snowflake',icon:'❄'},
    {id:'w26_frost',name:'Чернила мороза',text:'Оцени 5 разных глав.',metric:'ratings',target:5,xp:160,reward:'frame-w26-frost',icon:'✒'},
    {id:'w26_stories',name:'Две истории у ёлки',text:'Поставь оценку 2 разным тайтлам.',metric:'titles',target:2,xp:200,reward:'theme-w26-winter',icon:'📖'},
    {id:'w26_magic',name:'Загляни в сказку',text:'Оцени тайтл с жанром «Фэнтези», «Сказка», «Приключения» или «Романтика».',metric:'magic',target:1,xp:200,reward:'badge-w26-star',icon:'⭐'},
    {id:'w26_lights',name:'Огоньки не гаснут',text:'Читай и отмечай впечатления в 3 разных дня.',metric:'days',target:3,xp:240,reward:'theme-w26-newyear',icon:'🕯'},
    {id:'w26_final',name:'Последняя страница года',text:'Заверши один тайтл во время события.',metric:'finished',target:1,xp:280,reward:'frame-w26-garland',icon:'🎄'},
    {id:'w26_crown',name:'Хранитель Зимы',text:'Выполни все 6 заданий события.',metric:'complete',target:6,xp:400,reward:'badge-w26-keeper',icon:'♛'}
  ];
  function winterWindow(now){var start=new Date(2026,11,1).getTime(),end=new Date(2027,0,1).getTime();return {start:start,end:end,active:now>=start&&now<end,upcoming:now<start,ended:now>=end};}
  function winterFinalWindow(now){
    const start=new Date(2026,11,29).getTime(),end=new Date(2027,0,4).getTime();
    return {start,end,active:now>=start&&now<end,ended:now>=end};
  }
  function winterProgress(list,log,earned,now){
    var w=winterWindow(now),notes=new Set(),ratingsSet=new Set(),titles=new Set(),magic=new Set(),days=new Set(),finished=new Set();
    function inside(ts){return Number.isFinite(ts)&&ts>=w.start&&ts<w.end&&ts<=now;}
    function day(ts){var d=new Date(ts);days.add(d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate());}
    (list||[]).forEach(function(m){
      journal(m.journal).forEach(function(e){if(!inside(e.ts))return;var key=JSON.stringify([m.id,e.chapter]);if(e.text&&e.text.trim())notes.add(key);if(e.rating)ratingsSet.add(key);day(e.ts);});
      var dates=(m.ratingHistory||[]).map(function(r){return r.ts;}).concat(m.rated?[m.lastRatedAt]:[]).filter(inside);
      if(dates.length){titles.add(m.id);dates.forEach(day);if((m.genres||[]).some(function(g){return ['Фэнтези','Сказка','Приключения','Романтика','Fantasy','Fairy Tale','Adventure','Romance'].includes(g);}))magic.add(m.id);}
      if(inside(m.completedAt)){finished.add(m.id);day(m.completedAt);}
    });
    (log||[]).forEach(function(e){if(e.type==='status'&&e.extra&&e.extra.status==='done'&&e.manhwaId&&inside(e.ts)){finished.add(e.manhwaId);day(e.ts);}});
    return {notes:notes.size,ratings:ratingsSet.size,titles:titles.size,magic:magic.size,days:days.size,finished:finished.size,complete:winterQuests.slice(0,6).filter(function(q){return !!(earned&&earned[q.id]);}).length};
  }
  var adventRewards=[
    {day:1,type:'combo+snowflake',xp:20,coins:200,snowflakes:5},{day:2,type:'xp',xp:30},{day:3,type:'coins',coins:50},
    {day:4,type:'snowflake',snowflakes:3},{day:5,type:'item',xp:20,reward:'badge-w26-advent-snow'},
    {day:6,type:'boost',boost:50,duration:24},{day:7,type:'xp',xp:30},{day:8,type:'coins',coins:60},
    {day:9,type:'surprise'},{day:10,type:'item',xp:20,reward:'frame-w26-advent-frost'},
    {day:11,type:'xp',xp:30},{day:12,type:'item+combo',xp:40,coins:120,reward:'frame-w26-advent-candle'},
    {day:13,type:'double'},{day:14,type:'xp',xp:40},{day:15,type:'item',xp:20,reward:'theme-w26-advent-garland'},
    {day:16,type:'coins',coins:50},{day:17,type:'xp',xp:40},{day:18,type:'surprise'},{day:19,type:'xp',xp:50},
    {day:20,type:'item',xp:20,reward:'badge-w26-advent-star'},{day:21,type:'boost',boost:50,duration:24},
    {day:22,type:'xp',xp:40},{day:23,type:'coins',coins:60},{day:24,type:'item+combo',xp:30,coins:100,reward:'badge-w26-advent-gift'},
    {day:25,type:'item+combo',xp:40,coins:160,reward:'theme-w26-advent-night'},{day:26,type:'xp',xp:40},
    {day:27,type:'xp',xp:50},{day:28,type:'coins',coins:60},{day:29,type:'surprise'},
    {day:30,type:'item+combo',xp:30,coins:120,reward:'theme-w26-advent-frost'},
    {day:31,type:'finale',xp:100,coins:300,snowflakes:15,boost:100,duration:24,reward:'badge-w26-advent-crown',items:['theme-w26-midnight','frame-w26-fireworks']}
  ];
  var winterShopItems=[
    {id:'boost50',name:'Буст XP +50% · 24 ч',type:'boost',price:5,desc:'Ускоряет получение опыта на сутки.'},
    {id:'boost100',name:'Буст XP +100% · 12 ч',type:'boost',price:8,desc:'Удваивает опыт на 12 часов.'},
    {id:'chest',name:'Сюрприз-сундук',type:'surprise',price:15,desc:'Случайная награда: XP, монеты или снежинки.'},
    {id:'big_chest',name:'Снежный сундук',type:'surprise',price:30,big:true,desc:'Гарантированно редкая награда.'},
    {id:'winter-flower',name:'Ледяной цветок',type:'badge',price:20,item:'badge-winter-flower',desc:'Эксклюзивный бейдж.'},
    {id:'winter-rose',name:'Зимняя роза',type:'frame',price:35,item:'frame-winter-rose',desc:'Эксклюзивная рамка.'},
    {id:'winter-aurora',name:'Северное сияние',type:'theme',price:50,item:'theme-winter-aurora',desc:'Эксклюзивная тема.'},
    {id:'winter-bars',name:'Снежный барс',type:'badge',price:45,item:'badge-winter-bars',desc:'Эксклюзивный бейдж.'},
    {id:'winter-throne',name:'Морозный трон',type:'frame',price:60,item:'frame-winter-throne',desc:'Эксклюзивная рамка.'},
    {id:'convert_xp',name:'50 ❄ → 200 XP',type:'convert',price:50,limit:3,period:'week',desc:'Обмен снежинок на опыт.'},
    {id:'convert_coins',name:'50 ❄ → 200 монет',type:'convert',price:50,limit:3,period:'week',desc:'Обмен снежинок на монеты.'},
    {id:'winter-queen-set',name:'Набор «Снежная королева»',type:'bundle',price:100,desc:'Тема, рамка и бейдж.'},
    {id:'free_pouch',name:'Бесплатный мешочек · +5 ❄',type:'snowflake',price:0,desc:'Можно забрать раз в 3 дня.'}
  ];
  var winterFinalShopItems=[
    {id:'fireworks',name:'Фейерверк',type:'theme',price:80,item:'theme-winter-fireworks'},
    {id:'sparkler',name:'Бенгальский огонь',type:'frame',price:60,item:'frame-winter-sparkler'},
    {id:'newyear_night',name:'Новогодняя ночь',type:'badge',price:40,item:'badge-winter-newyear-night'},
    {id:'queen',name:'Снежная королева',type:'theme',price:100,item:'theme-winter-queen'},
    {id:'midnight_set',name:'Набор «Новогодняя полночь»',type:'bundle',price:150},
    {id:'boost200',name:'Буст XP +200% · 12 ч',type:'boost',price:20},
    {id:'mega_chest',name:'Мега-сундук',type:'surprise',price:60,big:true},
    {id:'final_xp',name:'30 ❄ → 150 XP',type:'convert',price:30,limit:5,period:'event'},
    {id:'final_coins',name:'30 ❄ → 150 монет',type:'convert',price:30,limit:5,period:'event'},
    {id:'final_gift',name:'Новогодний подарок · +10 ❄',type:'snowflake',price:0}
  ];
  var halloweenQuests=[
    {id:'h26_lantern',name:'Зажги первый фонарь',text:'Напиши текстовые заметки к 3 разным главам.',metric:'notes',target:3,xp:60,reward:'badge-h26-pumpkin',icon:'🎃'},
    {id:'h26_ink',name:'Чернила полуночи',text:'Оцени 5 разных глав.',metric:'ratings',target:5,xp:80,reward:'frame-h26-thorns',icon:'✒'},
    {id:'h26_stories',name:'Две истории у костра',text:'Поставь оценку 2 разным тайтлам.',metric:'titles',target:2,xp:100,reward:'theme-h26-harvest',icon:'📖'},
    {id:'h26_shadows',name:'Загляни в тени',text:'Оцени тайтл с жанром «Ужасы», «Мистика», «Триллер» или «Сверхъестественное».',metric:'dark',target:1,xp:100,reward:'badge-h26-bat',icon:'🦇'},
    {id:'h26_visits',name:'Огонёк не гаснет',text:'Читай и отмечай впечатления в 3 разных дня. Дни не обязательно подряд.',metric:'days',target:3,xp:120,reward:'theme-h26-manor',icon:'🕯'},
    {id:'h26_final',name:'Последняя страница',text:'Заверши один тайтл во время события.',metric:'finished',target:1,xp:140,reward:'frame-h26-spectral',icon:'👻'},
    {id:'h26_crown',name:'Хранитель Ночи историй',text:'Выполни все 6 заданий события.',metric:'complete',target:6,xp:200,reward:'badge-h26-keeper',icon:'♛'}
  ];
  function halloweenWindow(now){var start=new Date(2026,9,18).getTime(),end=new Date(2026,10,3).getTime();return {start:start,end:end,active:now>=start&&now<end,upcoming:now<start};}
  function halloweenProgress(list,log,earned,now){
    var w=halloweenWindow(now),notes=new Set(),ratingsSet=new Set(),titles=new Set(),dark=new Set(),days=new Set(),finished=new Set();
    function inside(ts){return Number.isFinite(ts)&&ts>=w.start&&ts<w.end&&ts<=now;}
    function day(ts){var d=new Date(ts);days.add(d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate());}
    list.forEach(function(m){
      journal(m.journal).forEach(function(e){if(!inside(e.ts))return;var key=JSON.stringify([m.id,e.chapter]);if(e.text.trim())notes.add(key);if(e.rating)ratingsSet.add(key);day(e.ts);});
      var dates=(m.ratingHistory||[]).map(function(r){return r.ts;}).concat(m.rated?[m.lastRatedAt]:[]).filter(inside);
      if(dates.length){titles.add(m.id);dates.forEach(day);if((m.genres||[]).some(function(g){return ['Ужасы','Мистика','Триллер','Сверхъестественное','Horror','Mystery','Thriller','Supernatural'].includes(g);}))dark.add(m.id);}
      if(inside(m.completedAt)){finished.add(m.id);day(m.completedAt);}
    });
    (log||[]).forEach(function(e){if(e.type==='status'&&e.extra&&e.extra.status==='done'&&e.manhwaId&&inside(e.ts)){finished.add(e.manhwaId);day(e.ts);}});
    return {notes:notes.size,ratings:ratingsSet.size,titles:titles.size,dark:dark.size,days:days.size,finished:finished.size,complete:halloweenQuests.slice(0,6).filter(function(q){return !!earned[q.id];}).length};
  }
  // Chapter ratings are whole points or tenths (8, 8.7, 9.9) from 1 to 10.
  function chapterRating(v) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > 10) return null;
    return Math.round(v * 10) / 10;
  }
  function formatChapterRating(v) {
    var n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return '';
    return Number.isInteger(n) ? String(n) : n.toFixed(1);
  }
  function journal(raw) {
    return (Array.isArray(raw) ? raw : []).filter(function(e) { return e && typeof e.id==='string' && Number.isFinite(e.ts) && Number.isFinite(e.chapter) && e.chapter>=0 && e.chapter<=1000000; }).map(function(e) {
      var rating=chapterRating(e.rating);
      var entry={id:e.id,text:typeof e.text==='string'?e.text.slice(0,2000):'',chapter:e.chapter,ts:e.ts,spoiler:!!e.spoiler};
      if(rating!==null)entry.rating=rating;
      if(Number.isInteger(e.run)&&e.run>1&&e.run<=10000)entry.run=e.run;
      return entry;
    }).filter(function(e){return e.text.trim()||e.rating;}).slice(-1000);
  }
  // Titles brought in by the list import are not «new additions» of the reader.
  function isImportedTitle(m){return /^Перенесено из /.test(String(m&&m.notes||''));}
  var personalMetrics={rated:'Оценить тайтлы',reviews:'Написать рецензии',high:'Оценить на 90+',added:'Добавить тайтлы',done:'Завершить тайтлы',genres:'Оценить новые жанры',journal:'Сделать записи в дневнике'};
  function goalKeys(list, metric, scoreOf) {
    if(metric==='reviews')return list.filter(function(m){return m.rated&&String(m.ratingReview||'').trim();}).map(function(m){return m.id;});
    if(metric==='journal') return list.flatMap(function(m){ return journal(m.journal).map(function(e){return m.id+':'+e.id;}); });
    if(metric==='genres') return Array.from(new Set(list.filter(function(m){return m.rated;}).flatMap(function(m){return m.genres||[];})));
    if(metric==='chapterrated') return list.flatMap(function(m){ return journal(m.journal).filter(function(e){return e.rating>0;}).map(function(e){return m.id+':'+e.id;}); });
    if(metric==='chapternotes') return list.flatMap(function(m){ return journal(m.journal).filter(function(e){return String(e.text||'').trim();}).map(function(e){return m.id+':'+e.id;}); });
    if(metric==='days') return Array.from(new Set(list.flatMap(function(m){ return journal(m.journal).filter(function(e){return Number.isFinite(e.ts);}).map(function(e){var d=new Date(e.ts);return d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate();}); })));
    if(metric==='rated') return list.filter(function(m){return m.rated;}).map(function(m){return m.id;});
    if(metric==='added') return list.filter(function(m){return !isImportedTitle(m);}).map(function(m){return m.id;});
    if(metric==='plan') return list.filter(function(m){return m.status==='plan'&&!isImportedTitle(m);}).map(function(m){return m.id;});
    if(metric==='types') return Array.from(new Set(list.filter(function(m){return m.rated&&m.type;}).map(function(m){return m.type;})));
    if(metric==='emotion') return list.filter(function(m){return Number(m.emotionRating)>0;}).map(function(m){return m.id;});
    if(metric==='tagged') return list.filter(function(m){return Array.isArray(m.tags)&&m.tags.length;}).map(function(m){return m.id;});
    if(metric==='high') return list.filter(function(m){return m.rated&&typeof scoreOf==='function'&&scoreOf(m)>=90;}).map(function(m){return m.id;});
    return list.filter(function(m){return metric==='done' ? m.status==='done' : m.rated && String(m.notes||'').trim();}).map(function(m){return m.id;});
  }
  // A goal is finished when enough new results were collected, or when its
  // one-time reward was already granted (the record may have been removed).
  function goalDone(goal, option, achievements){
    return !!(achievements && achievements['goal_reward_'+option.id]) || (!!goal && new Set(goal.earned).size>=option.target);
  }
  function cleanJourney(raw) {
    raw = raw && typeof raw==='object' ? raw : {};
    var pins=Array.from(new Set(Array.isArray(raw.pins)?raw.pins.filter(function(id){return typeof id==='string';}):[])).slice(0,3);
    var seen=new Set();
    function keys(values){return Array.from(new Set(Array.isArray(values)?values.filter(function(v){return typeof v==='string';}):[]));}
    var personal=(Array.isArray(raw.personal)?raw.personal:[]).filter(function(g){
      if(!g||typeof g.id!=='string'||!/^personal_[a-z0-9]+$/.test(g.id)||seen.has(g.id)||
        !Object.prototype.hasOwnProperty.call(personalMetrics,g.metric)||typeof g.name!=='string'||!g.name.trim()||
        !Number.isInteger(g.target)||g.target<1||g.target>9999||!Number.isFinite(g.started))return false;
      seen.add(g.id);return true;
    }).map(function(g){
      return {id:g.id,name:g.name.trim().slice(0,64),metric:g.metric,target:g.target,started:g.started,
        baseline:keys(g.baseline),earned:keys(g.earned).slice(0,g.target)};
    });
    var annualPicks=(Array.isArray(raw.annualPicks)?raw.annualPicks:[]).filter(function(p){
      return p&&Number.isInteger(p.year)&&typeof p.key==='string'&&typeof p.id==='string'&&
        Array.isArray(p.finalists)&&p.finalists.includes(p.id)&&p.finalists.every(function(id){return typeof id==='string';});
    }).map(function(p){return {year:p.year,key:p.key,id:p.id,finalists:keys(p.finalists).sort()};});
    return {annualPicks:annualPicks,pins:pins,personal:personal,feedback:cleanFeedback(raw.feedback),goals:(Array.isArray(raw.goals)?raw.goals:[]).filter(function(g){return g && goalOptions.some(function(o){return o.id===g.id;}) && Number.isFinite(g.started);}).slice(0,80).map(function(g){return {id:g.id,started:g.started,baseline:Array.isArray(g.baseline)?g.baseline.filter(function(s){return typeof s==='string';}):[],earned:Array.isArray(g.earned)?g.earned.filter(function(s){return typeof s==='string';}):[]};}),
      duels:(Array.isArray(raw.duels)?raw.duels:[]).filter(function(d){return d && typeof d.a==='string' && typeof d.b==='string' && d.a!==d.b && (d.winner===d.a||d.winner===d.b);}).slice(-2000).map(function(d){return {a:d.a,b:d.b,winner:d.winner};})};
  }
  function duelPair(list, history, genre, previous, random) {
    var pool=list.filter(function(m){return m.rated && (!genre||(m.genres||[]).includes(genre));}), pairs=[];
    var seen=new Set(history.map(function(d){return [d.a,d.b].sort().join('|');}));
    for(var i=0;i<pool.length;i++) for(var j=i+1;j<pool.length;j++) {
      var a=pool[i],b=pool[j];
      if((a.genres||[]).some(function(g){return (b.genres||[]).includes(g);}) && !seen.has([a.id,b.id].sort().join('|'))) pairs.push([a,b]);
    }
    if(!pairs.length)return null;
    previous=Array.isArray(previous)?previous:[];
    var fresh=pairs.filter(function(p){return !previous.includes(p[0].id)&&!previous.includes(p[1].id);});
    if(!fresh.length)fresh=pairs.filter(function(p){return !(previous.includes(p[0].id)&&previous.includes(p[1].id));});
    if(!fresh.length)fresh=pairs;
    var rng=random||Math.random, chosen=fresh[Math.min(fresh.length-1,Math.floor(rng()*fresh.length))];
    return rng()<.5?chosen:chosen.slice().reverse();
  }
  function recentReading(list) {
    // Keep only the five newest candidates while scanning. Sorting every
    // eligible title made this O(n log n) and allocated an array for the
    // entire library even though the UI only displays five entries.
    var top=[];
    (Array.isArray(list)?list:[]).forEach(function(m){
      if(!m||m.status==='plan'||m.status==='dropped')return;
      var entries=journal(m.journal),reading=m.reading||{};
      var updatedAt=Number.isFinite(reading.updatedAt)?reading.updatedAt:0;
      if(!(m.rated||m.status==='done'||updatedAt||entries.length))return;
      var latest=Math.max(m.completedAt||0,m.lastRatedAt||0,updatedAt);
      entries.forEach(function(e){if(e.ts>latest)latest=e.ts;});
      var candidate={manhwa:m,ts:latest},position=0;
      // >= preserves the original stable-sort order for equal timestamps.
      while(position<top.length&&top[position].ts>=latest)position++;
      if(position<5){top.splice(position,0,candidate);if(top.length>5)top.pop();}
    });
    return top.map(function(x){return x.manhwa;});
  }
  function titleKey(s){return String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');}
  // Build once per catalog page. Preserve the first library match, including
  // when a synonym matches an earlier book than the exact AniList ID.
  function mediaMatcher(list,matchNumericIds){
    var ids=new Map(),numericIds=new Map(),names=new Map();
    list.forEach(function(book,index){
      var id=String(book.anilistId||''),numericId=Number(book.anilistId);
      if(!ids.has(id))ids.set(id,index);
      if(matchNumericIds&&Number.isInteger(numericId)&&!numericIds.has(numericId))numericIds.set(numericId,index);
      [book.title].concat(Object.values(book.altTitles||{})).forEach(function(name){
        var key=titleKey(name);
        if(key&&!names.has(key))names.set(key,index);
      });
    });
    return function(media){
      var first=ids.get(String(media.id))??list.length;
      if(matchNumericIds&&Number.isInteger(media.id))first=Math.min(first,numericIds.get(media.id)??list.length);
      Object.values(media.title||{}).concat(media.synonyms||[]).forEach(function(name){
        first=Math.min(first,names.get(titleKey(name))??list.length);
      });
      return list[first];
    };
  }
  function unseenMedia(media,list){
    var match=mediaMatcher(list,false);
    return media.filter(function(m){return !match(m);});
  }

  var shopItems = [
    {id:'theme-dusk',kind:'theme',name:'Сумерки',price:150,icon:'☾',image:'assets/shop/profile/theme-dusk.svg',desc:'Лиловый закат и мягкое свечение'},
    {id:'theme-ocean',kind:'theme',name:'Глубина',price:250,icon:'≈',image:'assets/shop/profile/theme-ocean.svg',desc:'Холодные синие переливы'},
    {id:'theme-rose',kind:'theme',name:'Сакура',price:350,icon:'✿',image:'assets/shop/profile/theme-rose.svg',desc:'Тёплый розовый свет'},
    {id:'theme-gold',kind:'theme',name:'Золотой час',price:600,icon:'☀',image:'assets/shop/profile/theme-gold.svg',desc:'Янтарь и тёмное золото'},
    {id:'frame-orbit',kind:'frame',name:'Орбита',price:120,icon:'◎',image:'assets/shop/profile/frame-orbit.svg',desc:'Двойное кольцо вокруг аватара'},
    {id:'frame-frost',kind:'frame',name:'Иней',price:220,icon:'❄',image:'assets/shop/profile/frame-frost.svg',desc:'Серебристая рамка с голубым светом'},
    {id:'frame-prism',kind:'frame',name:'Призма',price:400,icon:'◇',image:'assets/shop/profile/frame-prism.svg',desc:'Переливы сиреневого и розового'},
    {id:'frame-crown',kind:'frame',name:'Корона',price:700,icon:'♛',image:'assets/shop/profile/frame-crown.svg',desc:'Золотая рамка для любимого профиля'},
    {id:'badge-dreamer',kind:'badge',name:'Мечтатель',price:80,icon:'☁',image:'assets/shop/profile/badge-dreamer.svg',desc:'Значок рядом с твоим именем'},
    {id:'badge-explorer',kind:'badge',name:'Искатель историй',price:180,icon:'✧',image:'assets/shop/profile/badge-explorer.svg',desc:'Для тех, кто всегда ищет новую историю'},
    {id:'badge-night',kind:'badge',name:'Ночной читатель',price:300,icon:'☾',image:'assets/shop/profile/badge-night.svg',desc:'Ещё одна глава перед сном'},
    {id:'badge-legend',kind:'badge',name:'Хранитель историй',price:500,icon:'✦',image:'assets/shop/profile/badge-legend.svg',desc:'Твоя личная коллекция впечатлений'}
  ];
  shopItems.forEach(function(item){item.rarity=item.price>=500?'legendary':item.price>=300?'epic':item.price>=180?'rare':'common';});
  shopItems.push(
    {id:'theme-celestial',kind:'theme',name:'Небесная библиотека',price:1200,rarity:'legendary',icon:'✦',image:'assets/shop/celestial-library.webp',desc:'Библиотека среди звёзд и золотых созвездий'},
    {id:'theme-garden',kind:'theme',name:'Сад фонарей',price:900,rarity:'epic',icon:'✿',image:'assets/shop/lantern-garden.webp',desc:'Сакура, тихий пруд и вечерние огни'},
    {id:'theme-aurora',kind:'theme',name:'Полярное сияние',price:650,rarity:'epic',icon:'≈',image:'assets/shop/profile/theme-aurora.svg',desc:'Ленты бирюзы на ночном небе'},
    {id:'theme-ink',kind:'theme',name:'Чернильный шёлк',price:280,rarity:'rare',icon:'◈',image:'assets/shop/profile/theme-ink.svg',desc:'Графитовая текстура и серебряные линии'},
    {id:'frame-celestial',kind:'frame',name:'Лунный артефакт',price:1100,rarity:'legendary',icon:'☾',image:'assets/shop/celestial-frame.webp',desc:'Золотая филигрань и лунный аметист'},
    {id:'frame-petals',kind:'frame',name:'Лепестки',price:450,rarity:'epic',icon:'✿',image:'assets/shop/profile/frame-petals.svg',desc:'Розовое сияние и цветочный контур'},
    {id:'frame-eclipse',kind:'frame',name:'Затмение',price:750,rarity:'legendary',icon:'◐',image:'assets/shop/profile/frame-eclipse.svg',desc:'Тёмный обод с огненным ореолом'},
    {id:'frame-silver',kind:'frame',name:'Серебряная нить',price:160,rarity:'common',icon:'◇',image:'assets/shop/profile/frame-silver.svg',desc:'Тонкая геометрическая рамка'},
    {id:'badge-sakura',kind:'badge',name:'Ловец мгновений',price:200,rarity:'rare',icon:'✿',image:'assets/shop/profile/badge-sakura.svg',desc:'Красота истории в маленьких деталях'},
    {id:'badge-moon',kind:'badge',name:'Под луной',price:380,rarity:'epic',icon:'☽',image:'assets/shop/profile/badge-moon.svg',desc:'Для тихих вечеров с любимым тайтлом'},
    {id:'badge-phoenix',kind:'badge',name:'Феникс',price:800,rarity:'legendary',icon:'♜',image:'assets/shop/profile/badge-phoenix.svg',desc:'Каждая новая история — новое начало'},
    {id:'badge-quill',kind:'badge',name:'Перо критика',price:140,rarity:'common',icon:'✒',image:'assets/shop/profile/badge-quill.svg',desc:'Для тех, кто бережёт свои впечатления'}
  );
  shopItems.push(
{"id":"theme-rain","kind":"theme","name":"Дождливый переулок","price":700,"rarity":"epic","icon":"☂","image":"assets/shop/theme-rain.webp","desc":"Книжный магазин, тёплые окна и ночной дождь"},
{"id":"theme-forest","kind":"theme","name":"Лесная читальня","price":950,"rarity":"epic","icon":"❦","image":"assets/shop/theme-forest.webp","desc":"Светлячки и книги под древними деревьями"},
{"id":"frame-tide","kind":"frame","name":"Серебряный прилив","price":650,"rarity":"epic","icon":"≈","image":"assets/shop/frame-tide.webp","desc":"Серебряные волны и бирюзовые жемчужины"},
{"id":"frame-vine","kind":"frame","name":"Изумрудный плющ","price":550,"rarity":"epic","icon":"❧","image":"assets/shop/frame-vine.webp","desc":"Бронзовые ветви, листья и янтарный кристалл"},
{"id":"badge-fox","kind":"badge","name":"Книжный лис","price":300,"rarity":"rare","icon":"✧","image":"assets/shop/badge-fox.webp","desc":"Маленький спутник уютных историй"},
{"id":"badge-dragon","kind":"badge","name":"Дракон библиотеки","price":500,"rarity":"epic","icon":"✦","image":"assets/shop/badge-dragon.webp","desc":"Хранитель книг и больших приключений"},
{"id":"theme-slate","kind":"theme","name":"Тихий графит","price":60,"rarity":"common","icon":"◈","image":"assets/shop/profile/theme-slate.svg","desc":"Графитовая бумага и силуэты книжных полок"},
{"id":"theme-coffee","kind":"theme","name":"Кофейная пауза","price":80,"rarity":"common","icon":"☕","image":"assets/shop/profile/theme-coffee.svg","desc":"Тёплые оттенки какао и сливок"},
{"id":"theme-lavender","kind":"theme","name":"Лавандовый вечер","price":100,"rarity":"common","icon":"❋","image":"assets/shop/profile/theme-lavender.svg","desc":"Мягкая дымка на фиолетовом фоне"},
{"id":"theme-seafoam","kind":"theme","name":"Морской туман","price":120,"rarity":"common","icon":"≋","image":"assets/shop/profile/theme-seafoam.svg","desc":"Приглушённая бирюза и прохладный свет"},
{"id":"frame-chalk","kind":"frame","name":"Белый контур","price":40,"rarity":"common","icon":"○","image":"assets/shop/profile/frame-chalk.svg","desc":"Чистая светлая линия вокруг аватара"},
{"id":"frame-copper","kind":"frame","name":"Медный обод","price":60,"rarity":"common","icon":"◎","image":"assets/shop/profile/frame-copper.svg","desc":"Тёплая медь без лишних деталей"},
{"id":"frame-denim","kind":"frame","name":"Синий штрих","price":80,"rarity":"common","icon":"◉","image":"assets/shop/profile/frame-denim.svg","desc":"Глубокий синий с тонким светлым краем"},
{"id":"frame-lilac","kind":"frame","name":"Лиловая нить","price":100,"rarity":"common","icon":"◌","image":"assets/shop/profile/frame-lilac.svg","desc":"Нежная двойная линия"},
{"id":"badge-bookmark","kind":"badge","name":"Закладка","price":40,"rarity":"common","icon":"▱","image":"assets/shop/profile/badge-bookmark.svg","desc":"Место для следующей главы"},
{"id":"badge-tea","kind":"badge","name":"Чай и главы","price":60,"rarity":"common","icon":"☕","image":"assets/shop/profile/badge-tea.svg","desc":"Самый уютный читательский ритуал"},
{"id":"badge-spark","kind":"badge","name":"Искра интереса","price":80,"rarity":"common","icon":"✧","image":"assets/shop/profile/badge-spark.svg","desc":"Каждая история начинается с любопытства"},
{"id":"badge-compass","kind":"badge","name":"Свой маршрут","price":100,"rarity":"common","icon":"⌖","image":"assets/shop/profile/badge-compass.svg","desc":"Выбирай истории в своём темпе"}
  );
  shopItems.push(
    {id:'theme-freefall',kind:'theme',name:'Свободное падение',price:0,rarity:'exclusive',exclusive:true,icon:'☁',image:'assets/shop/theme-freefall.webp',desc:'Личное небо владельца: лазурь, облака и свобода'},
    {id:'frame-freefall',kind:'frame',name:'Облачный поток',price:0,rarity:'exclusive',exclusive:true,icon:'❧',image:'assets/shop/frame-freefall.webp',desc:'Серебряный ветер и крылья из облаков'},
    {id:'badge-owner',kind:'badge',name:'owner',price:0,rarity:'exclusive',exclusive:true,icon:'♛',image:'assets/shop/profile/badge-owner.svg',desc:'Личный знак владельца AM Tracker'}
  );
  var shopRarities={common:'Обычная',rare:'Редкая',epic:'Эпическая',legendary:'Легендарная',exclusive:'Эксклюзивная'};
  halloweenQuests.forEach(function(q){var kind=q.reward.split('-')[0],names={'badge-h26-pumpkin':'Искра Хэллоуина','frame-h26-thorns':'Терновый фонарь','theme-h26-harvest':'Тыквенная долина','badge-h26-bat':'Друг теней','theme-h26-manor':'Особняк лунных историй','frame-h26-spectral':'Призрачный ореол','badge-h26-keeper':'Хранитель Ночи'};shopItems.push({id:q.reward,kind:kind,name:names[q.reward],price:0,rarity:'exclusive',eventOnly:q.id,icon:q.icon,image:'assets/shop/halloween-profile/'+q.reward+'.svg',desc:'Награда события «Ночь историй · 2026». Остаётся навсегда.'});});
  shopItems.push(
    {id:'badge-editorial-column',kind:'badge',name:'Авторская колонка',price:0,rarity:'epic',eventOnly:'journey_review_50',icon:'▤',image:'assets/shop/achievement-profile/badge-editorial-column.svg',desc:'Награда достижения «Литературный обозреватель»'},
    {id:'frame-two-views',kind:'frame',name:'Два взгляда',price:0,rarity:'epic',eventOnly:'journey_rerated_30',icon:'◉',image:'assets/shop/achievement-profile/frame-two-views.svg',desc:'Награда достижения «Взгляд сквозь время»'},
    {id:'theme-last-station',kind:'theme',name:'Последняя станция',price:0,rarity:'epic',eventOnly:'completed_150',icon:'🚆',image:'assets/shop/achievement-profile/theme-last-station.svg',desc:'Награда достижения «Марафонец чтения»'},
    {id:'frame-everlight',kind:'frame',name:'Непогасший свет',price:0,rarity:'epic',eventOnly:'streak_100',icon:'✧',image:'assets/shop/achievement-profile/frame-everlight.svg',desc:'Награда достижения «Легенда постоянства»'},
    {id:'theme-ceremony-hall',kind:'theme',name:'Зал церемоний',price:0,rarity:'legendary',eventOnly:'journey_ceremonies_12',icon:'🏛',image:'assets/shop/achievement-profile/theme-ceremony-hall.svg',desc:'Награда достижения «Двенадцать церемоний»'},
    {id:'badge-master-index',kind:'badge',name:'Главный указатель',price:0,rarity:'epic',eventOnly:'rated_250',icon:'📚',image:'assets/shop/achievement-profile/badge-master-index.svg',desc:'Награда достижения «Ходячая энциклопедия»'},
    {id:'theme-endless-archive',kind:'theme',name:'Архив без конца',price:0,rarity:'legendary',eventOnly:'collect_1000',icon:'∞',image:'assets/shop/achievement-profile/theme-endless-archive.svg',desc:'Награда достижения «Бесконечная полка»'}
  );
  function winterProfileArt(id){return 'assets/shop/winter-profile/'+id+'.svg';}
  winterQuests.forEach(function(q){var kind=q.reward.split('-')[0],names={'badge-w26-snowflake':'Снежинка','frame-w26-frost':'Ледяной ореол','theme-w26-winter':'Зимний вечер','badge-w26-star':'Рождественская звезда','theme-w26-newyear':'Новогодняя ночь','frame-w26-garland':'Сияние ёлки','badge-w26-keeper':'Хранитель Зимы'};shopItems.push({id:q.reward,kind:kind,name:names[q.reward],price:0,rarity:'exclusive',eventOnly:q.id,icon:q.icon,image:winterProfileArt(q.reward),desc:'Награда события «Зимняя сказка · 2026». Остаётся навсегда.'});});
  adventRewards.filter(function(r){return r.reward;}).forEach(function(r){var kind=r.reward.split('-')[0],names={'badge-w26-advent-snow':'Снежинка адвента','frame-w26-advent-frost':'Морозный узор','theme-w26-advent-garland':'Зимняя сказка','badge-w26-advent-star':'Звезда желаний','frame-w26-advent-candle':'Свеча надежды','badge-w26-advent-gift':'Подарок','theme-w26-advent-night':'Праздничная ночь','theme-w26-advent-frost':'Морозное утро','badge-w26-advent-crown':'Корона года'};shopItems.push({id:r.reward,kind:kind,name:names[r.reward]||r.reward,price:0,rarity:'exclusive',eventOnly:'advent_'+r.day,icon:'🎁',image:winterProfileArt(r.reward),desc:'Награда адвент-календаря «Зимняя сказка · 2026». Остаётся навсегда.'});});
  [
    {id:'badge-winter-flower',kind:'badge',name:'Ледяной цветок',icon:'❄'},
    {id:'frame-winter-rose',kind:'frame',name:'Зимняя роза',icon:'✿'},
    {id:'theme-winter-aurora',kind:'theme',name:'Северное сияние',icon:'✧'},
    {id:'badge-winter-bars',kind:'badge',name:'Снежный барс',icon:'❄'},
    {id:'frame-winter-throne',kind:'frame',name:'Морозный трон',icon:'♛'},
    {id:'theme-winter-fireworks',kind:'theme',name:'Фейерверк',icon:'✦'},
    {id:'frame-winter-sparkler',kind:'frame',name:'Бенгальский огонь',icon:'✧'},
    {id:'badge-winter-newyear-night',kind:'badge',name:'Новогодняя ночь',icon:'🎄'},
    {id:'theme-winter-queen',kind:'theme',name:'Снежная королева',icon:'♛'},
    {id:'theme-w26-midnight',kind:'theme',name:'Полночь',icon:'✦'},
    {id:'frame-w26-fireworks',kind:'frame',name:'Фейерверк',icon:'✧'}
  ].forEach(function(it){it.price=0;it.rarity='exclusive';it.eventOnly='winter-shop';it.image=winterProfileArt(it.id);it.desc='Эксклюзив события «Зимняя сказка · 2026». Остаётся навсегда.';shopItems.push(it);});
  function shopItem(id){return shopItems.find(function(i){return i.id===id;});}
  function cleanShop(raw,xp){
    raw=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{};
    var budget=Number.isFinite(xp)?Math.max(0,Math.floor(xp)):0,out={};
    Object.keys(raw).filter(function(id){return shopItem(id)&&!shopItem(id).exclusive&&!shopItem(id).eventOnly&&Number.isFinite(raw[id])&&raw[id]>0;}).sort(function(a,b){return raw[a]-raw[b]||a.localeCompare(b);}).forEach(function(id){var cost=shopItem(id).price;if(cost<=budget){out[id]=raw[id];budget-=cost;}});
    return out;
  }
  function mergeShop(a,b,xp){
    var union={};[a,b].forEach(function(raw){Object.keys(raw||{}).forEach(function(id){if(!shopItem(id)||shopItem(id).exclusive||shopItem(id).eventOnly||!Number.isFinite(raw[id])||raw[id]<=0)return;union[id]=union[id]?Math.min(union[id],raw[id]):raw[id];});});
    return cleanShop(union,xp);
  }
  function coinBalance(xp,owned,bonus){var budget=Math.max(0,Math.floor(Number.isFinite(xp)?xp:0)+Math.max(0,Math.floor(Number(bonus)||0)));return Math.max(0,budget-Object.keys(cleanShop(owned,budget)).reduce(function(n,id){return n+shopItem(id).price;},0));}
  function cleanStyle(raw){var out={};['theme','frame','badge'].forEach(function(k){var item=raw&&shopItem(raw[k]);out[k]=item&&item.kind===k?item.id:'';});return out;}


  var shopCollections=[
    {id:'celestial',name:'Лунная библиотека',text:'Золото созвездий и лунный свет',items:['theme-celestial','frame-celestial','badge-moon']},
    {id:'forest',name:'Хранители леса',text:'Изумрудные листья и маленький дракон',items:['theme-forest','frame-vine','badge-dragon']},
    {id:'tide',name:'Морская история',text:'Прохладная глубина и серебряные волны',items:['theme-ocean','frame-tide','badge-explorer']},
    {id:'sakura',name:'Весенние страницы',text:'Цветущая сакура и нежные лепестки',items:['theme-garden','frame-petals','badge-sakura']},
    {id:'cozy',name:'Тихий вечер',text:'Кофейные оттенки, медь и чай',items:['theme-coffee','frame-copper','badge-tea']}
  ];
  function monthlyRecap(key,list,log,achievements,definitions,xpValues,score){
    function inPeriod(ts){return Number.isFinite(ts)&&month(ts).slice(0,key.length)===key;}
    var entries=[],best=[];
    list.forEach(function(m){
      journal(m.journal).filter(function(e){return inPeriod(e.ts);}).forEach(function(e){entries.push({title:title(m),titleId:m.id,chapter:e.chapter,rating:e.rating,ts:e.ts});});
      var rating=key.length===4?(m.rated?ratings(m,score).filter(function(r){return inPeriod(r.ts);}).sort(function(a,b){return b.ts-a.ts;})[0]:null):ratingInMonth(m,key,score);if(rating)best.push({title:title(m),score:score(rating.criteria),id:m.id});
    });
    best.sort(function(a,b){return b.score-a.score||a.title.localeCompare(b.title);});
    var chapterBest=entries.filter(function(e){return e.rating;}).sort(function(a,b){return b.rating-a.rating||b.ts-a.ts;})[0]||null;
    var events=log.filter(function(e){return inPeriod(e.ts);});
    var unlocked=definitions.filter(function(a){return inPeriod(achievements[a.id]);});
    var xp=events.reduce(function(n,e){return n+(Number.isFinite(e.xp)?Math.max(0,e.xp):(xpValues[e.type]||0));},0)+unlocked.reduce(function(n,a){return n+(a.xp||0);},0);
    var done=new Set(list.filter(function(m){return inPeriod(m.completedAt);}).map(function(m){return m.id;}));
    events.filter(function(e){return e.type==='status'&&e.extra&&e.extra.status==='done';}).forEach(function(e){done.add(e.manhwaId);});
    return {key:key,chapters:new Set(entries.map(function(e){return JSON.stringify([e.titleId,e.chapter]);})).size,notes:entries.length,finished:done.size,goals:unlocked.filter(function(a){return a.id.indexOf('goal_reward_')===0;}).length,xp:xp,best:best[0]||null,chapterBest:chapterBest};
  }
  function createMonthlyCard(data,nick,label){
    var canvas=document.createElement('canvas');canvas.width=1080;canvas.height=1350;var g=canvas.getContext('2d');
    if(!g)return Promise.reject(new Error('Canvas unavailable'));
    var bg=g.createLinearGradient(0,0,1080,1350);bg.addColorStop(0,'#30223f');bg.addColorStop(1,'#111824');g.fillStyle=bg;g.fillRect(0,0,1080,1350);
    g.fillStyle='#c4b2ed';g.font='700 25px sans-serif';g.fillText(data.key.length===4?'AM TRACKER / МОЙ ГОД':'AM TRACKER / МОЙ МЕСЯЦ',64,88);
    g.fillStyle='#f2ecdf';g.font='54px serif';drawText(g,label,64,180,952,64,2);
    g.fillStyle='#b9aec6';g.font='26px sans-serif';drawText(g,nick,64,280,952,34,1);
    [[data.chapters,'глав в дневнике'],[data.finished,'завершено тайтлов'],[data.goals,'целей выполнено'],[data.xp,'XP и столько же монет']].forEach(function(pair,i){
      var x=64+(i%2)*490,y=345+Math.floor(i/2)*200;g.fillStyle='#ffffff0c';g.fillRect(x,y,462,170);
      g.fillStyle='#ead09b';g.font='700 60px sans-serif';g.fillText(String(pair[0]),x+28,y+78);
      g.fillStyle='#d2c6de';g.font='23px sans-serif';drawText(g,pair[1],x+28,y+125,410,28,1);
    });
    g.fillStyle='#c4b2ed';g.font='700 23px sans-serif';g.fillText(data.key.length===4?'ВЫСШАЯ ОЦЕНКА ГОДА':'ТАЙТЛ МЕСЯЦА',64,810);
    g.fillStyle='#f2ecdf';g.font='38px serif';drawText(g,data.best?data.best.title+' · '+Math.round(data.best.score)+'/100':'Пока нет оценённых тайтлов',64,870,952,47,2);
    g.fillStyle='#c4b2ed';g.font='700 23px sans-serif';g.fillText('ЛЮБИМАЯ ГЛАВА',64,1030);
    g.fillStyle='#f2ecdf';g.font='32px serif';drawText(g,data.chapterBest?data.chapterBest.title+' · глава '+data.chapterBest.chapter+' · '+data.chapterBest.rating+'/10':'Пока нет оценок глав',64,1086,952,42,2);
    g.fillStyle='#a89cb7';g.font='21px sans-serif';drawText(g,'По сохранённой истории. Главы учитываются по записям дневника.',64,1260,952,28,2);
    return new Promise(function(resolve,reject){canvas.toBlob(function(blob){if(blob)resolve(blob);else reject(new Error('PNG unavailable'));},'image/png');});
  }

  /* ---------- import of reading lists from other services ---------- */
  // App statuses: reading / done / dropped / plan. «On hold» has no twin in
  // the app, so it lands in «Читаю» (the story is still in progress).
  function listStatusToApp(raw){
    var k=String(raw==null?'':raw).trim().toLowerCase().replace(/[\s_-]+/g,'');
    var map={current:'reading',repeating:'reading',reading:'reading','1':'reading',onhold:'reading',paused:'reading','3':'reading',
      completed:'done','2':'done',dropped:'dropped','4':'dropped',planning:'plan',plantoread:'plan','6':'plan'};
    return map[k]||'plan';
  }
  function xmlText(block,tag){
    var m=new RegExp('<'+tag+'>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))\\s*</'+tag+'>','i').exec(block);
    if(!m)return '';
    var v=m[1]!==undefined?m[1]:m[2];
    return String(v).replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&').trim();
  }
  // MyAnimeList / AniList «export to MAL XML». Reads only the manga entries.
  function parseMalXml(text){
    var src=String(text||'');
    if(!/<myanimelist[\s>]/i.test(src)&&!/<manga>/i.test(src))return {entries:[],error:'format'};
    var blocks=src.match(/<manga>[\s\S]*?<\/manga>/gi)||[];
    var entries=[];
    blocks.forEach(function(b){
      var title=xmlText(b,'manga_title');
      if(!title)return;
      var progress=Number(xmlText(b,'my_read_chapters'));
      var score=Number(xmlText(b,'my_score'));
      entries.push({title:title,malId:xmlText(b,'manga_mangadb_id'),status:listStatusToApp(xmlText(b,'my_status')),
        progress:Number.isFinite(progress)&&progress>0?Math.floor(progress):0,score:Number.isFinite(score)&&score>0?score:0});
    });
    return {entries:entries,error:entries.length?'':'empty'};
  }
  // Splits candidates into new ones and ones the library already has, by
  // AniList id or any matching title. Duplicates inside the file count as known.
  function splitKnownEntries(entries,list){
    var ids=new Set(),names=new Set();
    list.forEach(function(m){
      if(m.anilistId)ids.add(String(m.anilistId));
      [m.title].concat(Object.values(m.altTitles||{})).forEach(function(t){if(titleKey(t))names.add(titleKey(t));});
    });
    var fresh=[],known=[];
    entries.forEach(function(e){
      var keys=[e.title].concat(e.altTitles||[]).map(titleKey).filter(Boolean);
      var dup=(e.anilistId&&ids.has(String(e.anilistId)))||keys.some(function(k){return names.has(k);});
      if(dup){known.push(e);return;}
      if(e.anilistId)ids.add(String(e.anilistId));
      keys.forEach(function(k){names.add(k);});
      fresh.push(e);
    });
    return {fresh:fresh,known:known};
  }
  function importNote(source,e){
    var parts=['Перенесено из '+source];
    if(e.progress>0)parts.push('прочитано глав: '+e.progress);
    if(e.score>0)parts.push('там оценка: '+e.score+'/10');
    return parts.join(' · ');
  }

  var api = {coverImage:coverImage,coverFailureText:coverFailureText,chapterRating:chapterRating,formatChapterRating:formatChapterRating,goalGroups:goalGroups,GOAL_LIMIT:GOAL_LIMIT,goalDone:goalDone,listStatusToApp:listStatusToApp,parseMalXml:parseMalXml,splitKnownEntries:splitKnownEntries,importNote:importNote,readingProgress:readingProgress,readingUrl:readingUrl,chapterScores:chapterScores,hasChapterRating:hasChapterRating,cleanFeedback:cleanFeedback,aniListVariables:aniListVariables,halloweenQuests:halloweenQuests,halloweenWindow:halloweenWindow,halloweenProgress:halloweenProgress,winterQuests:winterQuests,winterWindow:winterWindow,winterFinalWindow:winterFinalWindow,winterProgress:winterProgress,adventRewards:adventRewards,winterShopItems:winterShopItems,winterFinalShopItems:winterFinalShopItems,streakBonus:function(d){return d>=30?20:d>=21?16:d>=14?12:d>=7?8:d>=3?4:2;},shopCollections:shopCollections,monthlyRecap:monthlyRecap,createMonthlyCard:createMonthlyCard,goalRewardXp:goalRewardXp,shopRarities:shopRarities, shopItems:shopItems, shopItem:shopItem, cleanShop:cleanShop, mergeShop:mergeShop, coinBalance:coinBalance, cleanStyle:cleanStyle, recentReading:recentReading, unseenMedia:unseenMedia, goalOptions:goalOptions, journal:journal, personalMetrics:personalMetrics,goalKeys:goalKeys, cleanJourney:cleanJourney,  duelPair:duelPair,  annualAwards: annualAwards, ratings: ratings, ratingInMonth: ratingInMonth, comparison: comparison, continueReading: continueReading,
    mediaMatcher: mediaMatcher, awardSnapshot: awardSnapshot, createShareCard: createShareCard, textLines: textLines };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AMFeatures = api;
})(typeof window !== "undefined" ? window : globalThis, Date);
