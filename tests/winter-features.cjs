const assert = require('node:assert/strict');
const F = require('../features.js');
const dec10 = new Date(2026, 11, 10, 12).getTime();
assert.equal(F.winterQuests.length, 7);
assert.equal(F.adventRewards.length, 31);
assert.equal(F.winterWindow(new Date(2026, 10, 30).getTime()).upcoming, true);
assert.equal(F.winterWindow(dec10).active, true);
assert.equal(F.winterWindow(new Date(2027, 0, 1).getTime()).active, false);
assert.equal(F.winterWindow(new Date(2027, 0, 1).getTime()).upcoming, false);
const ts = d => new Date(2026, 11, d, 12).getTime();
const list = [
  {id:'a',rated:true,lastRatedAt:ts(3),ratingHistory:[{ts:ts(3)}],genres:['Фэнтези'],completedAt:ts(3),
   journal:[1,2,3].map(n=>({id:'a'+n,chapter:n,text:'Заметка',rating:8,ts:ts(n)}))},
  {id:'b',rated:true,lastRatedAt:ts(2),ratingHistory:[{ts:ts(2)}],genres:['Драма'],
   journal:[{id:'b1',chapter:1,text:'Заметка',rating:9,ts:ts(2)}]}
];
const progress = F.winterProgress(list,[{type:'status',manhwaId:'b',extra:{status:'done'},ts:ts(3)}],{},dec10);
assert.equal(progress.notes,4);
assert.equal(progress.ratings,4);
assert.equal(progress.titles,2);
assert.equal(progress.magic,1);
assert.equal(progress.days,3);
assert.equal(progress.finished,2);
assert.equal(progress.complete,0);
assert.equal(F.adventRewards[30].type,'finale');
assert.equal(F.winterFinalShopItems.length,10);
assert.equal(F.coinBalance(100,{},50),150);
console.log('PASS winter definitions, date window, progress metrics, advent, final shop and separate coins');
