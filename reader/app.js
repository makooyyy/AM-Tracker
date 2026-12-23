(function(){
  "use strict";
  var KEY="am-reader:library:v1";
  var STATUS={reading:"Читаю",planned:"В планах",completed:"Завершено",paused:"Отложено"};
  var SOURCE={senkuro:"Senkuro",remanga:"Remanga",other:"Другой"};
  var state={titles:[],page:"home"};
  var $=function(id){return document.getElementById(id);};
  function uid(){return "r_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,8);}
  function safeUrl(value){try{var u=new URL(value);if(u.protocol!=="https:"&&u.protocol!=="http:")return "";if(u.hostname==="senkuro.com"||u.hostname==="www.senkuro.com")u.hostname="senkuro.me";return u.href;}catch(e){return "";}}
  function load(){try{var raw=localStorage.getItem(KEY);var data=raw?JSON.parse(raw):[];state.titles=Array.isArray(data)?data.map(repair).filter(validTitle):[];}catch(e){state.titles=[];}}
  function repair(t){if(t){if(!STATUS[t.status])t.status="reading";if(!SOURCE[t.source])t.source="other";if(typeof t.url!=="string"||(t.url&&!safeUrl(t.url)))t.url="";}return t;}
  function validTitle(t){return t&&typeof t.id==="string"&&typeof t.name==="string"&&typeof t.url==="string"&&(t.url===""||safeUrl(t.url))&&STATUS[t.status]&&SOURCE[t.source];}
  function save(){try{localStorage.setItem(KEY,JSON.stringify(state.titles));return true;}catch(e){toast("Не удалось сохранить данные на устройстве.");return false;}}
  function toast(message){var el=$("toast");el.textContent=message;el.classList.add("show");clearTimeout(toast.timer);toast.timer=setTimeout(function(){el.classList.remove("show");},2600);}
  function escapeHtml(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
  function initials(name){return (String(name).trim().split(/\s+/).slice(0,2).map(function(x){return x[0]||"";}).join("")||"✧").toUpperCase();}
  function chapterText(t){return Number(t.chapter)>0?"Глава "+escapeHtml(t.chapter):"Ещё не начато";}
  function timeText(ts){if(!ts)return "Ещё не открывалось";return new Date(ts).toLocaleString("ru-RU",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"});}
  function cover(t){var image=safeUrl(t.cover||"");return '<div class="cover">'+(image?'<img loading="lazy" src="'+escapeHtml(image)+'" alt="" onerror="this.remove()">':'<span class="cover-letter">'+escapeHtml(initials(t.name))+'</span>')+'<span class="cover-badge">'+escapeHtml(SOURCE[t.source])+'</span></div>';}
  function card(t){var percent=t.status==="completed"?100:Math.min(100,Math.max(0,Number(t.chapter)||0)*2);return '<article class="title-card" data-id="'+escapeHtml(t.id)+'">'+cover(t)+'<div class="card-body"><div class="card-title">'+escapeHtml(t.name)+'</div><div class="card-meta"><span>'+escapeHtml(STATUS[t.status])+'</span><span>'+chapterText(t)+'</span></div><div class="progress-track"><div class="progress-fill" style="width:'+percent+'%"></div></div><div class="card-actions"><button class="mini-button open" data-action="open" data-id="'+escapeHtml(t.id)+'">Открыть ↗</button><button class="mini-button" data-action="progress" data-id="'+escapeHtml(t.id)+'" aria-label="Обновить прогресс">＋ Глава</button><button class="mini-button" data-action="edit" data-id="'+escapeHtml(t.id)+'" aria-label="Изменить">⋯</button></div></div></article>';}
  function render(){renderStats();renderContinue();renderLibrary();renderHistory();}
  function renderStats(){ $("stat-total").textContent=state.titles.length; $("stat-reading").textContent=state.titles.filter(function(t){return t.status==="reading";}).length; $("stat-completed").textContent=state.titles.filter(function(t){return t.status==="completed";}).length; $("stat-chapters").textContent=state.titles.reduce(function(n,t){return n+(Number(t.chapter)||0);},0).toLocaleString("ru-RU");}
  function renderContinue(){var list=state.titles.filter(function(t){return t.status==="reading";}).sort(function(a,b){return (b.updatedAt||0)-(a.updatedAt||0);}).slice(0,4);$("continue-grid").innerHTML=list.map(card).join("");if(!list.length)$("continue-grid").innerHTML='<div class="empty-state visible" style="grid-column:1/-1"><span>✧</span><h3>Начни свою первую историю</h3><p>Добавь тайтл и сохрани ссылку на оригинальный источник.</p><button class="button primary" data-action="add-title">Добавить тайтл</button></div>';}
  function renderLibrary(){var q=$("search-input").value.trim().toLowerCase(),status=$("status-filter").value,source=$("source-filter").value;var list=state.titles.filter(function(t){return (!q||t.name.toLowerCase().includes(q))&&(status==="all"||t.status===status)&&(source==="all"||t.source===source);}).sort(function(a,b){return (b.updatedAt||0)-(a.updatedAt||0);});$("library-grid").innerHTML=list.map(card).join("");$("library-empty").classList.toggle("visible",list.length===0);if(list.length===0){$("library-empty").querySelector("h3").textContent=state.titles.length?"Ничего не найдено":"Здесь пока тихо";$("library-empty").querySelector("p").textContent=state.titles.length?"Попробуй изменить поиск или фильтры.":"Добавь первый тайтл, чтобы собрать свою библиотеку.";$("library-empty").querySelector("button").hidden=state.titles.length>0;}}
  function renderHistory(){var list=state.titles.filter(function(t){return t.updatedAt;}).sort(function(a,b){return b.updatedAt-a.updatedAt;});$("history-list").innerHTML=list.map(function(t){return '<article class="history-row"><div class="history-cover">'+escapeHtml(initials(t.name))+'</div><div class="history-info"><strong>'+escapeHtml(t.name)+'</strong><small>'+escapeHtml(STATUS[t.status])+' · '+chapterText(t)+'</small></div><span class="history-time">'+escapeHtml(timeText(t.updatedAt))+'</span></article>';}).join("");$("history-empty").style.display=list.length?"none":"block";}
  function go(page){if(!["home","catalog","history","sources","sync"].includes(page))return;state.page=page;document.querySelectorAll(".page").forEach(function(el){el.classList.toggle("active",el.id==="page-"+page);});document.querySelectorAll("[data-page]").forEach(function(el){el.classList.toggle("active",el.dataset.page===page);});window.scrollTo({top:0,behavior:"smooth"});if(page==="catalog")renderLibrary();}
  function openDialog(t){$("title-form").reset();$("edit-id").value=t?t.id:"";$("delete-title-button").hidden=!t;$("dialog-title").textContent=t?"Изменить тайтл":"Добавить тайтл";$("title-name").value=t?t.name:"";$("title-source").value=t?t.source:"senkuro";$("title-status").value=t?t.status:"reading";$("title-url").value=t?t.url:"";$("title-cover").value=t?t.cover||"":"";$("title-chapter").value=t?t.chapter||0:0;$("title-dialog").showModal();}
  function saveForm(event){event.preventDefault();var id=$("edit-id").value,name=$("title-name").value.trim(),url=safeUrl($("title-url").value.trim()),coverUrl=$("title-cover").value.trim()?safeUrl($("title-cover").value.trim()):"";var old=state.titles.find(function(t){return t.id===id;});if(!name||(!url&&(!old||old.url||$("title-url").value.trim()))){toast("Проверь название и ссылку на оригинальную страницу.");return;}if($("title-cover").value.trim()&&!coverUrl){toast("Ссылка на обложку должна быть HTTP или HTTPS.");return;}var item={id:id||uid(),name:name,source:$("title-source").value,status:$("title-status").value,url:url,cover:coverUrl,chapter:Math.max(0,Number($("title-chapter").value)||0),createdAt:old?old.createdAt:Date.now(),updatedAt:Date.now()};if(old)state.titles=state.titles.map(function(t){return t.id===id?item:t;});else state.titles.push(item);save();$("title-dialog").close();render();toast(old?"Изменения сохранены":"Тайтл добавлен в библиотеку");}
  function updateChapter(id){var t=state.titles.find(function(x){return x.id===id;});if(!t)return;var value=prompt("Номер последней прочитанной главы:",String(t.chapter||0));if(value===null)return;var n=Number(value);if(!Number.isFinite(n)||n<0||n>100000){toast("Укажи корректный номер главы.");return;}t.chapter=n;t.updatedAt=Date.now();if(t.status==="planned")t.status="reading";save();render();toast("Прогресс обновлён");}
  function openSource(id){var t=state.titles.find(function(x){return x.id===id;});if(!t)return;var url=safeUrl(t.url);if(!url){toast("Ссылка недействительна.");return;}t.updatedAt=Date.now();save();render();var a=document.createElement("a");a.href=url;a.target="_blank";a.rel="noopener noreferrer";a.click();}
  function deleteCurrentTitle(){var id=$("edit-id").value;if(!id)return;var t=state.titles.find(function(x){return x.id===id;});if(!t||!confirm("Удалить «"+t.name+"» из библиотеки AM - Reader?"))return;state.titles=state.titles.filter(function(x){return x.id!==id;});save();$("title-dialog").close();render();toast("Тайтл удалён из библиотеки");}
  function handleAction(button){var action=button.dataset.action,id=button.dataset.id;if(action==="open"){var o=state.titles.find(function(x){return x.id===id;});if(o&&!o.url){window.open(o.source==="remanga"?"https://remanga.org/":"https://senkuro.me/","_blank","noopener");return;}}if(action==="add-title")openDialog(null);if(action==="edit"){var t=state.titles.find(function(x){return x.id===id;});if(t)openDialog(t);}if(action==="progress")updateChapter(id);if(action==="open")openSource(id);}
  function exportData(){var payload={format:"am-reader-backup",version:1,exportedAt:new Date().toISOString(),titles:state.titles};var blob=new Blob([JSON.stringify(payload,null,2)],{type:"application/json"});var url=URL.createObjectURL(blob);var a=document.createElement("a");a.href=url;a.download="am-reader-backup.json";a.click();setTimeout(function(){URL.revokeObjectURL(url);},30000);toast("Резервная копия подготовлена");}
  function importData(file){if(!file)return;var reader=new FileReader();reader.onload=function(){try{var data=JSON.parse(reader.result);if(!data||data.format!=="am-reader-backup"||!Array.isArray(data.titles))throw new Error("format");var incoming=data.titles.filter(validTitle);if(incoming.length!==data.titles.length)throw new Error("records");if(!confirm("Заменить текущую библиотеку импортированными данными?"))return;state.titles=incoming;save();render();toast("Библиотека импортирована");}catch(e){toast("Не удалось импортировать этот файл AM - Reader.");}};reader.readAsText(file);}

  // Читает библиотеку AM-Tracker напрямую: у них общий домен. В трекер отсюда ничего не пишется.
  function readTracker(){
    var KEY_T="manhwa-tracker:data:v1";
    function local(){try{return JSON.parse(localStorage.getItem(KEY_T)||"[]");}catch(e){return [];}}
    return new Promise(function(resolve,reject){
      var req=indexedDB.open("manhwa-tracker-db");
      req.onupgradeneeded=function(){req.transaction.abort();};
      req.onerror=function(){resolve(local());};
      req.onsuccess=function(){
        var db=req.result;
        try{var get=db.transaction("kv").objectStore("kv").get(KEY_T);
          get.onsuccess=function(){db.close();resolve(get.result||local());};
          get.onerror=function(){db.close();reject(get.error);};
        }catch(e){db.close();resolve(local());}
      };
    });
  }
  function connectTracker(){
    var status=$("tracker-connect-status");
    readTracker().then(function(list){
      var added=0,updated=0;
      function norm(v){return String(v||"").trim().toLocaleLowerCase().replace(/\s+/g," ");}
      (Array.isArray(list)?list:[]).forEach(function(m){
        var name=String(m&&m.title||"").trim();if(!name)return;
        var chapter=Number(m.reading&&m.reading.chapter)||0;
        var t=state.titles.find(function(x){return norm(x.name)===norm(name);});
        if(!t){state.titles.push({id:uid(),name:name,url:"",source:"other",cover:safeUrl(m.coverUrl||""),chapter:chapter,
          status:m.status==="done"?"completed":m.status==="plan"?"planned":m.status==="dropped"?"paused":"reading",updatedAt:m.updatedAt||Date.now()});added++;return;}
        if(chapter>(Number(t.chapter)||0)){t.chapter=chapter;updated++;}
        if(!t.cover)t.cover=safeUrl(m.coverUrl||"");
      });
      if(!save())return;
      render();
      status.textContent=list.length?"Добавлено: "+added+". Обновлён прогресс: "+updated+".":"В AM-Tracker на этом устройстве пока нет тайтлов.";
      toast("Перенос завершён");
    }).catch(function(){status.textContent="Не удалось прочитать библиотеку AM-Tracker.";});
  }

  function showAccount(){
    var K="manhwa-tracker:profile:v1";
    function show(p){var n=p&&typeof p.n==="string"&&p.n.trim();if(n){$("account-name").textContent=n;$("account-face").textContent=initials(n);}}
    try{show(JSON.parse(localStorage.getItem(K)||"null"));}catch(e){}
    var req=indexedDB.open("manhwa-tracker-db");
    req.onupgradeneeded=function(){req.transaction.abort();};
    req.onsuccess=function(){var db=req.result;try{var g=db.transaction("kv").objectStore("kv").get(K);g.onsuccess=function(){show(g.result);db.close();};}catch(e){db.close();}};
  }
  showAccount();
  document.addEventListener("click",function(event){var page=event.target.closest("[data-page]");if(page){go(page.dataset.page);return;}var action=event.target.closest("[data-action]");if(action){handleAction(action);return;}if(event.target.closest("[data-close-dialog]"))$("title-dialog").close();});
  $("title-form").addEventListener("submit",saveForm);$("delete-title-button").addEventListener("click",deleteCurrentTitle);$("search-input").addEventListener("input",renderLibrary);$("status-filter").addEventListener("change",renderLibrary);$("source-filter").addEventListener("change",renderLibrary);$("export-button").addEventListener("click",exportData);$("connect-tracker-button").addEventListener("click",connectTracker);$("import-file").addEventListener("change",function(e){importData(e.target.files&&e.target.files[0]);e.target.value="";});
  $("title-dialog").addEventListener("click",function(e){if(e.target===$("title-dialog"))$("title-dialog").close();});
  load();render();go("home");if("serviceWorker" in navigator){window.addEventListener("load",function(){navigator.serviceWorker.register("./service-worker.js").catch(function(){/* PWA is optional; the reader still works online. */});});}
})();