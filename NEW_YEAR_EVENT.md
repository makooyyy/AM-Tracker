# Новогодний ивент «Зимняя сказка» (Winter Tale) — 2026

Концепция новогоднего сезонного события для AM-Tracker, построенная по аналогии с ивентом
«Ночь историй» (Хэллоуин 2026): те же механики прогресса, наград, превью и профиля,
но с новогодней тематикой и добавлением **адвент-календаря** (31 день).

---

## 1. Общая концепция

- **Название:** «Зимняя сказка» (подзаголовок «Свет в снегу»).
- **Тема:** зимний фестиваль историй — снег, гирлянды, ёлка, звёзды, волшебство.
- **Окно события:** 1–31 декабря 2026 (квесты и награды).
- **Адвент-календарь:** 1–31 декабря (ежедневные награды).
- **Тон:** тёплый, уютный, праздничный; холодная палитра с золотыми акцентами.
- **Награды:** до 800 XP и 800 монет от квестов + ~1175 XP от адвента; 13 эксклюзивных украшений
  (7 от квестов + 6 от адвента), остающихся навсегда.

---

## 2. Визуальный стиль

### Палитра

| Переменная | Значение | Назначение |
|---|---|---|
| `--w-frost` | `#7fb8d8` | Ледяной акцент (ссылки, прогресс) |
| `--w-snow` | `#e8f4ff` | Снежный текст/свечение |
| `--w-gold` | `#e8c98a` | Золотые акценты (заголовки, награды) |
| `--w-night` | `#1a2332` | Тёмный фон |
| `--w-card` | `#222d3f` | Карточки |
| `--w-line` | `#7fb8d840` | Рамки |

### Фон и анимации

- Фоновая SVG: зимний пейзаж с заснеженными деревьями и гирляндами.
- Анимация «снегопад» (CSS keyframes, лёгкие частицы).
- Мерцание гирлянд на hero-блоке.
- Премиум-рамки карточек: скруглённые, снежные края.

### CSS-классы

- `.mt-winter` — контейнер страницы ивента.
- `.mt-winter-hero` — hero-блок.
- `.mt-winter-advent` — сетка адвент-календаря.
- `.mt-winter-quest` / `.mt-winter-quest.earned` / `.mt-winter-quest.finale`.
- `.mt-winter-site` — класс на `<html>` при зимнем оформлении.
- Темы превью: `theme-w26-valley`, `theme-w26-night`.
- Рамки: `frame-w26-snow`, `frame-w26-star`.
- Бейджи: `badge-w26-snowflake`, `badge-w26-star`, `badge-w26-keeper`, `badge-w26-advent-snow`, `badge-w26-advent-star`.

---

## 3. Адвент-календарь

### Механика

- Сетка из 31 ячейки (7×5 или 5×7, последняя строка неполная), пронумерованных 1–31.
- Ячейка доступна для открытия, если текущая дата ≥ соответствующий день декабря.
- При открытии выдаётся награда один раз; состояние хранится в профиле/прогрессе.
- Открытые ячейки остаются открытыми; закрытые показывают номер и иконку «подарок».
- Прогресс: «X / 31 открыто».
- Если пользователь пропустил день — ячейка доступна при следующем входе.

### Награды по дням

