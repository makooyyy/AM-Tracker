(function(){
  "use strict";
  var KEY="am-reader:library:v1";
  var STATUS={reading:"Читаю",planned:"В планах",completed:"Завершено",paused:"Отложено"};
  var SOURCE={senkuro:"Senkuro",remanga:"Remanga",other:"Другой"};
  var state={titles:[],page:"home"};
  var NOTIFICATION_KEY="am-reader:notifications:v1";
  var notifications=[];
  var browserNotificationsEnabled=false;
  var cloudSync=null;
  var trackerChannel=null;
  var trackerRequests={};
  var trackerRequestSeq=0;
  var TRACKER_BRIDGE_REQUEST_KEY="am-reader:bridge:request:v1";
  var TRACKER_BRIDGE_RESPONSE_KEY="am-reader:bridge:response:v1";
  var TRACKER_BRIDGE_PROGRESS_KEY="am-reader:bridge:progress:v1";
  var $=function(id){return document.getElementById(id);};
  function uid(){return "r_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,8);}
  function safeUrl(value){try{var u=new URL(value);if(u.protocol!=="https:"&&u.protocol!=="http:")return "";if(u.hostname==="senkuro.com"||u.hostname==="www.senkuro.com")u.hostname="senkuro.me";return u.href;}catch(e){return "";}}
  function load(){try{var raw=localStorage.getItem(KEY);var data=raw?JSON.parse(raw):[];state.titles=Array.isArray(data)?data.map(repair).filter(validTitle):[];}catch(e){state.titles=[];}}
  function repair(t){if(t){if(!STATUS[t.status])t.status="reading";if(!SOURCE[t.source])t.source="other";if(typeof t.url!=="string"||(t.url&&!safeUrl(t.url)))t.url="";if(typeof t.trackerId!=="string")t.trackerId="";}return t;}
  function validTitle(t){return t&&typeof t.id==="string"&&typeof t.name==="string"&&typeof t.url==="string"&&(t.url===""||safeUrl(t.url))&&STATUS[t.status]&&SOURCE[t.source];}
  function save(){try{localStorage.setItem(KEY,JSON.stringify(state.titles));if(cloudSync)cloudSync.notifyLocalChange();return true;}catch(e){toast("Не удалось сохранить данные на устройстве.");return false;}}
  function toast(message){var el=$("toast");el.textContent=message;el.classList.add("show");clearTimeout(toast.timer);toast.timer=setTimeout(function(){el.classList.remove("show");},2600);}
  function loadNotifications(){try{var raw=localStorage.getItem(NOTIFICATION_KEY),data=raw?JSON.parse(raw):[];notifications=Array.isArray(data)?data.filter(function(n){return n&&typeof n.id==="string"&&typeof n.title==="string"&&typeof n.message==="string";}).slice(0,80):[];browserNotificationsEnabled=localStorage.getItem(NOTIFICATION_KEY+":browser")==="1"&&("Notification" in window)&&Notification.permission==="granted";}catch(e){notifications=[];browserNotificationsEnabled=false;}}
  function persistNotifications(){try{localStorage.setItem(NOTIFICATION_KEY,JSON.stringify(notifications.slice(0,80)));if(cloudSync)cloudSync.notifyLocalChange();}catch(e){}}
  function renderNotifications(){var list=$("notification-list"),count=$("notification-count"),empty=$("notification-empty"),button=$("notification-toggle"),browser=$("browser-notifications-button");if(!list)return;var unread=notifications.filter(function(n){return !n.read;}).length;count.textContent=unread>99?"99+":String(unread);count.hidden=unread===0;button.setAttribute("aria-label",unread?"Уведомления, непрочитанных: "+unread:"Уведомления");list.innerHTML=notifications.slice(0,30).map(function(n){return '<article class="notification-item '+(n.read?"read":"unread")+'"><span class="notification-mark '+escapeHtml(n.type||"info")+'"></span><div class="notification-copy"><strong>'+escapeHtml(n.title)+'</strong><p>'+escapeHtml(n.message)+'</p><time>'+escapeHtml(timeText(n.createdAt))+'</time></div></article>';}).join("");empty.hidden=notifications.length>0;browser.textContent=browserNotificationsEnabled?"Системные уведомления включены":"Включить уведомления браузера";}
  function notify(title,message,type){var item={id:uid(),title:String(title||"AM - Reader"),message:String(message||""),type:type||"info",createdAt:Date.now(),read:false};notifications.unshift(item);notifications=notifications.slice(0,80);persistNotifications();renderNotifications();toast(item.title+" · "+item.message);if(browserNotificationsEnabled&&("Notification" in window)&&Notification.permission==="granted"){try{new Notification(item.title,{body:item.message,tag:"am-reader-"+item.type});}catch(e){}}}
  function openNotifications(){var panel=$("notification-panel"),button=$("notification-toggle"),open=panel.hidden;panel.hidden=!open;button.setAttribute("aria-expanded",String(open));if(open){notifications.forEach(function(n){n.read=true;n.updatedAt=Date.now();});persistNotifications();renderNotifications();}}
  function toggleBrowserNotifications(){if(!("Notification" in window)){notify("Уведомления недоступны","Этот браузер не поддерживает системные уведомления.","warning");return;}if(browserNotificationsEnabled){browserNotificationsEnabled=false;localStorage.removeItem(NOTIFICATION_KEY+":browser");renderNotifications();notify("Системные уведомления выключены","Уведомления останутся доступны внутри AM - Reader.");return;}Notification.requestPermission().then(function(permission){browserNotificationsEnabled=permission==="granted";if(browserNotificationsEnabled)localStorage.setItem(NOTIFICATION_KEY+":browser","1");else localStorage.removeItem(NOTIFICATION_KEY+":browser");renderNotifications();notify(browserNotificationsEnabled?"Системные уведомления включены":"Разрешение не получено",browserNotificationsEnabled?"Важные события Reader смогут появляться в уведомлениях устройства.":"Можно просматривать события во встроенном центре уведомлений.","info");}).catch(function(){notify("Не удалось включить уведомления","Проверь разрешения браузера.","warning");});}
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
  function saveForm(event){event.preventDefault();var id=$("edit-id").value,name=$("title-name").value.trim(),url=safeUrl($("title-url").value.trim()),coverUrl=$("title-cover").value.trim()?safeUrl($("title-cover").value.trim()):"";var old=state.titles.find(function(t){return t.id===id;});if(!name||(!url&&(!old||old.url||$("title-url").value.trim()))){notify("Не удалось сохранить тайтл","Проверь название и ссылку на оригинальную страницу.","warning");return;}if($("title-cover").value.trim()&&!coverUrl){notify("Некорректная обложка","Ссылка на обложку должна быть HTTP или HTTPS.","warning");return;}var item={id:id||uid(),trackerId:old?old.trackerId||"":"",name:name,source:$("title-source").value,status:$("title-status").value,url:url,cover:coverUrl,chapter:Math.max(0,Number($("title-chapter").value)||0),createdAt:old?old.createdAt:Date.now(),updatedAt:Date.now()};if(old)state.titles=state.titles.map(function(t){return t.id===id?item:t;});else state.titles.push(item);if(!save())return;$("title-dialog").close();render();notify(old?"Тайтл обновлён":"Добавлено в библиотеку «"+name+"»",old?"Изменения сохранены.":"Тайтл успешно добавлен в AM - Reader.","success");}
  function updateChapter(id){var t=state.titles.find(function(x){return x.id===id;});if(!t)return;var value=prompt("Номер последней прочитанной главы:",String(t.chapter||0));if(value===null)return;var n=Number(value);if(!Number.isFinite(n)||n<0||n>100000){toast("Укажи корректный номер главы.");return;}t.chapter=n;t.updatedAt=Date.now();if(t.status==="planned")t.status="reading";if(!save())return;render();sendProgressToTracker(t);notify("Прогресс обновлён","«"+t.name+"» — глава "+n+".","success");}
  function openSource(id){var t=state.titles.find(function(x){return x.id===id;});if(!t)return;var url=safeUrl(t.url);if(!url){toast("Ссылка недействительна.");return;}t.updatedAt=Date.now();if(!save())return;render();notify("Открываем "+SOURCE[t.source],"Переход к «"+t.name+"» на исходном сайте.","info");var a=document.createElement("a");a.href=url;a.target="_blank";a.rel="noopener noreferrer";a.click();}
  function deleteCurrentTitle(){var id=$("edit-id").value;if(!id)return;var t=state.titles.find(function(x){return x.id===id;});if(!t||!confirm("Удалить «"+t.name+"» из библиотеки AM - Reader?"))return;state.titles=state.titles.filter(function(x){return x.id!==id;});if(!save())return;$("title-dialog").close();render();notify("Тайтл удалён","«"+t.name+"» удалён из библиотеки Reader.","info");}
  function handleAction(button){var action=button.dataset.action,id=button.dataset.id;if(action==="open"){var o=state.titles.find(function(x){return x.id===id;});if(o&&!o.url){window.open(o.source==="remanga"?"https://remanga.org/":"https://senkuro.me/","_blank","noopener");return;}}if(action==="add-title")openDialog(null);if(action==="edit"){var t=state.titles.find(function(x){return x.id===id;});if(t)openDialog(t);}if(action==="progress")updateChapter(id);if(action==="open")openSource(id);}
  function exportData(){
    var payload={
      format:"am-reader-backup",
      version:2,
      exportedAt:new Date().toISOString(),
      titles:state.titles,
      notifications:notifications,
      browserNotificationsEnabled:browserNotificationsEnabled
    };
    var date=new Date().toISOString().slice(0,10);
    var blob=new Blob([JSON.stringify(payload,null,2)],{type:"application/json"});
    var url=URL.createObjectURL(blob),a=document.createElement("a");
    a.href=url;a.download="am-reader-backup-"+date+".json";a.click();
    setTimeout(function(){URL.revokeObjectURL(url);},30000);
    notify("Экспорт готов","Резервная копия Reader подготовлена: "+state.titles.length+" тайтлов и "+notifications.length+" уведомлений.","success");
  }
  function importData(file){
    if(!file)return;
    var fileReader=new FileReader();
    fileReader.onload=function(){
      try{
        var data=JSON.parse(fileReader.result);
        if(!data||data.format!=="am-reader-backup"||!Array.isArray(data.titles)||(data.version!==1&&data.version!==2))throw new Error("format");
        var incoming=data.titles.filter(validTitle);
        if(incoming.length!==data.titles.length)throw new Error("records");
        var incomingNotifications=notifications.slice();
        if(data.version>=2){
          if(!Array.isArray(data.notifications))throw new Error("notifications");
          incomingNotifications=data.notifications.filter(function(n){
            return n&&typeof n.id==="string"&&typeof n.title==="string"&&typeof n.message==="string"&&
              (n.createdAt===undefined||Number.isFinite(Number(n.createdAt)))&&
              (n.read===undefined||typeof n.read==="boolean");
          });
          if(incomingNotifications.length!==data.notifications.length)throw new Error("notification-records");
          incomingNotifications=incomingNotifications.slice(0,80);
        }
        var replaceBrowserSetting=data.version>=2&&typeof data.browserNotificationsEnabled==="boolean";
        var browserSetting=replaceBrowserSetting?data.browserNotificationsEnabled:browserNotificationsEnabled;
        var countMessage="Заменить текущие данные Reader? Тайтлы: "+incoming.length+". Уведомления: "+incomingNotifications.length+".";
        if(!confirm(countMessage))return;
        var oldTitles=localStorage.getItem(KEY),oldNotifications=localStorage.getItem(NOTIFICATION_KEY),oldBrowser=localStorage.getItem(NOTIFICATION_KEY+":browser");
        try{
          localStorage.setItem(KEY,JSON.stringify(incoming));
          localStorage.setItem(NOTIFICATION_KEY,JSON.stringify(incomingNotifications));
          if(replaceBrowserSetting){
            if(browserSetting&&("Notification" in window)&&Notification.permission==="granted")localStorage.setItem(NOTIFICATION_KEY+":browser","1");
            else localStorage.removeItem(NOTIFICATION_KEY+":browser");
          }
        }catch(storageError){
          try{if(oldTitles===null)localStorage.removeItem(KEY);else localStorage.setItem(KEY,oldTitles);}catch(ignoreTitles){}
          try{if(oldNotifications===null)localStorage.removeItem(NOTIFICATION_KEY);else localStorage.setItem(NOTIFICATION_KEY,oldNotifications);}catch(ignoreNotifications){}
          try{if(oldBrowser===null)localStorage.removeItem(NOTIFICATION_KEY+":browser");else localStorage.setItem(NOTIFICATION_KEY+":browser",oldBrowser);}catch(ignoreBrowser){}
          throw storageError;
        }
        state.titles=incoming;
        notifications=incomingNotifications;
        browserNotificationsEnabled=browserSetting&&("Notification" in window)&&Notification.permission==="granted";
        if(cloudSync)cloudSync.notifyLocalChange();
        render();renderNotifications();
        notify("Резервная копия восстановлена","Загружено тайтлов: "+incoming.length+", уведомлений: "+incomingNotifications.length+".","success");
      }catch(e){notify("Ошибка импорта","Файл не изменён: резервная копия не прошла проверку или не удалось сохранить данные.","error");}
    };
    fileReader.readAsText(file);
  }

  // Двусторонняя связь с AM-Tracker через BroadcastChannel на одном origin.
  function setTrackerStatus(message){var el=$("tracker-connect-status");if(el)el.textContent=message;}
  function ensureTrackerChannel(){
    if(trackerChannel)return trackerChannel;
    if(!("BroadcastChannel" in window))throw new Error("Этот браузер не поддерживает связь между вкладками.");
    trackerChannel=new BroadcastChannel("am-tracker-reader-v1");
    trackerChannel.onmessage=function(event){handleTrackerMessage(event.data||{});};
    return trackerChannel;
  }
  function handleTrackerMessage(msg){
    if(msg.type==="library"||msg.type==="progress-result"){
      var pending=trackerRequests[msg.requestId];
      if(pending){delete trackerRequests[msg.requestId];clearTimeout(pending.timer);pending.resolve(msg);}
      return;
    }
    if(msg.type==="progress-changed"&&Array.isArray(msg.titles)){
      var changed=false;
      msg.titles.forEach(function(remote){
        var t=state.titles.find(function(item){return item.trackerId&&item.trackerId===String(remote.id);});
        var chapter=Number(remote.chapter);
        if(t&&Number.isFinite(chapter)&&chapter>=0&&chapter!==Number(t.chapter)){
          t.chapter=chapter;t.updatedAt=Date.now();changed=true;
        }
      });
      if(changed){save();render();setTrackerStatus("Прогресс обновлён из AM-Tracker.");notify("Получен прогресс из AM-Tracker","Изменения глав обновлены в Reader.","success");}
    }
  }
  window.addEventListener("storage",function(event){
    if(!event.newValue)return;
    if(event.key===TRACKER_BRIDGE_RESPONSE_KEY||event.key===TRACKER_BRIDGE_PROGRESS_KEY){
      try{handleTrackerMessage(JSON.parse(event.newValue));}catch(e){}
    }
  });
  function trackerRequest(type,payload){
    var channel;
    try{channel=ensureTrackerChannel();}catch(error){return Promise.reject(error);}
    var requestId="reader_"+(++trackerRequestSeq)+"_"+Date.now();
    return new Promise(function(resolve,reject){
      var timer=setTimeout(function(){delete trackerRequests[requestId];reject(new Error("AM-Tracker не ответил за 12 секунд. Проверь, что обе вкладки открыты в одном браузере и Tracker уже полностью загрузился."));},12000);
      trackerRequests[requestId]={resolve:resolve,timer:timer};
      var message=Object.assign({type:type,requestId:requestId},payload||{});
      try{channel.postMessage(message);}catch(e){}
      try{localStorage.setItem(TRACKER_BRIDGE_REQUEST_KEY,JSON.stringify(Object.assign({},message,{nonce:Date.now()+"_"+Math.random().toString(36).slice(2)})));}catch(e){}
    });
  }
  function connectTracker(){
    var button=$("connect-tracker-button");
    if(button)button.disabled=true;
    setTrackerStatus("Подключаемся к AM-Tracker…");
    trackerRequest("get-library").then(function(response){
      if(!Array.isArray(response.titles))throw new Error("AM-Tracker вернул некорректную библиотеку.");
      var remote=response.titles,added=0,updated=0,linked=0;
      function norm(value){return String(value||"").trim().toLocaleLowerCase().replace(/\s+/g," ");}
      var counts={};
      remote.forEach(function(item){var key=norm(item.title);counts[key]=(counts[key]||0)+1;});
      remote.forEach(function(item){
        var name=String(item.title||"").trim(),trackerId=String(item.id||"");
        if(!name||!trackerId)return;
        var matches=state.titles.filter(function(t){return norm(t.name)===norm(name);});
        if(matches.length>1||counts[norm(name)]>1)return;
        var t=matches[0],chapter=Number(item.chapter)||0;
        if(!t){
          state.titles.push({id:uid(),trackerId:trackerId,name:name,url:"",source:"other",cover:safeUrl(item.cover||""),chapter:chapter,
            status:item.status==="done"?"completed":item.status==="plan"?"planned":item.status==="dropped"?"paused":"reading",createdAt:Date.now(),updatedAt:Date.now()});
          added++;return;
        }
        if(t.trackerId&&t.trackerId!==trackerId)return;
        if(!t.trackerId){t.trackerId=trackerId;linked++;}
        if(chapter>Number(t.chapter||0)){t.chapter=chapter;updated++;}
        else if(Number(t.chapter||0)>chapter){sendProgressToTracker(t);}
        if(!t.cover)t.cover=safeUrl(item.cover||"");
      });
      if(!save())throw new Error("Не удалось сохранить библиотеку Reader.");
      render();
      setTrackerStatus("Подключено. Добавлено: "+added+" · связано: "+linked+" · обновлён прогресс: "+updated+". Изменения глав теперь передаются в обе стороны.");
      toast("AM-Tracker подключён");
    }).catch(function(error){setTrackerStatus(error.message||"Не удалось подключиться к AM-Tracker.");notify("Ошибка подключения",error.message||"Не удалось подключиться к AM-Tracker.","error");})
      .finally(function(){if(button)button.disabled=false;});
  }
  function sendProgressToTracker(t){
    if(!t||!t.trackerId)return;
    trackerRequest("update-progress",{trackerId:t.trackerId,chapter:Number(t.chapter)||0}).then(function(result){
      if(!result.ok){setTrackerStatus("Не удалось обновить прогресс в AM-Tracker.");notify("Ошибка синхронизации","Не удалось обновить «"+t.name+"» в AM-Tracker.","error");return;}
      if(Number(result.chapter)>Number(t.chapter)){t.chapter=Number(result.chapter);save();render();}
      setTrackerStatus("Прогресс синхронизирован с AM-Tracker.");notify("Синхронизация завершена","«"+t.name+"» — глава "+t.chapter+" передана в AM-Tracker.","success");
    }).catch(function(error){setTrackerStatus(error.message);notify("Ошибка синхронизации",error.message,"error");});
  }

  function startReaderCloudSync(){
    var config=window.AM_SUPABASE_CONFIG||{},status=$("cloud-sync-status"),button=$("cloud-sync-now");
    if(!window.AMReaderSupabaseSync||!window.AMReaderSupabaseRemote){
      if(status)status.textContent="Модули облачной синхронизации не загружены. Локальное хранение продолжает работать.";
      return;
    }
    cloudSync=window.AMReaderSupabaseSync.create({
      mergeRecords:window.AMReaderSupabaseRemote.mergeRecords,
      getRecords:function(kind){
        if(kind==="reader_title")return state.titles.map(function(item){return {id:item.id,data:item,updatedAt:Number(item.updatedAt)||Number(item.createdAt)||0};});
        return notifications.map(function(item){return {id:item.id,data:item,updatedAt:Number(item.updatedAt)||Number(item.createdAt)||0};});
      },
      applyRecords:function(kind,records){
        var items=records.map(function(record){return record.data;});
        if(kind==="reader_title"){
          state.titles=items.map(repair).filter(validTitle);
          try{localStorage.setItem(KEY,JSON.stringify(state.titles));}catch(e){}
          render();
        }else{
          notifications=items.filter(function(item){return item&&typeof item.id==="string"&&typeof item.title==="string"&&typeof item.message==="string";}).sort(function(a,b){return (Number(b.createdAt)||0)-(Number(a.createdAt)||0);}).slice(0,80);
          try{localStorage.setItem(NOTIFICATION_KEY,JSON.stringify(notifications));}catch(e){}
          renderNotifications();
        }
      },
      onStatus:function(st){
        if(status){
          var labels={disabled:"Supabase выключен. Reader продолжает работать с локальной библиотекой и мостом AM-Tracker.",connecting:"Подключаем облачную синхронизацию…", "auth-required":"Войди в AM-Tracker в этом браузере, затем обнови Reader.",syncing:"Синхронизация Reader…",idle:"Облачная синхронизация Reader готова. Последняя проверка: "+(st.lastSync?new Date(st.lastSync).toLocaleString("ru-RU"):"ещё не выполнялась"),error:"Облачная синхронизация остановлена: "+(st.error||"неизвестная ошибка")};
          status.textContent=labels[st.phase]||st.error||"Состояние облачной синхронизации: "+st.phase+".";
        }
        if(button){
          button.disabled=config.enabled!==true||!st.signedIn||st.phase==="syncing";
          button.textContent=config.enabled===true?"Синхронизировать сейчас":"Облачная синхронизация выключена";
        }
      }
    });
    var checkButton=$("cloud-sync-check"),checkStatus=$("cloud-sync-check-status");
    if(checkButton)checkButton.addEventListener("click",async function(){
      checkButton.disabled=true;
      checkButton.textContent="Проверяем только чтение…";
      if(checkStatus)checkStatus.textContent="Проверяем Firebase-вход и доступ к sync_items. Запись и удаление не выполняются.";
      try{
        var result=await window.AMSupabaseDiagnostics.check();
        if(checkStatus)checkStatus.textContent=result.message+" Облачная синхронизация остаётся выключенной.";
        notify("Проверка Supabase завершена",result.message,"success");
      }catch(error){
        if(checkStatus)checkStatus.textContent=error.message||"Проверка не пройдена. Данные не изменялись.";
        notify("Проверка Supabase не пройдена",error.message||"Данные не изменялись.","warning");
      }finally{
        checkButton.disabled=false;
        checkButton.textContent="Повторить проверку (только чтение)";
      }
    });
    var writeCheckButton=$("cloud-sync-write-check"),writeCheckStatus=$("cloud-sync-write-check-status");
    if(writeCheckButton)writeCheckButton.addEventListener("click",async function(){
      if(!window.confirm("Проверка создаст одну временную запись в Supabase, прочитает её и сразу удалит. Продолжить?"))return;
      writeCheckButton.disabled=true;
      writeCheckButton.textContent="Проверяем запись, чтение и удаление…";
      if(writeCheckStatus)writeCheckStatus.textContent="Выполняется контролируемый тест. Библиотека и уведомления не затрагиваются.";
      try{
        var result=await window.AMSupabaseDiagnostics.checkWriteReadDelete();
        if(writeCheckStatus)writeCheckStatus.textContent=result.message+" Основная синхронизация остаётся выключенной.";
        notify("Проверка Supabase завершена",result.message,"success");
      }catch(error){
        if(writeCheckStatus)writeCheckStatus.textContent=(error.message||"Тест не пройден.")+" Не включай синхронизацию; если удаление не подтвердилось, сообщи мне.";
        notify("Проверка Supabase не пройдена",error.message||"Не удалось завершить тест.","warning");
      }finally{
        writeCheckButton.disabled=false;
        writeCheckButton.textContent="Повторить проверку записи и удаления";
      }
    });
    if(button)button.addEventListener("click",function(){if(cloudSync)cloudSync.syncNow().catch(function(error){notify("Ошибка облачной синхронизации",error.message||"Не удалось синхронизировать Reader.","error");});});
    cloudSync.start();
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
  $("notification-toggle").addEventListener("click",openNotifications);$("notification-close").addEventListener("click",function(){$("notification-panel").hidden=true;$("notification-toggle").setAttribute("aria-expanded","false");});$("notification-clear").addEventListener("click",function(){notifications=[];persistNotifications();renderNotifications();toast("История уведомлений очищена");});$("browser-notifications-button").addEventListener("click",toggleBrowserNotifications);document.addEventListener("click",function(event){if(!$("notification-center").contains(event.target)){$("notification-panel").hidden=true;$("notification-toggle").setAttribute("aria-expanded","false");}});
  $("title-form").addEventListener("submit",saveForm);$("delete-title-button").addEventListener("click",deleteCurrentTitle);$("search-input").addEventListener("input",renderLibrary);$("status-filter").addEventListener("change",renderLibrary);$("source-filter").addEventListener("change",renderLibrary);$("export-button").addEventListener("click",exportData);$("connect-tracker-button").addEventListener("click",connectTracker);$("import-file").addEventListener("change",function(e){importData(e.target.files&&e.target.files[0]);e.target.value="";});
  $("title-dialog").addEventListener("click",function(e){if(e.target===$("title-dialog"))$("title-dialog").close();});
  load();loadNotifications();startReaderCloudSync();render();renderNotifications();go("home");if("serviceWorker" in navigator){window.addEventListener("load",function(){navigator.serviceWorker.register("./service-worker.js").catch(function(){/* PWA is optional; the reader still works online. */});});}
})();