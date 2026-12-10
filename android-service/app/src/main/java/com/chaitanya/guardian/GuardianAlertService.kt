package com.chaitanya.guardian

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * GuardianAlertService
 *
 * ForegroundService (remoteMessaging) for Guardian Background Siren mode.
 * Listens for SOS alerts even when the screen is OFF/locked or the app is in background:
 * 1. Streams NDJSON from https://ntfy.sh/<guardian_ntfy_topic>/json with auto-reconnect and id deduplication.
 * 2. Polls <server_url>/api/track/<guardian_track_token> every 5 seconds.
 * 3. On SOS (ntfy priority >= 4 or sos/rotating_light tag without DISARMED; or track tier TIER_1..TIER_3),
 *    acquires a temporary PARTIAL_WAKE_LOCK, plays a loud looping native alarm + SOS vibration pattern,
 *    and posts a PRIORITY_MAX notification with a "Stop Siren" action.
 * 4. Automatically stops the siren on DISARMED or ACTION_STOP_SIREN.
 */
class GuardianAlertService : Service() {

    companion object {
        const val KEY_GUARDIAN_NTFY_TOPIC = "guardian_ntfy_topic"
        const val KEY_GUARDIAN_TRACK_TOKEN = "guardian_track_token"
        private const val KEY_LAST_NTFY_ID = "guardian_last_ntfy_id"

        const val ACTION_START_MONITOR = "com.chaitanya.guardian.ACTION_START_GUARDIAN_MONITOR"
        const val ACTION_STOP_MONITOR = "com.chaitanya.guardian.ACTION_STOP_GUARDIAN_MONITOR"
        const val ACTION_STOP_SIREN = "com.chaitanya.guardian.ACTION_STOP_SIREN"

        const val EXTRA_TRACK_TOKEN = "extra_guardian_track_token"
        const val EXTRA_TRACK_URL = "extra_guardian_track_url"
        const val EXTRA_GUARDIAN_TOPIC = "extra_guardian_topic"

        private const val CHANNEL_ID_MONITOR = "resqnet_guardian_monitor"
        private const val CHANNEL_ID_ALERT = "resqnet_guardian_sos_alert"
        private const val NOTIFICATION_ID_MONITOR = 1043
        private const val NOTIFICATION_ID_ALERT = 1045

        private const val REQUEST_CODE_OPEN_TRACK = 3001
        private const val REQUEST_CODE_STOP_SIREN = 3002

        private const val WAKE_LOCK_TAG = "ResQnet::GuardianSirenWakeLock"
        private const val WAKE_LOCK_TIMEOUT_MS = 10 * 60 * 1000L
        private const val TRACK_POLL_INTERVAL_MS = 5_000L

        @Volatile
        var isRunning: Boolean = false
            private set

        private val SOS_VIBRATION_PATTERN = longArrayOf(
            0,
            300, 150, 300, 150, 300, 300,
            700, 150, 700, 150, 700, 300,
            300, 150, 300, 150, 300, 600
        )

        private val SOS_TIERS = setOf("TIER_1", "TIER_2", "TIER_3")
    }

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val streamClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private val pollClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .build()

    private var ntfyJob: Job? = null
    private var trackPollJob: Job? = null
    private var toneFallbackJob: Job? = null
    @Volatile
    private var activeStreamCall: Call? = null

    private var activeTopic: String? = null
    private var activeToken: String? = null
    private var activeServerUrl: String = ResQnetWakeService.DEFAULT_SERVER_URL

    private val seenNtfyIds = LinkedHashSet<String>()
    @Volatile
    private var lastNtfyId: String? = null
    @Volatile
    private var trackSosActive: Boolean = false

    private val isSirenPlaying = AtomicBoolean(false)
    private var mediaPlayer: MediaPlayer? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        createNotificationChannels()
        val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
        lastNtfyId = prefs.getString(KEY_LAST_NTFY_ID, null)?.takeIf { it.isNotBlank() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP_SIREN -> {
                stopSiren()
                val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
                val topic = prefs.getString(KEY_GUARDIAN_NTFY_TOPIC, "")?.trim().orEmpty()
                val token = prefs.getString(KEY_GUARDIAN_TRACK_TOKEN, "")?.trim().orEmpty()
                if (topic.isEmpty() && token.isEmpty()) {
                    startForegroundCompat()
                    stopForegroundCompat()
                    stopSelf()
                    return START_NOT_STICKY
                }
                startForegroundCompat()
                return START_STICKY
            }

            ACTION_STOP_MONITOR -> {
                stopSiren()
                stopMonitoring()
                startForegroundCompat()
                stopForegroundCompat()
                stopSelf()
                return START_NOT_STICKY
            }
        }

