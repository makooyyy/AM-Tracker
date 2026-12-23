package com.amtracker.app

import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import android.app.Dialog
import android.content.Intent
import android.os.Message
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.graphics.Color
import android.view.Gravity
import android.view.MotionEvent
import android.widget.FrameLayout
import android.widget.TextView
import kotlin.math.abs
import org.json.JSONObject
import org.json.JSONTokener

/** Сайт-источник внутри приложения. JS-мостов здесь нет намеренно. */
class SiteActivity : ComponentActivity() {
    private lateinit var web: WebView

    // Всё, что прочитано или добавлено за этот заход: название -> запись
    private val found = LinkedHashMap<String, JSONObject>()
    private val timer = Handler(Looper.getMainLooper())
    private var lastPage = ""
    private var seconds = 0
    private var ticks = 0
    private fun script() = assets.open(if (isSenkuro()) "senkuro-sync.js" else "remanga-sync.js")
        .bufferedReader().use { it.readText() }

    private fun isSenkuro() = Uri.parse(web.url.orEmpty()).let { allowed(it) && it.host.orEmpty().contains("senkuro") }

    // Забирает готовый результат и каждые 15 секунд запрашивает закладки заново
    private fun syncBookmarks() {
        if (!allowed(Uri.parse(web.url.orEmpty()))) return
        web.evaluateJavascript("(function(){var r=window.__amSync||null;window.__amSync=null;return r})()") { raw ->
            val json = JSONTokener(raw).nextValue() as? String ?: return@evaluateJavascript
            val payload = JSONObject(json)
            val list = payload.getJSONArray("list")
            val source = if (isSenkuro()) "senkuro" else "remanga"
            val key = "seen_${source}_${payload.optString("user")}"
            val prefs = getSharedPreferences("bookmarks", MODE_PRIVATE)
            // Первый заход: запоминаем уже имеющиеся закладки и не переносим их
            if (!prefs.contains(key)) {
                prefs.edit().putStringSet(key, (0 until list.length()).map { list.getJSONObject(it).getString("url") }.toSet()).apply()
            }
            val seen = prefs.getStringSet(key, emptySet()).orEmpty()
            for (i in 0 until list.length()) {
                val item = list.getJSONObject(i)
                val name = item.getString("name")
                found[name.lowercase()] = JSONObject().put("name", name).put("url", item.getString("url"))
                    .put("source", source).put("key", key).put("alt", item.optJSONArray("alt") ?: JSONArray()).put("chapter", maxOf(item.getDouble("chapter"), found[name.lowercase()]?.optDouble("chapter") ?: 0.0)).put("add", item.getString("url") !in seen)
                    .put("cover", item.optString("cover")).put("status", item.optString("status"))
            }
        }
        if (ticks++ % 15 == 0) web.evaluateJavascript(script(), null)
    }

    // Глава засчитывается, если открыта дольше 10 секунд
    private val watch = object : Runnable {
        override fun run() {
            val page = web.title.orEmpty()
            seconds = if (page == lastPage) seconds + 1 else 0
            lastPage = page
            syncBookmarks()
            if (seconds == 10 && !isSenkuro() && allowed(Uri.parse(web.url.orEmpty()))) parseChapter(page)?.let { (name, chapter) -> remember(name, chapter, false) }
            timer.postDelayed(this, 1000)
        }
    }

    // "1-12 | Название - Senkuro" или "Название глава 12 ..."
    private fun parseChapter(page: String): Pair<String, Double>? {
        Regex("""^\s*\d+\s*-\s*(\d+(?:\.\d+)?)\s*\|\s*(.+)$""").find(page)?.let {
            return cleanName(it.groupValues[2]) to it.groupValues[1].toDouble()
        }
        Regex("""^(.+?)[\s,|:—–-]+глава\s*(\d+(?:\.\d+)?)""", RegexOption.IGNORE_CASE).find(page)?.let {
            return cleanName(it.groupValues[1]) to it.groupValues[2].toDouble()
        }
        return null
    }

    private fun cleanName(raw: String) = raw
        .replace(Regex("""\s*[|—–-]\s*(Senkuro|Сенкуро|ReManga|Реманга).*$""", RegexOption.IGNORE_CASE), "")
        .replace(Regex("""^(Читать\s+)?(манг[ау]|манхв[ау]|маньху[ау])\s+""", RegexOption.IGNORE_CASE), "")
        .replace(Regex("""\s+читать\s.*$""", RegexOption.IGNORE_CASE), "")
        .trim()

