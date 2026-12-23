package com.amtracker.app

import android.Manifest
import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.*
import android.webkit.*
import android.widget.*
import android.window.SplashScreenView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : ComponentActivity() {
    private val origin = "https://makooyyy.github.io"
    private val home = "$origin/AM-Tracker/"
    private val dark = Color.rgb(19, 18, 22)
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var overlay: LinearLayout
    private lateinit var loadingIcon: ImageView
    private lateinit var label: TextView
    private lateinit var retry: Button
    private var platformSplash: SplashScreenView? = null
    private var bridgeAvailable = false
    // The WebView's persisted UI setting is authoritative. Wait for its first
    // fullscreen message before applying native bars, otherwise the previous
    // Android mirror can briefly override a newer setting from IndexedDB.
    private var fullscreenPreferenceSynced = false
    private var loadAttempt = 0
    private var revealing = false
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var export: ByteArray? = null
    private var loadFailed = false
    private var backPending = false
    private val worker = Executors.newSingleThreadExecutor()
    private val loadTimeout = Runnable {
        showError("Приложение загружается слишком долго. Проверь подключение и повтори загрузку.")
        web.stopLoading()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 31) {
            splashScreen.setOnExitAnimationListener { splash ->
                if (loadFailed || overlay.visibility != View.VISIBLE) splash.remove()
                else platformSplash = splash
            }
        }
        root = FrameLayout(this).apply { setBackgroundColor(dark) }
        configureInsets()
        setContentView(root)
        overlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(32, 24, 32, 24)
            setBackgroundColor(dark)
            isClickable = true
        }
        val iconSize = (224 * resources.displayMetrics.density).toInt()
        loadingIcon = ImageView(this).apply {
            setImageResource(R.drawable.am_book)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        label = TextView(this).apply { textSize = 18f; gravity = Gravity.CENTER; setTextColor(Color.WHITE); visibility = View.GONE }
        retry = Button(this).apply { text = "Повторить"; visibility = View.GONE; setOnClickListener { loadHome() } }
        overlay.addView(loadingIcon, LinearLayout.LayoutParams(iconSize, iconSize))
        overlay.addView(label)
        overlay.addView(retry)
        root.addView(overlay, FrameLayout.LayoutParams(-1, -1))
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = handleBack()
        })
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("apk_updates", "Обновления AM Tracker", NotificationManager.IMPORTANCE_LOW))
        createWebView()
        loadHome()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && fullscreenPreferenceSynced) applyFullscreenMode()
    }

    private fun applyFullscreenMode() {
        val enabled = getSharedPreferences("android_settings", MODE_PRIVATE)
            .getBoolean("fullscreen_mode", false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = if (enabled)
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            else WindowInsetsControllerCompat.BEHAVIOR_DEFAULT
            if (enabled) hide(WindowInsetsCompat.Type.systemBars())
            else show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun configureInsets() {
        if (Build.VERSION.SDK_INT >= 30) {
            enableEdgeToEdge(
                androidx.activity.SystemBarStyle.dark(Color.TRANSPARENT),
                androidx.activity.SystemBarStyle.dark(Color.TRANSPARENT)
            )
            root.setOnApplyWindowInsetsListener { view, insets ->
                val system = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                val ime = insets.getInsets(WindowInsets.Type.ime())
                view.setPadding(system.left,system.top,system.right,maxOf(system.bottom,ime.bottom))
                insets
            }
        }
        if (Build.VERSION.SDK_INT >= 29) window.isNavigationBarContrastEnforced = false
    }

    private fun createWebView() {
        WebView.setWebContentsDebuggingEnabled(
            (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
        )
        web = WebView(this).apply {
            setBackgroundColor(dark)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                setSupportMultipleWindows(true)
                javaScriptCanOpenWindowsAutomatically = false
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (!request.isForMainFrame || trusted(request.url)) return false
                    if (request.hasGesture()) openExternal(request.url)
                    return true
                }
                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                    if (!trusted(Uri.parse(url))) {
                        view.stopLoading()
                        showError("Этот адрес нельзя открыть внутри AM Tracker.")
                    }
                }
                override fun onPageFinished(view: WebView, url: String) {
                    if (!bridgeAvailable && trusted(Uri.parse(url))) showWebContent()
                }
                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (request.isForMainFrame) showError("Не удалось открыть приложение. Проверь подключение и повтори загрузку.")
                }
                override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                    if (request.isForMainFrame) showError("Сайт временно недоступен. Попробуй ещё раз.")
                }
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    root.removeView(view)
                    view.destroy()
                    createWebView()
                    showError("Экран приложения был закрыт системой. Нажми «Повторить».")
                    return true
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message): Boolean {
                    // Ссылки из читалки: сайты-источники и трекер остаются в приложении
                    if (isUserGesture && view.url?.contains("/AM-Tracker/reader") == true) {
                        val popup = WebView(view.context)
                        popup.webViewClient = object : WebViewClient() {
                            override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
                                if (trusted(request.url)) web.loadUrl(request.url.toString()) else openExternal(request.url)
                                v.post { v.destroy() }
                                return true
                            }
                        }
                        (resultMsg.obj as WebView.WebViewTransport).webView = popup
                        resultMsg.sendToTarget()
                        return true
                    }
                    toast("В Android доступен вход по почте. Вход через Google используй в браузере.")
                    return false
                }
                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                    fileCallback?.onReceiveValue(null)
                    fileCallback = callback
                    val accepts = params.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
                    val images = accepts.isNotEmpty() && accepts.all { it.startsWith("image/") }
                    val intent = if (images && Build.VERSION.SDK_INT >= 33) Intent("android.provider.action.PICK_IMAGES").setType("image/*") else
                        Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                            .setType(if (images) "image/*" else "*/*").apply {
                                val types = accepts.mapNotNull { type ->
                                    when(type) {
                                        ".xml" -> "application/xml"
                                        ".json" -> "application/json"
                                        else -> type.takeIf { it.contains('/') }
                                    }
                                }.distinct()
                                if (types.isNotEmpty()) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                            }
                    try { startActivityForResult(intent, PICK) } catch (_: ActivityNotFoundException) {
                        fileCallback?.onReceiveValue(null); fileCallback = null
                    }
                    return true
                }
            }
        }
        val listener = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
        val documentStart = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        bridgeAvailable = listener && documentStart
        if (bridgeAvailable) {
            WebViewCompat.addWebMessageListener(web, "AMNative", setOf(origin)) { view, message, source, mainFrame, _ ->
                if (mainFrame && source.host == "makooyyy.github.io" && source.scheme == "https" && trusted(Uri.parse(view.url ?: ""))) {
                    message.data?.let(::receive)
                }
            }
            val script = assets.open("host.js").bufferedReader().use { it.readText() }
            WebViewCompat.addDocumentStartJavaScript(web, script, setOf(origin))
        }
        root.addView(web, 0, FrameLayout.LayoutParams(-1,-1))
    }

    private fun trusted(uri: Uri): Boolean =
        uri.scheme == "https" && uri.host == "makooyyy.github.io" && uri.userInfo == null &&
            (uri.port == -1 || uri.port == 443) &&
            (uri.path == "/AM-Tracker" || uri.path?.startsWith("/AM-Tracker/") == true) &&
            uri.path.orEmpty().split('/').none { it == ".." || it == "." }

    private fun openExternal(uri: Uri) {
        if (uri.userInfo == null && SiteActivity.allowed(uri)) {
            startActivityForResult(Intent(this, SiteActivity::class.java).setData(uri), SITE)
            return
        }
        val intent = when (uri.scheme) {
            "https", "http" -> {
                if (uri.host.isNullOrBlank() || uri.userInfo != null) return
                Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
            }
            "tel" -> Intent(Intent.ACTION_DIAL, uri)
            "mailto" -> Intent(Intent.ACTION_SENDTO, uri)
            else -> return
        }
        try { startActivity(intent) } catch (_: ActivityNotFoundException) { toast("Нет приложения для этой ссылки.") }
    }

    private fun loadHome() {
        loadAttempt++
        revealing = false
        loadingIcon.visibility = View.VISIBLE
        label.visibility = View.GONE
        retry.visibility = View.GONE
        overlay.alpha = 1f
        overlay.visibility = View.VISIBLE
        loadFailed = false
        root.removeCallbacks(loadTimeout)
        root.postDelayed(loadTimeout, 15_000)
        web.loadUrl(home)
    }

    private fun showError(message: String) {
        if (loadFailed) return
        loadFailed = true
        root.removeCallbacks(loadTimeout)
        overlay.animate().cancel()
        overlay.alpha = 1f
        loadingIcon.visibility = View.GONE
        label.text = message
        label.visibility = View.VISIBLE
        retry.visibility = View.VISIBLE
        overlay.visibility = View.VISIBLE
        removePlatformSplash()
    }

    private fun showWebContent() {
        if (loadFailed || revealing || overlay.visibility != View.VISIBLE) return
        revealing = true
        val view = web
        val attempt = loadAttempt
        view.postVisualStateCallback(attempt.toLong(), object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                if (loadFailed || web !== view || attempt != loadAttempt || isDestroyed) return
                root.removeCallbacks(loadTimeout)
                val splash = platformSplash
                val curtain = splash ?: overlay
                if (splash != null) overlay.visibility = View.GONE
                curtain.animate().alpha(0f).setDuration(160).withEndAction {
                    if (splash != null) removePlatformSplash()
                    else overlay.visibility = View.GONE
                }.start()
            }
        })
    }

    private fun removePlatformSplash() {
        if (Build.VERSION.SDK_INT >= 31) platformSplash?.remove()
        platformSplash = null
    }

    private fun handleBack() {
        if (backPending) return
        if (overlay.visibility == View.VISIBLE || !trusted(Uri.parse(web.url ?: ""))) { confirmExit(); return }
        backPending = true
        web.evaluateJavascript("window.AMAndroidGoBack ? window.AMAndroidGoBack() : (window.AMNativeFallbackBack ? window.AMNativeFallbackBack() : false)") { value ->
            backPending = false
            if (value != "true" && !isFinishing) confirmExit()
        }
    }

    private fun confirmExit() {
        AlertDialog.Builder(this).setMessage("Закрыть AM Tracker?")
            .setNegativeButton("Остаться", null).setPositiveButton("Выйти") { _, _ -> finish() }.show()
    }

    private fun receive(raw: String) {
        if (raw.length > 36_000_000) return
        val data = try { JSONObject(raw) } catch (_: Exception) { return }
        when (data.optString("action")) {
            "ready" -> showWebContent()
            "theme" -> {
                val color = data.optString("color")
                if (Regex("#[0-9a-fA-F]{6}").matches(color)) {
                    val parsed = Color.parseColor(color)
                    root.setBackgroundColor(parsed)
                    if (Build.VERSION.SDK_INT < 30) {
                        window.statusBarColor = parsed
                        window.navigationBarColor = parsed
                    }
                }
            }
            "external" -> openExternal(Uri.parse(data.optString("url")))
            "info" -> showInfo()
            "fullscreen" -> {
                val enabled = data.optBoolean("enabled", false)
                getSharedPreferences("android_settings", MODE_PRIVATE).edit()
                    .putBoolean("fullscreen_mode", enabled).apply()
                fullscreenPreferenceSynced = true
                if (hasWindowFocus()) applyFullscreenMode()
            }
            "save" -> {
                if (export != null) return
                val name = data.optString("name")
                if (!Regex("[\\p{L}\\p{N}_. -]{1,120}\\.(json|png)", RegexOption.IGNORE_CASE).matches(name)) return
                val mime = if (name.endsWith(".png", true)) "image/png" else "application/json"
                val payload = data.optString("body")
                val bytes = try {
                    if (mime == "image/png") android.util.Base64.decode(payload, android.util.Base64.DEFAULT) else payload.toByteArray(Charsets.UTF_8)
                } catch (_: IllegalArgumentException) { return }
                if (bytes.size > 25 * 1024 * 1024) return
                export = bytes
                try { startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(mime).putExtra(Intent.EXTRA_TITLE, name), SAVE) }
                catch (_: ActivityNotFoundException) { export = null; toast("Нет приложения для сохранения файла.") }
            }
        }
    }

    @Deprecated("Used for system pickers across Android 8 and later")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == SITE) {
            data?.getStringExtra("title")?.let { saveFromSite(it) }
            return
        }
        super.onActivityResult(requestCode,resultCode,data)
        val uri = data?.data?.takeIf { resultCode == RESULT_OK && it.scheme == "content" }
        when (requestCode) {
            PICK -> { fileCallback?.onReceiveValue(uri?.let { arrayOf(it) }); fileCallback = null }
            SAVE -> {
                val bytes = export
                export = null
                if (uri != null && bytes != null) worker.execute {
                    val ok = runCatching { contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: error("No stream") }.isSuccess
                    runOnUiThread { toast(if(ok) "Файл сохранён" else "Не удалось сохранить файл") }
                }
            }
        }
    }

    private fun showInfo() {
        AlertDialog.Builder(this)
            .setTitle("AM Tracker для Android")
            .setMessage("Версия " + packageManager.getPackageInfo(packageName, 0).versionName)
            .setPositiveButton("Проверить обновления") { _, _ -> checkUpdate() }
            .setNegativeButton("Закрыть", null)
            .setNeutralButton("Разрешить уведомления") { _, _ ->
                getSharedPreferences("android_settings", MODE_PRIVATE).edit().putBoolean("updates_opt_in", true).apply()
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 31)
                } else toast("Уведомления об APK доступны при проверке обновлений.")
            }.show()
    }

    private fun checkUpdate() {
        worker.execute {
            val result = runCatching {
                val conn = URL("https://api.github.com/repos/makooyyy/AM-Tracker/releases/latest").openConnection() as HttpURLConnection
                conn.connectTimeout = 5000; conn.readTimeout = 5000; conn.instanceFollowRedirects = false
                try {
                    if (conn.responseCode == 404) null
                    else {
                        check(conn.responseCode == 200)
                        val json = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                        val tag = json.optString("tag_name")
                        val version = tag.removePrefix("android-v")
                        val current = packageManager.getPackageInfo(packageName, 0).versionName.orEmpty()
                        val assets = json.getJSONArray("assets")
                        if (tag.startsWith("android-v") && isNewer(version,current) &&
                            (0 until assets.length()).any { assets.getJSONObject(it).optString("name") == "AM-Tracker-v$version.apk" }) tag else null
                    }
                } finally { conn.disconnect() }
            }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                result.fold({ tag ->
                    if (tag == null) toast("Нет более новой версии APK.")
                    else {
                        val release = Uri.parse("https://github.com/makooyyy/AM-Tracker/releases/tag/$tag")
                        AlertDialog.Builder(this).setMessage("Доступна Android-версия " + tag.removePrefix("android-v"))
                            .setPositiveButton("Открыть релиз") { _, _ -> openExternal(release) }
                            .setNegativeButton("Позже", null).show()
                        notifyUpdate(tag, release)
                    }
                }, { toast("Не удалось проверить обновления. Попробуй позже.") })
            }
        }
    }

    private fun isNewer(candidate: String, current: String): Boolean {
        fun parts(value: String) = value.split('.').mapNotNull { it.toIntOrNull() }
        if (!Regex("[0-9]{1,6}(\\.[0-9]{1,6}){2}").matches(candidate)) return false
        val a = parts(candidate); val b = parts(current)
        return b.size == 3 && a.zip(b).firstOrNull { it.first != it.second }?.let { it.first > it.second } == true
    }

    private fun notifyUpdate(tag: String, release: Uri) {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val preferences = getSharedPreferences("android_settings", MODE_PRIVATE)
        if (!preferences.getBoolean("updates_opt_in", false)) return
        if (preferences.getString("notified_tag", "") == tag) return
        val tap = PendingIntent.getActivity(this, 0, Intent(Intent.ACTION_VIEW, release), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        getSystemService(NotificationManager::class.java).notify(1, Notification.Builder(this,"apk_updates")
            .setSmallIcon(android.R.drawable.stat_sys_download_done).setContentTitle("AM Tracker")
            .setContentText("Доступна Android-версия " + tag.removePrefix("android-v"))
            .setContentIntent(tap).setAutoCancel(true).build())
        preferences.edit().putString("notified_tag", tag).apply()
    }

    private fun toast(value: String) = Toast.makeText(this,value,Toast.LENGTH_SHORT).show()

    override fun onDestroy() {
        root.removeCallbacks(loadTimeout)
        overlay.animate().cancel()
        removePlatformSplash()
        fileCallback?.onReceiveValue(null)
        root.removeView(web)
        web.destroy()
        worker.shutdown()
        super.onDestroy()
    }

    companion object {
        private const val SITE = 7301; private const val PICK = 41; private const val SAVE = 42 }

    private fun saveFromSite(json: String) {
        if (!trusted(Uri.parse(web.url ?: return))) return
        web.evaluateJavascript("""(function(n){
            var K='am-reader:library:v1',a=JSON.parse(localStorage.getItem(K)||'[]'),changed=false;
            function norm(v){v=String(v||'').toLowerCase().replace(/ё/g,'е');return v.replace(/[^a-z0-9а-я\u3040-\u9fff\uac00-\ud7af]/g,'')||v.trim();}
            n.forEach(function(x){
                var names=[x.name].concat(x.alt||[]).map(norm).filter(Boolean);
                var exact=x.url?a.filter(function(y){return y.url===x.url;}):[];
                var matches=a.filter(function(y){return [y.name].concat(y.alt||[]).some(function(v){return names.indexOf(norm(v))>=0});});
                if(exact.length>1||(!exact.length&&matches.length>1))return;
                var t=exact[0]||(matches.length===1?matches[0]:null);
                if(!t){if(!x.add)return;t={id:'r_'+Date.now().toString(36)+a.length,name:x.name,status:x.status||'reading',chapter:0,cover:x.cover||'',source:x.source,url:x.url,alt:x.alt,updatedAt:Date.now()};a.push(t);changed=true;}
                var chapter=Math.max(Number(t.chapter)||0,x.chapter),status=x.status||t.status;
                if(chapter!==Number(t.chapter)||status!==t.status){t.chapter=chapter;t.status=status;t.url=x.url;t.updatedAt=Date.now();changed=true;}
            });
            if(changed){localStorage.setItem(K,JSON.stringify(a));location.reload();}
        })($json)""", null)
    }


}