        val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
        val topic = prefs.getString(KEY_GUARDIAN_NTFY_TOPIC, "")?.trim().orEmpty()
        val token = prefs.getString(KEY_GUARDIAN_TRACK_TOKEN, "")?.trim().orEmpty()
        val serverUrl = (prefs.getString(ResQnetWakeService.KEY_SERVER_URL, ResQnetWakeService.DEFAULT_SERVER_URL)
            ?: ResQnetWakeService.DEFAULT_SERVER_URL).trimEnd('/')

        if (topic.isEmpty() && token.isEmpty()) {
            stopSiren()
            stopMonitoring()
            startForegroundCompat()
            stopForegroundCompat()
            stopSelf()
            return START_NOT_STICKY
        }

        startForegroundCompat()

        if (topic != activeTopic || token != activeToken || serverUrl != activeServerUrl) {
            activeTopic = topic
            activeToken = token
            activeServerUrl = serverUrl
            restartMonitoring(topic, token, serverUrl)
        } else {
            if (topic.isNotEmpty() && (ntfyJob == null || ntfyJob?.isActive != true)) {
                startNtfyStream(topic)
            }
            if (token.isNotEmpty() && (trackPollJob == null || trackPollJob?.isActive != true)) {
                startTrackPolling(token, serverUrl)
            }
        }

