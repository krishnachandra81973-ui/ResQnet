package com.chaitanya.guardian

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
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
import org.vosk.Model
import org.vosk.Recognizer
import org.vosk.android.RecognitionListener
import org.vosk.android.SpeechService
import org.vosk.android.StorageService
import java.io.IOException
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * ResQnetWakeService
 *
 * Locked-screen Android ForegroundService for covert SOS activation.
 * - Uses silent offline Vosk (AudioRecord in RAM) — zero mic start/stop beeps, zero audio saved/uploaded.
 * - Holds a PARTIAL_WAKE_LOCK so listening continues even when the screen is OFF/locked.
 * - On matching the user's saved Wake-Phrase, immediately stops Vosk listening, silently fetches GPS
 *   via FusedLocationProviderClient, sends direct SIM SMS via SmsManager, fires HTTPS POST /api/arm,
 *   and calls stopSelf() so the microphone does not stay active after triggering.
 */
class ResQnetWakeService : Service(), RecognitionListener {

    companion object {
        const val PREFS_NAME = "resqnet_prefs"
        const val KEY_WAKE_PHRASE = "wake_phrase"
        const val KEY_SERVER_URL = "server_url"
        const val KEY_SERVICE_ENABLED = "service_enabled"
        const val KEY_CIRCLE1_PHONE = "circle1_phone"
        const val KEY_CIRCLE2_PHONE = "circle2_phone"
        const val DEFAULT_WAKE_PHRASE = "check the blue notebook"
        const val DEFAULT_SERVER_URL = "https://resqnet-safety.vercel.app/"
        const val ACTION_TRIGGER_SOS = "com.chaitanya.guardian.ACTION_TRIGGER_SOS"

        private const val CHANNEL_ID = "resqnet_system_health"
        private const val NOTIFICATION_ID = 1042
        private const val SAMPLE_RATE = 16000.0f
        private const val ARM_COOLDOWN_MS = 15_000L
        private const val WAKE_LOCK_TAG = "ResQnet::LockedScreenAudioLock"
    }

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var fusedLocationClient: FusedLocationProviderClient
    private var wakeLock: PowerManager.WakeLock? = null

    private var voskModel: Model? = null
    private var speechService: SpeechService? = null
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
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (_: Exception) {
            stopSelf()
            return START_NOT_STICKY
        }

        if (!hasRequiredPermissions()) {
            stopSelf()
            return START_NOT_STICKY
        }

        initOfflineVoskInRam()
        if (intent?.action == ACTION_TRIGGER_SOS) {
            triggerCovertArmWithoutWakingScreen()
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        // Restart service if user swipes app out of Recents (unless already triggered)
        if (isListening.get()) {
            val restartIntent = Intent(applicationContext, ResQnetWakeService::class.java)
            val pendingIntent = PendingIntent.getForegroundService(
                applicationContext,
                1043,
                restartIntent,
                PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE
            )
            val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
            alarmManager.set(
                AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + 800L,
                pendingIntent
            )
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        stopVoskListening()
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
            if (it.isHeld) {
                it.release()
            }
        }
        wakeLock = null
    }

