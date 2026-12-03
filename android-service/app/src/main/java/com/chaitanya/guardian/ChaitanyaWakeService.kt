package com.chaitanya.guardian

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.telephony.SmsManager
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * ChaitanyaWakeService
 *
 * Locked-screen Android ForegroundService for covert SOS activation.
 * - Uses Android's built-in SpeechRecognizer on the Main Looper (no external model assets needed).
 * - Holds a PARTIAL_WAKE_LOCK so listening continues even when the screen is OFF/locked.
 * - On matching the user's saved Wake-Phrase, silently fetches GPS via FusedLocationProviderClient,
 *   sends direct SIM SMS via SmsManager, and fires HTTPS POST /api/arm without waking the screen.
 */
class ChaitanyaWakeService : Service(), RecognitionListener {

    companion object {
        const val PREFS_NAME = "chaitanya_prefs"
        const val KEY_WAKE_PHRASE = "wake_phrase"
        const val KEY_SERVER_URL = "server_url"
        const val KEY_SERVICE_ENABLED = "service_enabled"
        const val KEY_CIRCLE1_PHONE = "circle1_phone"
        const val KEY_CIRCLE2_PHONE = "circle2_phone"
        const val DEFAULT_WAKE_PHRASE = "check the blue notebook"
        const val DEFAULT_SERVER_URL = "https://chaitanya-beta-ivory.vercel.app"

        private const val CHANNEL_ID = "chaitanya_system_health"
        private const val NOTIFICATION_ID = 1042
        private const val ARM_COOLDOWN_MS = 15_000L
        private const val RESTART_DELAY_MS = 450L
        private const val WAKE_LOCK_TAG = "Chaitanya::LockedScreenAudioLock"
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var fusedLocationClient: FusedLocationProviderClient
    private var wakeLock: PowerManager.WakeLock? = null

    private var speechRecognizer: SpeechRecognizer? = null
    private val isListening = AtomicBoolean(false)
    private val lastArmTimestamp = AtomicLong(0L)

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .build()
    }

    override fun onCreate() {
        super.onCreate()
        fusedLocationClient = LocationServices.getFusedLocationProviderClient(this)
        createSilentNotificationChannel()
        acquirePartialWakeLock()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification = buildDisguisedNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        if (!hasRequiredPermissions()) {
            stopSelf()
            return START_NOT_STICKY
        }

        isListening.set(true)
        mainHandler.post { startSpeechListening() }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        super.onDestroy()
        isListening.set(false)
        mainHandler.removeCallbacksAndMessages(null)
        mainHandler.post { destroySpeechRecognizer() }
        releasePartialWakeLock()
        serviceScope.cancel()
    }

    private fun hasRequiredPermissions(): Boolean {
        val audioGranted = ActivityCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
        val locationGranted = ActivityCompat.checkSelfPermission(
            this,
            Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        return audioGranted && locationGranted
    }

    private fun acquirePartialWakeLock() {
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            WAKE_LOCK_TAG
        ).apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    private fun releasePartialWakeLock() {
        wakeLock?.let {
            if (it.isHeld) it.release()
        }
        wakeLock = null
    }

    private fun createSilentNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "System Sync Service",
                NotificationManager.IMPORTANCE_MIN
            ).apply {
                setShowBadge(false)
                setSound(null, null)
                enableVibration(false)
            }
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildDisguisedNotification(): Notification {
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Device Sync Active")
            .setContentText("Background battery & sync optimization")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()
    }