| День | Награда | Тип |
|---|---|---|
| 1 | +30 XP | XP |
| 2 | +20 XP | XP |
| 3 | +20 XP | XP |
| 4 | +25 XP | XP |
| 5 | Эксклюзив «Снежинка адвента» +40 XP | badge-w26-advent-snow |
| 6 | +20 XP | XP |
| 7 | +20 XP | XP |
| 8 | +25 XP | XP |
| 9 | +25 XP | XP |
| 10 | Эксклюзив «Морозный узор» +50 XP | frame-w26-advent-frost |
| 11 | +20 XP | XP |
| 12 | +25 XP | XP |
| 13 | +25 XP | XP |
| 14 | +30 XP | XP |
| 15 | Эксклюзив «Зимняя сказка» +60 XP | theme-w26-advent-garland |
| 16 | +25 XP | XP |
| 17 | +30 XP | XP |
| 18 | +30 XP | XP |
| 19 | +35 XP | XP |
| 20 | Эксклюзив «Звезда желаний» +70 XP | badge-w26-advent-star |
| 21 | +30 XP | XP |
| 22 | +35 XP | XP |
| 23 | +35 XP | XP |
| 24 | +40 XP | XP |
| 25 | Эксклюзив «Праздничная ночь» +80 XP | theme-w26-advent-night |
| 26 | +40 XP | XP |
| 27 | +45 XP | XP |
| 28 | +45 XP | XP |
| 29 | +50 XP | XP |
| 30 | +50 XP | XP |
| 31 | Эксклюзив «Корона года» +100 XP | badge-w26-advent-crown |

**Итого адвент:** ~1175 XP + 6 эксклюзивных украшений.

### Данные адвента (пример структуры)

```js
var adventRewards = [
  {day:1, xp:30},
  {day:2, xp:20},
  ...
  {day:5, xp:40, reward:'badge-w26-advent-snow'},
  ...
  {day:31, xp:100, reward:'badge-w26-advent-crown'}
];
```

Состояние: `state.winterAdvent = {opened:[1,2,...]}` (массив открытых дней).

---

## 4. Квесты события (7 штук)

Аналогично Хэллоуину: 6 основных + 1 финальный «Выполни все 6».

| # | ID | Название | Текст задания | Метрика | Цель | XP | Награда | Иконка |
|---|---|---|---|---|---|---|---|---|
| 1 | `w26_sparkle` | Зажги первую искру | Напиши текстовые заметки к 3 разным главам. | notes | 3 | 60 | badge-w26-snowflake | ❄ |
| 2 | `w26_frost` | Чернила мороза | Оцени 5 разных глав. | ratings | 5 | 80 | frame-w26-frost | ✒ |
| 3 | `w26_stories` | Две истории у ёлки | Поставь оценку 2 разным тайтлам. | titles | 2 | 100 | theme-w26-winter | 📖 |
| 4 | `w26_magic` | Загляни в сказку | Оцени тайтл с жанром «Фэнтези», «Сказка», «Приключения» или «Романтика». | magic | 1 | 100 | badge-w26-star | ⭐ |
| 5 | `w26_lights` | Огоньки не гаснут | Читай и отмечай впечатления в 3 разных дня. | days | 3 | 120 | theme-w26-newyear | 🕯 |
| 6 | `w26_final` | Последняя страница года | Заверши один тайтл во время события. | finished | 1 | 140 | frame-w26-garland | 🎄 |
| 7 | `w26_crown` | Хранитель Зимы | Выполни все 6 заданий события. | complete | 6 | 200 | badge-w26-keeper | ♛ |

**Итого квесты:** 800 XP + 7 эксклюзивных украшений.

### Логика прогресса (`winterProgress`)

Аналогично `halloweenProgress`, но:
- Окно: `winterWindow(now)` — 1–31 декабря 2026.
- Метрика `magic` вместо `dark`: жанры
  `['Фэнтези','Сказка','Приключения','Романтика','Fantasy','Fairy Tale','Adventure','Romance']`.
- Остальные метрики (notes, ratings, titles, days, finished) — без изменений.

