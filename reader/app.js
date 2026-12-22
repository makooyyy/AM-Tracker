(function(){
  "use strict";
  var KEY="am-reader:library:v1";
  var STATUS={reading:"Читаю",planned:"В планах",completed:"Завершено",paused:"Отложено"};
  var SOURCE={senkuro:"Senkuro",remanga:"Remanga",other:"Другой"};
  var state={titles:[],page:"home"};
  var $=function(id){return document.getElementById(id);};
  function uid(){return "r_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,8);}
  function safeUrl(value){try{var u=new URL(value);if(u.protocol!=="https:"&&u.protocol!=="http:")return "";if(u.hostname==="senkuro.com"||u.hostname==="www.senkuro.com")u.hostname="senkuro.me";return u.href;}catch(e){return "";}}
  function load(){try{var raw=localStorage.getItem(KEY);var data=raw?JSON.parse(raw):[];state.titles=Array.isArray(data)?data.filter(validTitle):[];}catch(e){state.titles=[];}}
  function validTitle(t){return t&&typeof t.id==="string"&&typeof t.name==="string"&&typeof t.url==="string"&&safeUrl(t.url)&&STATUS[t.status]&&SOURCE[t.source];}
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
  function saveForm(event){event.preventDefault();var id=$("edit-id").value,name=$("title-name").value.trim(),url=safeUrl($("title-url").value.trim()),coverUrl=$("title-cover").value.trim()?safeUrl($("title-cover").value.trim()):"";if(!name||!url){toast("Проверь название и ссылку на оригинальную страницу.");return;}if($("title-cover").value.trim()&&!coverUrl){toast("Ссылка на обложку должна быть HTTP или HTTPS.");return;}var old=state.titles.find(function(t){return t.id===id;});var item={id:id||uid(),name:name,source:$("title-source").value,status:$("title-status").value,url:url,cover:coverUrl,chapter:Math.max(0,Number($("title-chapter").value)||0),createdAt:old?old.createdAt:Date.now(),updatedAt:Date.now()};if(old)state.titles=state.titles.map(function(t){return t.id===id?item:t;});else state.titles.push(item);save();$("title-dialog").close();render();toast(old?"Изменения сохранены":"Тайтл добавлен в библиотеку");}
  function updateChapter(id){var t=state.titles.find(function(x){return x.id===id;});if(!t)return;var value=prompt("Номер последней прочитанной главы:",String(t.chapter||0));if(value===null)return;var n=Number(value);if(!Number.isFinite(n)||n<0||n>100000){toast("Укажи корректный номер главы.");return;}t.chapter=n;t.updatedAt=Date.now();if(t.status==="planned")t.status="reading";save();render();if(t.trackerId&&trackerChannel)trackerChannel.postMessage({type:"update-progress",trackerId:t.trackerId,chapter:n,requestId:"progress-"+Date.now()});toast("Прогресс обновлён");}
  function openSource(id){var t=state.titles.find(function(x){return x.id===id;});if(!t)return;var url=safeUrl(t.url);if(!url){toast("Ссылка недействительна.");return;}t.updatedAt=Date.now();save();render();var a=document.createElement("a");a.href=url;a.target="_blank";a.rel="noopener noreferrer";a.click();}
  function deleteCurrentTitle(){var id=$("edit-id").value;if(!id)return;var t=state.titles.find(function(x){return x.id===id;});if(!t||!confirm("Удалить «"+t.name+"» из библиотеки AM - Reader?"))return;state.titles=state.titles.filter(function(x){return x.id!==id;});save();$("title-dialog").close();render();toast("Тайтл удалён из библиотеки");}\n  function handleAction(button){var action=button.dataset.action,id=button.dataset.id;if(action==="add-title")openDialog(null);if(action==="edit"){var t=state.titles.find(function(x){return x.id===id;});if(t)openDialog(t);}if(action==="progress")updateChapter(id);if(action==="open")openSource(id);}
  function exportData(){var payload={format:"am-reader-backup",version:1,exportedAt:new Date().toISOString(),titles:state.titles};var blob=new Blob([JSON.stringify(payload,null,2)],{type:"application/json"});var url=URL.createObjectURL(blob);var a=document.createElement("a");a.href=url;a.download="am-reader-backup.json";a.click();URL.revokeObjectURL(url);toast("Резервная копия подготовлена");}
  function importData(file){if(!file)return;var reader=new FileReader();reader.onload=function(){try{var data=JSON.parse(reader.result);if(!data||data.format!=="am-reader-backup"||!Array.isArray(data.titles))throw new Error("format");var incoming=data.titles.filter(validTitle);if(incoming.length!==data.titles.length)throw new Error("records");if(!confirm("Заменить текущую библиотеку импортированными данными?"))return;state.titles=incoming;save();render();toast("Библиотека импортирована");}catch(e){toast("Не удалось импортировать этот файл AM - Reader.");}};reader.readAsText(file);}

  var trackerChannel=null,trackerRequestId=0;
  function connectTracker(){
    if(!("BroadcastChannel" in window)){toast("Этот браузер не поддерживает подключение к AM-Tracker.");return;}
    if(!trackerChannel){
      trackerChannel=new BroadcastChannel("am-tracker-reader-v1");
      trackerChannel.onmessage=function(event){
        var msg=event.data||{};if(msg.type==="progress-changed"){
          var changed=Array.isArray(msg.titles)?msg.titles:[];
          changed.forEach(function(item){
            var linked=state.titles.find(function(title){return String(title.trackerId||"")===String(item.id);});
            if(linked&&Number(item.chapter)>Number(linked.chapter||0)){linked.chapter=Number(item.chapter);linked.updatedAt=Date.now();}
          });
          save();render();return;
        }
        if(msg.type!=="library"||msg.requestId!==trackerRequestId)return;
        var list=Array.isArray(msg.titles)?msg.titles:[],linked=0,updated=0;
        function norm(value){return String(value||"").trim().toLocaleLowerCase().replace(/\s+/g," ");}
        state.titles.forEach(function(title){
          var matches=list.filter(function(item){return norm(item.title)===norm(title.name);});
          if(matches.length!==1)return;
          title.trackerId=String(matches[0].id);linked++;
          var remote=Math.max(0,Number(matches[0].chapter)||0);
          if(remote>(Number(title.chapter)||0)){title.chapter=remote;title.updatedAt=Date.now();updated++;}
        });
        save();render();
        $("tracker-connect-status").textContent="Связано тайтлов: "+linked+". Обновлено отметок прогресса: "+updated+". Для синхронизации обе вкладки должны быть открыты в одном браузере.";
        toast("Связь с AM-Tracker выполнена");
      };
    }
    trackerRequestId++;$("tracker-connect-status").textContent="Ищем открытую вкладку AM-Tracker…";
    trackerChannel.postMessage({type:"get-library",requestId:trackerRequestId});
    window.setTimeout(function(){if($("tracker-connect-status").textContent==="Ищем открытую вкладку AM-Tracker…")$("tracker-connect-status").textContent="Ответ не получен. Открой AM-Tracker в другой вкладке этого же браузера и повтори подключение.";},1800);
  }

  document.addEventListener("click",function(event){var page=event.target.closest("[data-page]");if(page){go(page.dataset.page);return;}var action=event.target.closest("[data-action]");if(action){handleAction(action);return;}if(event.target.closest("[data-close-dialog]"))$("title-dialog").close();});
  $("title-form").addEventListener("submit",saveForm);$("delete-title-button").addEventListener("click",deleteCurrentTitle);$("search-input").addEventListener("input",renderLibrary);$("status-filter").addEventListener("change",renderLibrary);$("source-filter").addEventListener("change",renderLibrary);$("export-button").addEventListener("click",exportData);$("connect-tracker-button").addEventListener("click",connectTracker);$("import-file").addEventListener("change",function(e){importData(e.target.files&&e.target.files[0]);e.target.value="";});
  $("title-dialog").addEventListener("click",function(e){if(e.target===$("title-dialog"))$("title-dialog").close();});
  load();render();go("home");if("serviceWorker" in navigator){window.addEventListener("load",function(){navigator.serviceWorker.register("./service-worker.js").catch(function(){/* PWA is optional; the reader still works online. */});});}
})();