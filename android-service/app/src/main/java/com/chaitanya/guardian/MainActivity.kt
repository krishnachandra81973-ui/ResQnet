package com.chaitanya.guardian

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

/**
 * MainActivity
 *
 * WebView wrapper for ResQnet that:
 * 1. Requests runtime RECORD_AUDIO, ACCESS_FINE_LOCATION, SEND_SMS (and POST_NOTIFICATIONS on API 33+) permissions.
 * 2. Starts ResQnetWakeService as a ForegroundService so offline wake-phrase listening
 *    continues even when the screen is off/locked.
 * 3. Loads the ResQnet web app in a configured WebView and mirrors config + auth cookies.
 */
class MainActivity : Activity() {

    companion object {
        private const val REQUEST_PERMISSIONS_CODE = 2001
        private const val DEFAULT_WEB_URL = "https://resqnet-safety.vercel.app/"
    }

    private lateinit var webView: WebView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        setContentView(webView)
        configureWebView()
        mirrorServiceEnabledFlag(true)

        if (hasCorePermissions()) {
            requestBatteryOptimizationExemption()
        } else {
            requestRequiredPermissions()
        }

        val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
        val serverUrl = prefs.getString(ResQnetWakeService.KEY_SERVER_URL, DEFAULT_WEB_URL)
            ?: DEFAULT_WEB_URL
        webView.loadUrl(serverUrl)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            setGeolocationEnabled(true)
        }
        webView.addJavascriptInterface(ResQnetBridge(), "ResQnetBridge")
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                syncAuthCookiesFromWebView()
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest?) {
                request?.grant(request.resources)
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?
            ) {
                callback?.invoke(origin, true, false)
            }
        }
    }

    private fun getServerBaseUrl(): String {
        val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
        return (prefs.getString(ResQnetWakeService.KEY_SERVER_URL, DEFAULT_WEB_URL) ?: DEFAULT_WEB_URL)
            .trimEnd('/')
    }

    private fun syncAuthCookiesFromWebView() {
        try {
            val baseUrl = getServerBaseUrl()
            val cookieManager = CookieManager.getInstance()
            cookieManager.flush()
            val rootCookie = cookieManager.getCookie(baseUrl)?.trim() ?: ""
            val authCookie = cookieManager.getCookie("$baseUrl/api/auth")?.trim() ?: ""

            val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().apply {
                putString(ResQnetWakeService.KEY_AUTH_COOKIE, rootCookie)
                putString(ResQnetWakeService.KEY_REFRESH_COOKIE, authCookie)
                apply()
            }
        } catch (_: Exception) {
        }
    }

    private fun mirrorServiceEnabledFlag(enabled: Boolean) {
        try {
            getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(ResQnetWakeService.KEY_SERVICE_ENABLED, enabled)
                .apply()
            createDeviceProtectedStorageContext()
                .getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(ResQnetWakeService.KEY_SERVICE_ENABLED, enabled)
                .apply()
        } catch (_: Exception) {
        }
    }

    private fun hasCorePermissions(): Boolean {
        val audioGranted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
        val locationGranted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        val smsGranted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.SEND_SMS
        ) == PackageManager.PERMISSION_GRANTED
        return audioGranted && locationGranted && smsGranted
    }

    private fun requestRequiredPermissions() {
        val permissions = mutableListOf(
            Manifest.permission.RECORD_AUDIO,
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
            Manifest.permission.SEND_SMS
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            permissions.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        ActivityCompat.requestPermissions(
            this,
            permissions.toTypedArray(),
            REQUEST_PERMISSIONS_CODE
        )
    }

    inner class ResQnetBridge {
        @JavascriptInterface
        fun saveConfig(wakePhrase: String?, circle1Phone: String?, circle2Phone: String?) {
            saveConfigInternal(wakePhrase, circle1Phone, circle2Phone, null)
        }

        @JavascriptInterface
        fun saveConfigWithNtfy(
            wakePhrase: String?,
            circle1Phone: String?,
            circle2Phone: String?,
            ntfyTopic: String?
        ) {
            saveConfigInternal(wakePhrase, circle1Phone, circle2Phone, ntfyTopic)
        }

        @JavascriptInterface
        fun syncAuthCookies() {
            syncAuthCookiesFromWebView()
        }

        @JavascriptInterface
        fun triggerSosNow(payloadJson: String?) {
            syncAuthCookiesFromWebView()
            if (!hasCorePermissions()) return
            try {
                val intent = Intent(this@MainActivity, ResQnetWakeService::class.java).apply {
                    action = ResQnetWakeService.ACTION_TRIGGER_SOS
                    if (!payloadJson.isNullOrBlank()) {
                        putExtra(ResQnetWakeService.EXTRA_PAYLOAD_JSON, payloadJson)
                    }
                }
                ContextCompat.startForegroundService(this@MainActivity, intent)
            } catch (_: Exception) {
            }
        }
    }

    private fun saveConfigInternal(
        wakePhrase: String?,
        circle1Phone: String?,
        circle2Phone: String?,
        ntfyTopic: String?
    ) {
        val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit().apply {
            if (!wakePhrase.isNullOrBlank()) {
                putString(ResQnetWakeService.KEY_WAKE_PHRASE, wakePhrase.trim())
            }
            putString(ResQnetWakeService.KEY_CIRCLE1_PHONE, circle1Phone?.trim() ?: "")
            putString(ResQnetWakeService.KEY_CIRCLE2_PHONE, circle2Phone?.trim() ?: "")
            if (ntfyTopic != null) {
                putString(ResQnetWakeService.KEY_NTFY_TOPIC, ntfyTopic.trim())
            }
            putBoolean(ResQnetWakeService.KEY_SERVICE_ENABLED, true)
            apply()
        }
        mirrorServiceEnabledFlag(true)
        syncAuthCookiesFromWebView()
        if (hasCorePermissions()) {
            startWakeService()
        }
    }

    override fun onResume() {
        super.onResume()
        // Android 14/15 requires microphone foreground services to be started while Activity is in foreground
        if (hasCorePermissions()) {
            startWakeService()
        }
    }

    override fun onPause() {
        syncAuthCookiesFromWebView()
        super.onPause()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_PERMISSIONS_CODE && hasCorePermissions()) {
            requestBatteryOptimizationExemption()
            startWakeService()
        }
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryOptimizationExemption() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (!pm.isIgnoringBatteryOptimizations(packageName)) {
                try {
                    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:$packageName")
                    }
                    startActivity(intent)
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun startWakeService() {
        try {
            val serviceIntent = Intent(this, ResQnetWakeService::class.java)
            ContextCompat.startForegroundService(this, serviceIntent)
        } catch (_: Exception) {
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack()
        } else {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        }
    }
}