    private fun createSilentNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Device Health & Battery",
                NotificationManager.IMPORTANCE_MIN
            ).apply {
                description = "Background battery optimization monitor"
                setShowBadge(false)
                setSound(null, null)
                enableVibration(false)
                enableLights(false)
            }
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildDisguisedNotification(): Notification {
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Device Health Monitor")
            .setContentText("Battery optimization active")
            .setSmallIcon(android.R.drawable.ic_lock_idle_charging)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setSilent(true)
            .setOngoing(true)
            .build()
    }

    /**
     * Unpacks the bundled offline Vosk model and starts silent in-RAM AudioRecord recognition.
     * Zero audio is ever saved to disk or uploaded, and there are zero start/stop beeps.
     */
    private fun initOfflineVoskInRam() {
        if (isListening.get()) return

        StorageService.unpack(
            this,
            "model-en-us",
            "model",
            { model ->
                voskModel = model
                startVoskRecognition(model)
            },
            { _ ->
                // Retry once after 2 seconds if storage unpack had a transient issue
                android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                    if (!isListening.get()) {
                        try {
                            StorageService.unpack(
                                this,
                                "model-en-us",
                                "model",
                                { m ->
                                    voskModel = m
                                    startVoskRecognition(m)
                                },
                                { _ -> stopSelf() }
                            )
                        } catch (_: Exception) {
                            stopSelf()
                        }
                    }
                }, 2000L)
            }
        )
    }

    private fun startVoskRecognition(model: Model) {
        try {
            speechService?.stop()
            speechService?.shutdown()
            val recognizer = Recognizer(model, SAMPLE_RATE)
            speechService = SpeechService(recognizer, SAMPLE_RATE).apply {
                startListening(this@ResQnetWakeService)
            }
            isListening.set(true)
        } catch (_: IOException) {
            isListening.set(false)
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                voskModel?.let { startVoskRecognition(it) }
            }, 1500L)
        }
    }

    private fun stopVoskListening() {
        isListening.set(false)
        speechService?.stop()
        speechService?.shutdown()
        speechService = null
        voskModel?.close()
        voskModel = null
    }

    override fun onPartialResult(hypothesis: String?) {
        checkWakePhraseMatch(hypothesis)
    }

    override fun onResult(hypothesis: String?) {
        checkWakePhraseMatch(hypothesis)
    }

    override fun onFinalResult(hypothesis: String?) {
        checkWakePhraseMatch(hypothesis)
    }

    override fun onError(exception: Exception?) {
        if (isListening.get()) {
            voskModel?.let { startVoskRecognition(it) }
        }
    }

    override fun onTimeout() {
        if (isListening.get()) {
            voskModel?.let { startVoskRecognition(it) }
        }
    }

    private fun checkWakePhraseMatch(rawJson: String?) {
        if (rawJson.isNullOrBlank()) return

        val transcript = try {
            val obj = JSONObject(rawJson)
            (obj.optString("partial", "").ifBlank { obj.optString("text", "") })
                .lowercase(Locale.ROOT)
                .trim()
        } catch (_: Exception) {
            return
        }

        if (transcript.isBlank()) return

        val savedPhrase = getSavedWakePhrase()
        if (savedPhrase.isNotBlank() && transcript.contains(savedPhrase)) {
            val now = System.currentTimeMillis()
            val prev = lastArmTimestamp.get()
            if (now - prev >= ARM_COOLDOWN_MS && lastArmTimestamp.compareAndSet(prev, now)) {
                stopVoskListening()
                triggerCovertArmWithoutWakingScreen()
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
            dispatchLocalAlerts(null)
            return
        }

        val cts = CancellationTokenSource()
        fusedLocationClient.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, cts.token)
            .addOnSuccessListener { location ->
                if (location != null) {
                    dispatchLocalAlerts(location)
                } else {
                    fusedLocationClient.lastLocation
                        .addOnSuccessListener { lastLoc ->
                            dispatchLocalAlerts(lastLoc)
                        }
                        .addOnFailureListener {
                            dispatchLocalAlerts(null)
                        }
                }
            }
            .addOnFailureListener {
                dispatchLocalAlerts(null)
            }
    }

    private fun dispatchLocalAlerts(location: Location?) {
        sendDirectSimSms(location)
        placeEmergencyVoiceCall()
        postArmToServer(location)
    }

    private fun placeEmergencyVoiceCall() {
        if (ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.CALL_PHONE
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }

        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val rawCircle1 = prefs.getString(KEY_CIRCLE1_PHONE, null)
            ?.split(",")
            ?.firstOrNull()
            ?.trim()
            .orEmpty()
        val circle1 = normalizePhoneForSms(rawCircle1)
        if (circle1.isBlank()) return

        try {
            val callIntent = Intent(Intent.ACTION_CALL, Uri.parse("tel:$circle1")).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(callIntent)
        } catch (_: Exception) {
            // Fail silently to preserve covert operation.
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
            } finally {
                stopSelf()
            }
        }
    }
}
