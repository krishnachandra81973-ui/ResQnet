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
 * 1. Requests runtime RECORD_AUDIO, ACCESS_FINE_LOCATION (and POST_NOTIFICATIONS on API 33+) permissions.
 * 2. Starts ResQnetWakeService as a ForegroundService so offline wake-phrase listening
 *    continues even when the screen is off/locked.
 * 3. Loads the ResQnet web app in a configured WebView.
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
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            setGeolocationEnabled(true)
        }
        webView.addJavascriptInterface(ResQnetBridge(), "ResQnetBridge")
        webView.webViewClient = WebViewClient()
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
            Manifest.permission.SEND_SMS,
            Manifest.permission.CALL_PHONE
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
            val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().apply {
                if (!wakePhrase.isNullOrBlank()) {
                    putString(ResQnetWakeService.KEY_WAKE_PHRASE, wakePhrase.trim())
                }
                putString(ResQnetWakeService.KEY_CIRCLE1_PHONE, circle1Phone?.trim() ?: "")
                putString(ResQnetWakeService.KEY_CIRCLE2_PHONE, circle2Phone?.trim() ?: "")
                apply()
            }
            if (hasCorePermissions()) {
                startWakeService()
            }
        }

        @JavascriptInterface
        fun triggerSosNow(payloadJson: String?) {
            if (!hasCorePermissions()) return
            val intent = Intent(this@MainActivity, ResQnetWakeService::class.java).apply {
                action = ResQnetWakeService.ACTION_TRIGGER_SOS
            }
            ContextCompat.startForegroundService(this@MainActivity, intent)
        }
    }

    override fun onResume() {
        super.onResume()
        // Android 14/15 requires microphone foreground services to be started while Activity is in foreground
        if (hasCorePermissions()) {
            startWakeService()
        }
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