```js
function winterWindow(now){
  var start = new Date(2026,11,1).getTime();
  var end = new Date(2027,0,1).getTime();
  return {start:start, end:end, active: now>=start && now<end, upcoming: now<start};
}

function winterProgress(list, log, earned, now){
  var w = winterWindow(now),
      notes=new Set(), ratingsSet=new Set(), titles=new Set(),
      magic=new Set(), days=new Set(), finished=new Set();
  function inside(ts){ return Number.isFinite(ts) && ts>=w.start && ts<w.end && ts<=now; }
  function day(ts){ var d=new Date(ts); days.add(d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate()); }
  list.forEach(function(m){
    journal(m.journal).forEach(function(e){
      if(!inside(e.ts)) return;
      var key = JSON.stringify([m.id, e.chapter]);
      if(e.text.trim()) notes.add(key);
      if(e.rating) ratingsSet.add(key);
      day(e.ts);
    });
    var dates = (m.ratingHistory||[]).map(function(r){return r.ts;})
      .concat(m.rated ? [m.lastRatedAt] : []).filter(inside);
    if(dates.length){ titles.add(m.id); dates.forEach(day);
      if((m.genres||[]).some(function(g){return ['Фэнтези','Сказка','Приключения','Романтика','Fantasy','Fairy Tale','Adventure','Romance'].includes(g);})) magic.add(m.id);
    }
    if(inside(m.completedAt)){ finished.add(m.id); day(m.completedAt); }
  });
  (log||[]).forEach(function(e){
    if(e.type==='status' && e.extra && e.extra.status==='done' && e.manhwaId && inside(e.ts)){
      finished.add(e.manhwaId); day(e.ts);
    }
  });
  return {notes:notes.size, ratings:ratingsSet.size, titles:titles.size, magic:magic.size,
          days:days.size, finished:finished.size,
          complete: winterQuests.slice(0,6).filter(function(q){return !!earned[q.id];}).length};
}
```

---

## 5. Эксклюзивные украшения (11 штук)

### Квестовые (7)

| ID | Вид | Название | Иконка | Изображение | Описание |
|---|---|---|---|---|---|
| `badge-w26-snowflake` | badge | Снежинка | ❄ | assets/shop/winter-snowflake.svg | Награда ивента «Зимняя сказка · 2026». Остаётся навсегда. |
| `frame-w26-frost` | frame | Ледяной ореол | ❄ | — | Награда ивента «Зимняя сказка · 2026». Остаётся навсегда. |
| `theme-w26-winter` | theme | Зимний вечер | ☾ | assets/shop/winter-valley.svg | Награда ивента «Зимняя сказка · 2026». Остаётся навсегда. |
| `badge-w26-star` | badge | Рождественская звезда | ⭐ | assets/shop/winter-star.svg | Награда ивента «Зимняя сказка · 2026». Остаётся навсегда. |
| `theme-w26-newyear` | theme | Новогодняя ночь | ✨ | assets/shop/winter-night.svg | Награда ивента «Зимняя сказка · 2026». Остаётся навсегда. |
| `frame-w26-garland` | frame | Сияние ёлки | 🎄 | — | Награда ивента «Зимняя сказка · 2026». Остаётся навсегда. |
| `badge-w26-keeper` | badge | Хранитель Зимы | ♛ | assets/shop/winter-keeper.svg | Награда ивента «Зимняя сказка · 2026». Остаётся навсегда. |

### Адвент (6)

| ID | Вид | Название | Иконка | Изображение | Описание |
|---|---|---|---|---|---|
| `badge-w26-advent-snow` | badge | Снежинка адвента | ❄ | assets/shop/winter-advent-snow.svg | Награда адвент-календаря «Зимняя сказка · 2026». |
| `frame-w26-advent-frost` | frame | Морозный узор | ❄ | — | Награда адвент-календаря «Зимняя сказка · 2026». |
| `theme-w26-advent-garland` | theme | Зимняя сказка | 🎄 | assets/shop/winter-advent-garland.svg | Награда адвент-календаря «Зимняя сказка · 2026». |
| `badge-w26-advent-star` | badge | Звезда желаний | ⭐ | assets/shop/winter-advent-star.svg | Награда адвент-календаря «Зимняя сказка · 2026». |
| `theme-w26-advent-night` | theme | Праздничная ночь | ✨ | assets/shop/winter-advent-night.svg | Награда адвент-календаря «Зимняя сказка · 2026». |
| `badge-w26-advent-crown` | badge | Корона года | ♛ | assets/shop/winter-advent-crown.svg | Награда адвент-календаря «Зимняя сказка · 2026». |