    private fun remember(name: String, chapter: Double, add: Boolean) {
        val url = web.url ?: return
        if (name.isEmpty()) return
        val old = found[name.lowercase()]
        found[name.lowercase()] = JSONObject()
            .put("name", name).put("url", url)
            .put("source", if (Uri.parse(url).host.orEmpty().contains("remanga")) "remanga" else "senkuro")
            .put("chapter", maxOf(chapter, old?.optDouble("chapter") ?: 0.0))
            .put("add", add || old?.optBoolean("add") == true)
    }

    override fun onResume() {
        super.onResume()
        if (::web.isInitialized) timer.post(watch)
    }

    override fun onPause() {
        timer.removeCallbacks(watch)
        super.onPause()
    }

    // Последняя проверка перед выходом, чтобы не потерять только что добавленную закладку
    private var leaving = false
    private fun leave() {
        if (leaving) return
        leaving = true
        ticks = 0
        web.evaluateJavascript(script(), null)
        timer.postDelayed({ syncBookmarks(); timer.postDelayed({ finish() }, 300) }, 2000)
    }

    override fun finish() {
        val prefs = getSharedPreferences("bookmarks", MODE_PRIVATE)
        found.values.filter { it.has("key") && it.optBoolean("add") }.groupBy { it.getString("key") }.forEach { (key, items) ->
            prefs.edit().putStringSet(key, prefs.getStringSet(key, emptySet()).orEmpty() + items.map { it.getString("url") }).apply()
        }
        if (found.isNotEmpty()) {
            setResult(RESULT_OK, Intent().putExtra("title", JSONArray(found.values).toString()))
        }
        super.finish()
    }

    companion object {
        fun allowed(uri: Uri) = uri.scheme == "https" &&
            listOf("senkuro.me", "senkuro.com", "remanga.org").any { uri.host == it || uri.host?.endsWith(".$it") == true }
    }

    // Без JS-мостов: сторонние страницы входа не получают доступа к приложению
    private fun siteWebView() = WebView(this).apply {
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.scheme == "https") return false
                if (url.scheme == "tg") runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
                return true
            }
        }
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val start = intent.data
        if (start == null || !allowed(start)) { finish(); return }
        web = siteWebView()
        web.settings.setSupportMultipleWindows(true)
        web.webChromeClient = object : WebChromeClient() {
            private var popup: Dialog? = null

            // Окна входа (VK, Яндекс, Telegram) открываются поверх сайта
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                if (!isUserGesture) return false
                val child = siteWebView()
                val dialog = Dialog(this@SiteActivity, android.R.style.Theme_DeviceDefault_NoActionBar)
                dialog.setContentView(child)
                dialog.setOnDismissListener { child.destroy() }
                child.webChromeClient = object : WebChromeClient() {
                    override fun onCloseWindow(window: WebView) = dialog.dismiss()
                }
                popup = dialog
                (resultMsg.obj as WebView.WebViewTransport).webView = child
                resultMsg.sendToTarget()
                dialog.show()
                return true
            }

            override fun onCloseWindow(window: WebView) { popup?.dismiss() }
        }
        // Маленькая кнопка «в читалку»: полупрозрачная, её можно сдвинуть вверх или вниз
        val size = (40 * resources.displayMetrics.density).toInt()
        val home = TextView(this).apply {
            text = "⌂"; textSize = 20f; gravity = Gravity.CENTER; alpha = 0.55f
            contentDescription = "Вернуться в читалку"
            setTextColor(Color.WHITE); setBackgroundColor(Color.rgb(16, 26, 40))
            setOnClickListener { leave() }
        }
        var startY = 0f
        var offset = 0f
        var moved = false
        home.setOnTouchListener { v, e ->
            when (e.action) {
                MotionEvent.ACTION_DOWN -> { startY = e.rawY; offset = v.translationY; moved = false }
                MotionEvent.ACTION_MOVE -> if (abs(e.rawY - startY) > size / 4) { moved = true; v.translationY = offset + e.rawY - startY }
                MotionEvent.ACTION_UP -> if (!moved) v.performClick()
            }
            true
        }
        setContentView(FrameLayout(this).apply {
            fitsSystemWindows = true
            addView(web, FrameLayout.LayoutParams(-1, -1))
            addView(home, FrameLayout.LayoutParams(size, size, Gravity.START or Gravity.CENTER_VERTICAL))
        })
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else leave()
            }
        })
        web.loadUrl(start.toString())
    }
}