    private fun startSpeechListening() {
        if (!isListening.get()) return
        if (!SpeechRecognizer.isRecognitionAvailable(this)) return

        try {
            destroySpeechRecognizer()
            speechRecognizer = SpeechRecognizer.createSpeechRecognizer(this).apply {
                setRecognitionListener(this@ChaitanyaWakeService)
                val recognizerIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                    putExtra(
                        RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                        RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
                    )
                    putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                    putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
                    putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
                }
                startListening(recognizerIntent)
            }
        } catch (_: Exception) {
            scheduleRestart()
        }
    }

    private fun destroySpeechRecognizer() {
        try {
            speechRecognizer?.cancel()
            speechRecognizer?.destroy()
        } catch (_: Exception) {
        }
        speechRecognizer = null
    }

    private fun scheduleRestart() {
        if (!isListening.get()) return
        mainHandler.removeCallbacksAndMessages(null)
        mainHandler.postDelayed({ startSpeechListening() }, RESTART_DELAY_MS)
    }

    override fun onReadyForSpeech(params: Bundle?) {}
    override fun onBeginningOfSpeech() {}
    override fun onRmsChanged(rmsdB: Float) {}
    override fun onBufferReceived(buffer: ByteArray?) {}
    override fun onEndOfSpeech() {}
    override fun onEvent(eventType: Int, params: Bundle?) {}

    override fun onError(error: Int) {
        scheduleRestart()
    }

    override fun onPartialResults(partialResults: Bundle?) {
        val matches = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        checkMatches(matches)
    }

    override fun onResults(results: Bundle?) {
        val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        checkMatches(matches)
        scheduleRestart()
    }

    private fun checkMatches(matches: ArrayList<String>?) {
        if (matches.isNullOrEmpty()) return
        val savedPhrase = getSavedWakePhrase()
        if (savedPhrase.isBlank()) return

        for (candidate in matches) {
            val normalized = candidate.lowercase(Locale.ROOT).trim()
            if (normalized.contains(savedPhrase)) {
                val now = System.currentTimeMillis()
                val prev = lastArmTimestamp.get()
                if (now - prev >= ARM_COOLDOWN_MS && lastArmTimestamp.compareAndSet(prev, now)) {
                    // Stop microphone immediately once wake-phrase triggers so mic doesn't stay active
                    isListening.set(false)
                    mainHandler.removeCallbacksAndMessages(null)
                    destroySpeechRecognizer()
                    triggerCovertArmWithoutWakingScreen()
                }
                break
            }
        }
    }

    private fun getSavedWakePhrase(): String {
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return (prefs.getString(KEY_WAKE_PHRASE, DEFAULT_WAKE_PHRASE) ?: DEFAULT_WAKE_PHRASE)
            .lowercase(Locale.ROOT)
            .trim()
    }

    private fun getServerBaseUrl(): String {
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return (prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) ?: DEFAULT_SERVER_URL)
            .trimEnd('/')
    }

    @SuppressLint("MissingPermission")
    private fun triggerCovertArmWithoutWakingScreen() {
        if (ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_FINE_LOCATION
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            sendDirectSimSms(null)
            postArmToServer(null)
            return
        }

        val cts = CancellationTokenSource()
        fusedLocationClient.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, cts.token)
            .addOnSuccessListener { location ->
                if (location != null) {
                    sendDirectSimSms(location)
                    postArmToServer(location)
                } else {
                    fusedLocationClient.lastLocation
                        .addOnSuccessListener { lastLoc ->
                            sendDirectSimSms(lastLoc)
                            postArmToServer(lastLoc)
                        }
                        .addOnFailureListener {
                            sendDirectSimSms(null)
                            postArmToServer(null)
                        }
                }
            }
            .addOnFailureListener {
                sendDirectSimSms(null)
                postArmToServer(null)
            }
    }

    private fun normalizePhoneForSms(raw: String): String {
        val digits = raw.replace(Regex("[^\\d+]"), "")
        if (digits.isBlank()) return ""
        if (digits.startsWith("+")) return digits
        if (digits.length == 10) return "+91$digits"
        return digits
    }

    private fun sendDirectSimSms(location: Location?) {
        if (ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.SEND_SMS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }

        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val rawNumbers = listOfNotNull(
            prefs.getString(KEY_CIRCLE1_PHONE, null),
            prefs.getString(KEY_CIRCLE2_PHONE, null)
        )
            .flatMap { it.split(",") }
            .map { normalizePhoneForSms(it.trim()) }
            .filter { it.isNotBlank() }
            .distinct()

        if (rawNumbers.isEmpty()) return

        val message = if (location != null) {
            "help me now — Live Location: https://www.google.com/maps?q=${location.latitude},${location.longitude}"
        } else {
            "help me now — Location unavailable (covert wake-phrase triggered)"
        }

        try {
            val smsManager = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                getSystemService(SmsManager::class.java)
            } else {
                @Suppress("DEPRECATION")
                SmsManager.getDefault()
            } ?: return

            val parts = smsManager.divideMessage(message)
            for (phone in rawNumbers) {
                if (parts.size > 1) {
                    smsManager.sendMultipartTextMessage(phone, null, parts, null, null)
                } else {
                    smsManager.sendTextMessage(phone, null, message, null, null)
                }
            }
        } catch (_: Exception) {
            // Fail silently to preserve covert operation.
        }
    }

    private fun postArmToServer(location: Location?) {
        serviceScope.launch {
            try {
                val payload = JSONObject().apply {
                    put("source", "wake_phrase")
                    put("device", "android_background_service")
                    put("screenState", "locked_or_off")
                    put("timestamp", System.currentTimeMillis())
                    if (location != null) {
                        val locJson = JSONObject().apply {
                            put("lat", location.latitude)
                            put("lng", location.longitude)
                            put("accuracy", location.accuracy.toDouble())
                        }
                        put("location", locJson)
                    }
                }

                val mediaType = "application/json; charset=utf-8".toMediaType()
                val body = payload.toString().toRequestBody(mediaType)
                val request = Request.Builder()
                    .url("${getServerBaseUrl()}/api/arm")
                    .post(body)
                    .build()

                httpClient.newCall(request).execute().use { response ->
                    response.body?.close()
                }
            } catch (_: Exception) {
                // Fail silently to preserve covert operation.
            }
        }
    }
}