        return START_STICKY
    }

    private fun startForegroundCompat() {
        val notification = buildMonitorNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID_MONITOR,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
            )
        } else {
            startForeground(NOTIFICATION_ID_MONITOR, notification)
        }
    }

    private fun stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
    }

    private fun restartMonitoring(topic: String, token: String, serverUrl: String) {
        stopMonitoring()
        if (topic.isNotEmpty()) {
            startNtfyStream(topic)
        }
        if (token.isNotEmpty()) {
            startTrackPolling(token, serverUrl)
        }
    }

    private fun stopMonitoring() {
        ntfyJob?.cancel()
        ntfyJob = null
        activeStreamCall?.cancel()
        activeStreamCall = null
        trackPollJob?.cancel()
        trackPollJob = null
        trackSosActive = false
    }

    private fun startNtfyStream(topic: String) {
        ntfyJob?.cancel()
        ntfyJob = serviceScope.launch {
            var backoffMs = 3_000L
            while (isActive) {
                try {
                    val encodedTopic = Uri.encode(topic)
                    val sinceParam = lastNtfyId?.takeIf { it.isNotBlank() }?.let { "?since=${Uri.encode(it)}" } ?: ""
                    val url = "https://ntfy.sh/$encodedTopic/json$sinceParam"
                    val request = Request.Builder().url(url).get().build()
                    val call = streamClient.newCall(request)
                    activeStreamCall = call

                    call.execute().use { response ->
                        if (response.isSuccessful) {
                            backoffMs = 3_000L
                            val body = response.body
                            if (body != null) {
                                BufferedReader(InputStreamReader(body.byteStream())).use { reader ->
                                    while (isActive) {
                                        val line = reader.readLine() ?: break
                                        if (line.isBlank()) continue
                                        handleNtfyLine(line)
                                    }
                                }
                            }
                        }
                    }
                } catch (_: Exception) {
                    // Auto-reconnect below
                } finally {
                    activeStreamCall = null
                }

                if (!isActive) break
                delay(backoffMs)
                backoffMs = (backoffMs * 2).coerceAtMost(15_000L)
            }
        }
    }

    private fun handleNtfyLine(line: String) {
        try {
            val json = JSONObject(line)
            if (json.optString("event", "") != "message") return

            val id = json.optString("id", "").trim()
            if (id.isNotEmpty()) {
                synchronized(seenNtfyIds) {
                    if (id == lastNtfyId || seenNtfyIds.contains(id)) {
                        return
                    }
                    seenNtfyIds.add(id)
                    if (seenNtfyIds.size > 100) {
                        val first = seenNtfyIds.iterator().next()
                        seenNtfyIds.remove(first)
                    }
                    lastNtfyId = id
                }
                getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_LAST_NTFY_ID, id)
                    .apply()
            }

            val title = json.optString("title", "")
            val message = json.optString("message", "")
            val priority = json.optInt("priority", 3)

            var hasSosTag = false
            val tagsArray = json.optJSONArray("tags")
            if (tagsArray != null) {
                for (i in 0 until tagsArray.length()) {
                    val tag = tagsArray.optString(i, "").lowercase(Locale.ROOT)
                    if (tag == "sos" || tag == "rotating_light") {
                        hasSosTag = true
                        break
                    }
                }
            }

            val isDisarmed = title.contains("DISARMED", ignoreCase = true) ||
                message.contains("DISARMED", ignoreCase = true)

            if (isDisarmed) {
                trackSosActive = false
                stopSiren()
                return
            }

            if ((priority >= 4 || hasSosTag) && !title.contains("DISARMED", ignoreCase = true)) {
                triggerSiren()
            }
        } catch (_: Exception) {
        }
    }

    private fun startTrackPolling(token: String, serverUrl: String) {
        trackPollJob?.cancel()
        trackPollJob = serviceScope.launch {
            val encodedToken = Uri.encode(token)
            val url = "$serverUrl/api/track/$encodedToken"
            while (isActive) {
                try {
                    val request = Request.Builder().url(url).get().build()
                    pollClient.newCall(request).execute().use { response ->
                        if (response.isSuccessful) {
                            val bodyStr = response.body?.string().orEmpty()
                            if (bodyStr.isNotBlank()) {
                                val json = JSONObject(bodyStr)
                                val tier = json.optString("tier", "").uppercase(Locale.ROOT)
                                val status = json.optString("status", "").uppercase(Locale.ROOT)

                                if (tier == "DISARMED" || status == "DISARMED") {
                                    trackSosActive = false
                                    stopSiren()
                                } else if (tier in SOS_TIERS) {
                                    if (!trackSosActive) {
                                        trackSosActive = true
                                        triggerSiren()
                                    }
                                } else {
                                    trackSosActive = false
                                }
                            }
                        }
                    }
                } catch (_: Exception) {
                }
                delay(TRACK_POLL_INTERVAL_MS)
            }
        }
    }

    private fun triggerSiren() {
        acquireTempWakeLock()
        postSosAlertNotification()

        if (!isSirenPlaying.compareAndSet(false, true)) {
            return
        }

        startAlarmAudio()
        startSosVibration()
    }

    private fun acquireTempWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            if (wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
                    setReferenceCounted(false)
                }
            }
            wakeLock?.let { wl ->
                if (wl.isHeld) {
                    wl.release()
                }
                wl.acquire(WAKE_LOCK_TIMEOUT_MS)
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.let { wl ->
                if (wl.isHeld) {
                    wl.release()
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun startAlarmAudio() {
        val startedMediaPlayer = try {
            val alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)

            if (alarmUri != null) {
                val player = MediaPlayer().apply {
                    setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ALARM)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build()
                    )
                    setDataSource(applicationContext, alarmUri)
                    isLooping = true
                    prepare()
                    start()
                }
                mediaPlayer = player
                true
            } else {
                false
            }
        } catch (_: Exception) {
            mediaPlayer?.release()
            mediaPlayer = null
            false
        }

        if (!startedMediaPlayer) {
            startToneGeneratorFallback()
        }
    }

    private fun startToneGeneratorFallback() {
        toneFallbackJob?.cancel()
        toneFallbackJob = serviceScope.launch {
            var toneGen: ToneGenerator? = null
            try {
                toneGen = ToneGenerator(AudioManager.STREAM_ALARM, 100)
                while (isActive && isSirenPlaying.get()) {
                    toneGen.startTone(ToneGenerator.TONE_CDMA_EMERGENCY_RINGBACK, 800)
                    delay(1_000L)
                }
            } catch (_: Exception) {
            } finally {
                try {
                    toneGen?.stopTone()
                    toneGen?.release()
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun startSosVibration() {
        try {
            val vibrator = getVibratorCompat() ?: return
            if (!vibrator.hasVibrator()) return
            val effect = VibrationEffect.createWaveform(SOS_VIBRATION_PATTERN, 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val attrs = VibrationAttributes.Builder()
                    .setUsage(VibrationAttributes.USAGE_ALARM)
                    .build()
                vibrator.vibrate(effect, attrs)
            } else {
                @Suppress("DEPRECATION")
                val attrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                @Suppress("DEPRECATION")
                vibrator.vibrate(effect, attrs)
            }
        } catch (_: Exception) {
        }
    }

    private fun getVibratorCompat(): Vibrator? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
            vm?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
    }

    private fun stopSiren() {
        isSirenPlaying.set(false)

        try {
            mediaPlayer?.apply {
                if (isPlaying) stop()
                release()
            }
        } catch (_: Exception) {
        } finally {
            mediaPlayer = null
        }

        toneFallbackJob?.cancel()
        toneFallbackJob = null

        try {
            getVibratorCompat()?.cancel()
        } catch (_: Exception) {
        }

        releaseWakeLock()

        try {
            val manager = getSystemService(NotificationManager::class.java)
            manager?.cancel(NOTIFICATION_ID_ALERT)
        } catch (_: Exception) {
        }
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return

        val monitorChannel = NotificationChannel(
            CHANNEL_ID_MONITOR,
            "Guardian SOS Monitor",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Keeps Guardian background SOS siren active"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(monitorChannel)

        val alertChannel = NotificationChannel(
            CHANNEL_ID_ALERT,
            "ResQnet SOS Alerts",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "High-priority Guardian SOS siren alerts"
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            enableLights(true)
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(alertChannel)
    }

    private fun buildMonitorNotification(): Notification {
        val openIntent = buildTrackActivityIntent()
        val openPendingIntent = PendingIntent.getActivity(
            this,
            REQUEST_CODE_OPEN_TRACK,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID_MONITOR)
            .setContentTitle("ResQnet Guardian Active")
            .setContentText("Listening for emergency SOS alerts")
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openPendingIntent)
            .build()
    }

    private fun postSosAlertNotification() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }

        val manager = getSystemService(NotificationManager::class.java) ?: return

        val openIntent = buildTrackActivityIntent()
        val contentPendingIntent = PendingIntent.getActivity(
            this,
            REQUEST_CODE_OPEN_TRACK,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopSirenIntent = Intent(this, GuardianAlertService::class.java).apply {
            action = ACTION_STOP_SIREN
        }
        val stopSirenPendingIntent = PendingIntent.getService(
            this,
            REQUEST_CODE_STOP_SIREN,
            stopSirenIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(this, CHANNEL_ID_ALERT)
            .setContentTitle("🚨 RESQNET SOS ALERT")
            .setContentText("Tap to check message & live location now!")
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setContentIntent(contentPendingIntent)
            .setFullScreenIntent(contentPendingIntent, true)
            .addAction(
                android.R.drawable.ic_media_pause,
                "Stop Siren",
                stopSirenPendingIntent
            )
            .build()

        manager.notify(NOTIFICATION_ID_ALERT, notification)
    }

    private fun buildTrackActivityIntent(): Intent {
        val prefs = getSharedPreferences(ResQnetWakeService.PREFS_NAME, Context.MODE_PRIVATE)
        val serverUrl = (prefs.getString(ResQnetWakeService.KEY_SERVER_URL, ResQnetWakeService.DEFAULT_SERVER_URL)
            ?: ResQnetWakeService.DEFAULT_SERVER_URL).trimEnd('/')
        val token = prefs.getString(KEY_GUARDIAN_TRACK_TOKEN, "")?.trim().orEmpty()
        val topic = prefs.getString(KEY_GUARDIAN_NTFY_TOPIC, "")?.trim().orEmpty()
        val trackUrl = if (token.isNotEmpty()) "$serverUrl/?track=${Uri.encode(token)}" else "$serverUrl/"

        return Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(EXTRA_TRACK_URL, trackUrl)
            if (token.isNotEmpty()) putExtra(EXTRA_TRACK_TOKEN, token)
            if (topic.isNotEmpty()) putExtra(EXTRA_GUARDIAN_TOPIC, topic)
        }
    }

    override fun onDestroy() {
        isRunning = false
        stopSiren()
        stopMonitoring()
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
