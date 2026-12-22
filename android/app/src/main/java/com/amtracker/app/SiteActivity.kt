package com.amtracker.app

import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import org.json.JSONObject

/** Сайт-источник внутри приложения. JS-мостов здесь нет намеренно. */
class SiteActivity : ComponentActivity() {
    private lateinit var web: WebView

    companion object {
        fun allowed(uri: Uri) = uri.scheme == "https" &&
            listOf("senkuro.me", "senkuro.com", "remanga.org").any { uri.host == it || uri.host?.endsWith(".$it") == true }
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val start = intent.data
        if (start == null || !allowed(start)) { finish(); return }
        web = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                    request.isForMainFrame && !allowed(request.url)
            }
        }
        val bar = LinearLayout(this)
        fun button(text: String, action: () -> Unit) = bar.addView(
            Button(this).apply { this.text = text; setOnClickListener { action() } },
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        button("← Читалка") { finish() }
        button("＋ Сохранить") { askSave() }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            fitsSystemWindows = true
            addView(web, LinearLayout.LayoutParams(-1, 0, 1f))
            addView(bar)
        })
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })
        web.loadUrl(start.toString())
    }

    private fun askSave() {
        val url = web.url ?: return
        val name = EditText(this).apply { hint = "Название"; setText(web.title.orEmpty()) }
        val chapter = EditText(this).apply {
            hint = "Прочитанная глава"
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL
        }
        val form = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; addView(name); addView(chapter) }
        AlertDialog.Builder(this).setTitle("В библиотеку").setView(form)
            .setNegativeButton("Отмена", null)
            .setPositiveButton("Сохранить") { _, _ ->
                val title = name.text.toString().trim()
                if (title.isNotEmpty()) {
                    val json = JSONObject()
                        .put("name", title).put("url", url)
                        .put("source", if (Uri.parse(url).host.orEmpty().contains("remanga")) "remanga" else "senkuro")
                        .put("chapter", chapter.text.toString().toDoubleOrNull() ?: 0.0)
                    setResult(RESULT_OK, Intent().putExtra("title", json.toString()))
                    finish()
                }
            }.show()
    }
}
