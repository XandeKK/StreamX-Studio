package com.streamx.studio

import android.graphics.Color
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  private var lastBackPressedAt: Long = 0L

  private fun findWebView(root: View?): WebView? {
    if (root == null) return null
    if (root is WebView) return root
    if (root is ViewGroup) {
      for (i in 0 until root.childCount) {
        val found = findWebView(root.getChildAt(i))
        if (found != null) return found
      }
    }
    return null
  }

  private fun handleRootBackPress() {
    val now = SystemClock.elapsedRealtime()
    if (now - lastBackPressedAt <= 2000L) {
      finish()
    } else {
      lastBackPressedAt = now
      Toast.makeText(
        this,
        "Pressione voltar novamente para sair",
        Toast.LENGTH_SHORT
      ).show()
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT)
    )
    super.onCreate(savedInstanceState)
    window.decorView.setBackgroundColor(Color.parseColor("#090c11"))

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          val webView = findWebView(window.decorView)
          if (webView != null) {
            webView.evaluateJavascript(
              "(function(){ return typeof window.__streamxHandleBack === 'function' ? Boolean(window.__streamxHandleBack()) : false; })()"
            ) { result ->
              if (result?.trim() != "true") {
                handleRootBackPress()
              }
            }
          } else {
            handleRootBackPress()
          }
        }
      }
    )
  }
}