### Регистрация в `shopItems`

Аналогично Хэллоуину:

```js
winterQuests.forEach(function(q){
  var kind = q.reward.split('-')[0];
  var names = {
    'badge-w26-snowflake':'Снежинка',
    'frame-w26-frost':'Ледяной ореол',
    'theme-w26-winter':'Зимний вечер',
    'badge-w26-star':'Рождественская звезда',
    'theme-w26-newyear':'Новогодняя ночь',
    'frame-w26-garland':'Сияние ёлки',
    'badge-w26-keeper':'Хранитель Зимы'
  };
  shopItems.push({id:q.reward, kind:kind, name:names[q.reward], price:0, rarity:'exclusive',
    eventOnly:q.id, icon:q.icon,
    image: kind==='badge' ? 'assets/shop/winter-'+q.reward.split('-').pop()+'.svg' : undefined,
    desc:'Награда события «Зимняя сказка · 2026». Остаётся навсегда.'});
});

adventRewards.filter(function(r){return r.reward;}).forEach(function(r){
  var kind = r.reward.split('-')[0];
  var names = {
    'badge-w26-advent-snow':'Снежинка адвента',
    'frame-w26-advent-frost':'Морозный узор',
    'theme-w26-advent-garland':'Зимняя сказка',
    'badge-w26-advent-star':'Звезда желаний',
    'theme-w26-advent-night':'Праздничная ночь',
    'badge-w26-advent-crown':'Корона года'
  };
  shopItems.push({id:r.reward, kind:kind, name:names[r.reward], price:0, rarity:'exclusive',
    eventOnly:'advent_'+r.day, icon:'🎁',
    image: kind==='badge' ? 'assets/shop/'+r.reward+'.svg' : undefined,
    desc:'Награда адвент-календаря «Зимняя сказка · 2026». Остаётся навсегда.'});
});
```

---

## 6. Интеграция в код

### 6.1 `features.js`

Добавить:

- `winterQuests` (массив 7 квестов).
- `winterWindow(now)`, `winterProgress(list, log, earned, now)`.
- `adventRewards` (массив 31 наград).
- Экспорт в `api`: `winterQuests, winterWindow, winterProgress, adventRewards`.
- `goalRewardXp` — добавить `winterQuests.reduce(...)` к сумме XP.
- Регистрация эксклюзивов в `shopItems`.

### 6.2 `app.js`

- `winterAppearance()` — аналог `halloweenAppearance()`, проверяет `uiSettings.appearance==='winter'`
  или авто-режим при активном окне.
- `loadUiSettings()` — добавить `'winter'` в список допустимых значений appearance.
- `renderAppearanceSettings()` — добавить опцию «Зимняя сказка».
- `renderWinter()` — страница ивента: hero, прогресс, адвент-сетка, квесты, превью, кнопка гардероба.
- Навигация journey: добавить секцию `'newyear'` (или `'winter'`) с меткой «Ивент».
- `renderJourney()` — рендерить `renderWinter()` при активной секции.
- Обработчики: `[data-winter-preview]`, `[data-winter-go]`, `#winter-wardrobe`, открытие ячеек адвента `[data-advent-day]`.
- `checkAchievements()` — вызывать при просмотре секции ивента.

### 6.3 Достижения

В `app.js` (где формируются `ACHIEVEMENTS`):

```js
Features.winterQuests.forEach(function(q){
  ACHIEVEMENTS.push({id:q.id, name:q.name, desc:q.text,
    category:'Новый год 2026', icon:q.icon, xp:q.xp,
    check:function(){ return Features.winterWindow(Date.now()).active &&
      Features.winterProgress(state.manhwas, state.activityLog, state.unlockedAchievements, Date.now())[q.metric] >= q.target; }});
});
```

### 6.4 CSS

- Создать `winter.css` (аналог `halloween.css`) с классом `.mt-winter-site` на `<html>`.
- Добавить стили `.mt-winter*` в `design.css` (или в `winter.css`).
- Подключить `winter.css` в `index.html`.

