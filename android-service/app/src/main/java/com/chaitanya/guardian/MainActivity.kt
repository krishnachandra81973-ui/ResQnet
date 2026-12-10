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
        val initialUrl = handleGuardianIntent(intent) ?: serverUrl
        if (hasGuardianConfig()) {
            startGuardianAlertService()
        }
        webView.loadUrl(initialUrl)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val targetUrl = handleGuardianIntent(intent)
        if (!targetUrl.isNullOrBlank()) {
            webView.loadUrl(targetUrl)
        }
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
                extractGuardianParamsFromUrl(url)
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

        @JavascriptInterface
        fun enableGuardianMonitor(ntfyTopic: String?, trackToken: String?) {
            saveGuardianConfig(ntfyTopic, trackToken)
            if (hasGuardianConfig()) {
                startGuardianAlertService()
            }
        }

        @JavascriptInterface
        fun disableGuardianMonitor() {
            clearGuardianConfig()
            stopGuardianAlertService()
        }

        @JavascriptInterface
        fun stopGuardianSiren() {
            if (!GuardianAlertService.isRunning) return
            try {
                val intent = Intent(this@MainActivity, GuardianAlertService::class.java).apply {
                    action = GuardianAlertService.ACTION_STOP_SIREN
                }
                startService(intent)
            } catch (_: Exception) {
            }
        }

        @JavascriptInterface
        fun isGuardianMonitorActive(): Boolean {
            return GuardianAlertService.isRunning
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

    private fun startGuardianAlertService() {
        try {
            val serviceIntent = Intent(this, GuardianAlertService::class.java).apply {
                action = GuardianAlertService.ACTION_START_MONITOR
            }
            ContextCompat.startForegroundService(this, serviceIntent)
        } catch (_: Exception) {
        }
    }

    private fun stopGuardianAlertService() {
        try {
            if (GuardianAlertService.isRunning) {
                val stopIntent = Intent(this, GuardianAlertService::class.java).apply {
                    action = GuardianAlertService.ACTION_STOP_MONITOR
                }
                startService(stopIntent)
            } else {
                stopService(Intent(this, GuardianAlertService::class.java))
            }
        } catch (_: Exception) {
        }
    }

    private fun hasGuardianConfig(): Boolean {
        val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
        val topic = prefs.getString(GuardianAlertService.KEY_GUARDIAN_NTFY_TOPIC, "")?.trim().orEmpty()
        val token = prefs.getString(GuardianAlertService.KEY_GUARDIAN_TRACK_TOKEN, "")?.trim().orEmpty()
        return topic.isNotEmpty() || token.isNotEmpty()
    }

    private fun saveGuardianConfig(ntfyTopic: String?, trackToken: String?) {
        val cleanTopic = ntfyTopic?.trim()
        val cleanToken = trackToken?.trim()
        try {
            getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE).edit().apply {
                if (!cleanTopic.isNullOrEmpty()) {
                    putString(GuardianAlertService.KEY_GUARDIAN_NTFY_TOPIC, cleanTopic)
                }
                if (!cleanToken.isNullOrEmpty()) {
                    putString(GuardianAlertService.KEY_GUARDIAN_TRACK_TOKEN, cleanToken)
                }
                apply()
            }
            createDeviceProtectedStorageContext()
                .getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .apply {
                    if (!cleanTopic.isNullOrEmpty()) {
                        putString(GuardianAlertService.KEY_GUARDIAN_NTFY_TOPIC, cleanTopic)
                    }
                    if (!cleanToken.isNullOrEmpty()) {
                        putString(GuardianAlertService.KEY_GUARDIAN_TRACK_TOKEN, cleanToken)
                    }
                    apply()
                }
        } catch (_: Exception) {
        }
    }

    private fun clearGuardianConfig() {
        try {
            getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE).edit().apply {
                remove(GuardianAlertService.KEY_GUARDIAN_NTFY_TOPIC)
                remove(GuardianAlertService.KEY_GUARDIAN_TRACK_TOKEN)
                apply()
            }
            createDeviceProtectedStorageContext()
                .getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .apply {
                    remove(GuardianAlertService.KEY_GUARDIAN_NTFY_TOPIC)
                    remove(GuardianAlertService.KEY_GUARDIAN_TRACK_TOKEN)
                    apply()
                }
        } catch (_: Exception) {
        }
    }

    private fun handleGuardianIntent(intent: Intent?): String? {
        if (intent == null) return null
        val dataUri = intent.data
        val extraUrl = intent.getStringExtra(GuardianAlertService.EXTRA_TRACK_URL)?.trim()
        val extraTopic = intent.getStringExtra(GuardianAlertService.EXTRA_GUARDIAN_TOPIC)?.trim()
        val extraToken = intent.getStringExtra(GuardianAlertService.EXTRA_TRACK_TOKEN)?.trim()

        val uriTopic = dataUri?.getQueryParameter("guardian_topic")?.trim()
        val uriToken = dataUri?.getQueryParameter("track")?.trim()

        val resolvedTopic = uriTopic?.takeIf { it.isNotEmpty() } ?: extraTopic?.takeIf { it.isNotEmpty() }
        val resolvedToken = uriToken?.takeIf { it.isNotEmpty() } ?: extraToken?.takeIf { it.isNotEmpty() }

        if (resolvedTopic != null || resolvedToken != null) {
            saveGuardianConfig(resolvedTopic, resolvedToken)
            startGuardianAlertService()
        }

        if (!extraUrl.isNullOrBlank()) {
            return extraUrl
        }
        if (dataUri != null && (dataUri.scheme == "http" || dataUri.scheme == "https")) {
            return dataUri.toString()
        }
        if (!resolvedToken.isNullOrBlank()) {
            return "${getServerBaseUrl()}/?track=${Uri.encode(resolvedToken)}"
        }
        return null
    }

    private fun extractGuardianParamsFromUrl(url: String?) {
        if (url.isNullOrBlank()) return
        try {
            val uri = Uri.parse(url)
            val topic = uri.getQueryParameter("guardian_topic")?.trim()?.takeIf { it.isNotEmpty() }
            val token = uri.getQueryParameter("track")?.trim()?.takeIf { it.isNotEmpty() }
            if (topic != null || token != null) {
                saveGuardianConfig(topic, token)
                startGuardianAlertService()
            }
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