### 6.5 Ассеты

Создать SVG в `assets/shop/`:
- `winter-valley.svg`, `winter-night.svg` — фоны превью.
- `winter-snowflake.svg`, `winter-star.svg`, `winter-keeper.svg` — бейджи квестов.
- `winter-advent-snow.svg`, `winter-advent-star.svg`, `winter-advent-garland.svg` — бейджи адвента.
- `winter-harvest`? не нужен.

---

## 7. UI-описание страницы ивента

### Структура `renderWinter()`

1. **Hero-блок** `.mt-winter-hero`:
   - Eyebrow: «СЕЗОННОЕ СОБЫТИЕ · 2026»
   - Заголовок: «Зимняя / сказка.»
   - Подзаголовок: «Зажги огоньки своей библиотеки. / У каждой истории есть своё чудо.»
   - Дата: «1 — 31 декабря · (идёт / скоро / завершено)»

2. **Прогресс** `.mt-winter-progress`:
   - «X / 7 наград в твоей коллекции»
   - Прогресс-бар (max 7)
   - «До 800 XP и 800 монет · 7 эксклюзивных украшений»

3. **Адвент-календарь** `.mt-winter-advent`:
   - Заголовок «Адвент-календарь»
   - Сетка 31 ячейка
   - Прогресс «X / 31 открыто»

4. **Интро** `.mt-winter-intro`:
   - «Собери свою зиму»
   - Пояснение: задания выполняются автоматически; награды выдаются один раз и остаются навсегда; применить можно в редакторе профиля.

5. **Превью тем** `.mt-winter-preview-tabs`:
   - Кнопки «Снежная долина» / «Новогодняя ночь»
   - Превью-блок с аватаром и бейджем

6. **Кнопка** «Мои украшения →» (`#winter-wardrobe`)

7. **Квесты** `.mt-winter-quests`:
   - 7 карточек (6 обычных + 1 финальная на всю ширину)
   - Каждая: иконка, название, описание, прогресс, награда, статус «получено»

8. **Правила** `.mt-winter-rules` (details/summary).

### Превью стилей

```js
var style = winterPreview==='valley'
  ? {theme:'theme-w26-valley', frame:'frame-w26-snow', badge:'badge-w26-snowflake'}
  : {theme:'theme-w26-night', frame:'frame-w26-star', badge:'badge-w26-keeper'};
```

---

## 8. Тесты

Создать `tests/browser-winter.cjs` по аналогии с `browser-halloween.cjs`:
- Фиксированное время 10 декабря 2026.
- Проверка: 7 квестов, 0 полученных.
- Открытие ячейки адвента.
- Превью переключается.
- Выполнение квестов → 7 полученных.
- Профиль: применение наград, перезагрузка.
- Истёкшее событие (1 января) → статус «завершено», награды сохранены.

---

## 9. Нейминг и совместимость

- Внутренний ключ секции journey: `'newyear'` (или `'winter'`). Рекомендуется `'winter'` для краткости,
  но для явности — `'newyear'`. Выбрать одно и использовать везде (навигация, localStorage, тесты).
- Класс на `<html>`: `mt-winter-site`.
- Файл стилей: `winter.css`.
- Не ломать существующий Хэллоуин: оба ивента могут сосуществовать (разные сезоны).

---

## 10. Чек-лист реализации

- [ ] `features.js`: `winterQuests`, `winterWindow`, `winterProgress`, `adventRewards`, экспорт, `goalRewardXp`, регистрация в `shopItems`.
- [ ] `app.js`: `winterAppearance`, `renderWinter`, навигация, обработчики, достижения.
- [ ] `design.css` / `winter.css`: стили ивента и сайта.
- [ ] `index.html`: подключение `winter.css`.
- [ ] Ассеты SVG в `assets/shop/`.
- [ ] `tests/browser-winter.cjs`.
- [ ] Проверка `npm test` / playwright.

---

*Документ создан как концепция. Реализация — следующий шаг.*
