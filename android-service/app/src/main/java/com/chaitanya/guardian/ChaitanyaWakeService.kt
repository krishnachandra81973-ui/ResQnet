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
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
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
import org.json.JSONArray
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
 *   via FusedLocationProviderClient, sends direct SIM SMS via SmsManager, fires authenticated HTTPS POST /api/arm,
 *   and calls stopSelf() so the microphone does not stay active after triggering.
 * - On WebView ACTION_TRIGGER_SOS, sends direct SIM SMS only (avoiding duplicate /api/arm).
 */
class ResQnetWakeService : Service(), RecognitionListener {

    companion object {
        const val PREFS_NAME = "resqnet_prefs"
        const val KEY_WAKE_PHRASE = "wake_phrase"
        const val KEY_SERVER_URL = "server_url"
        const val KEY_SERVICE_ENABLED = "service_enabled"
        const val KEY_CIRCLE1_PHONE = "circle1_phone"
        const val KEY_CIRCLE2_PHONE = "circle2_phone"
        const val KEY_NTFY_TOPIC = "ntfy_topic"
        const val KEY_AUTH_COOKIE = "auth_cookie"
        const val KEY_REFRESH_COOKIE = "refresh_cookie"
        const val DEFAULT_WAKE_PHRASE = "check the blue notebook"
        const val DEFAULT_SERVER_URL = "https://resqnet-safety.vercel.app/"
        const val ACTION_TRIGGER_SOS = "com.chaitanya.guardian.ACTION_TRIGGER_SOS"
        const val EXTRA_PAYLOAD_JSON = "payload_json"
        const val CHANNEL_ID = "resqnet_system_health"

        private const val NOTIFICATION_ID = 1042
        private const val SAMPLE_RATE = 16000.0f
        private const val ARM_COOLDOWN_MS = 15_000L
        private const val VOSK_RESTART_DELAY_MS = 500L
        private const val WAKE_LOCK_TAG = "ResQnet::LockedScreenAudioLock"
    }

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mainHandler = Handler(Looper.getMainLooper())
    private lateinit var fusedLocationClient: FusedLocationProviderClient
    private var wakeLock: PowerManager.WakeLock? = null

    private var voskModel: Model? = null
    private var speechService: SpeechService? = null
    private val isListening = AtomicBoolean(false)
    private val isUnpacking = AtomicBoolean(false)
    private val lastArmTimestamp = AtomicLong(0L)

    private val voskRestartRunnable = Runnable {
        if (isListening.get()) {
            voskModel?.let { startVoskRecognition(it) }
        }
    }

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
        ensurePartialWakeLock()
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

        ensurePartialWakeLock()

        if (!hasRequiredPermissions()) {
            stopSelf()
            return START_NOT_STICKY
        }

        if (intent?.action == ACTION_TRIGGER_SOS) {
            val wasAlreadyListening = isListening.get() || isUnpacking.get()
            val payloadJson = intent.getStringExtra(EXTRA_PAYLOAD_JSON)
            handleWebViewSosTrigger(payloadJson, stopAfter = !wasAlreadyListening)
            return if (wasAlreadyListening) START_STICKY else START_NOT_STICKY
        }

        initOfflineVoskInRam()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (prefs.getBoolean(KEY_SERVICE_ENABLED, true)) {
            val restartIntent = Intent(applicationContext, ResQnetWakeService::class.java)
            val pendingIntent = PendingIntent.getForegroundService(
                applicationContext,
                1043,
                restartIntent,
                PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE
            )
            val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val triggerAt = SystemClock.elapsedRealtime() + 800L
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !alarmManager.canScheduleExactAlarms()) {
                    alarmManager.setAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        triggerAt,
                        pendingIntent
                    )
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    alarmManager.setExactAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        triggerAt,
                        pendingIntent
                    )
                } else {
                    alarmManager.set(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        triggerAt,
                        pendingIntent
                    )
                }
            } catch (_: SecurityException) {
                alarmManager.set(
                    AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    triggerAt,
                    pendingIntent
                )
            }
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        mainHandler.removeCallbacksAndMessages(null)
        isUnpacking.set(false)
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

    private fun ensurePartialWakeLock() {
        if (wakeLock?.isHeld == true) return
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = (wakeLock ?: powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            WAKE_LOCK_TAG
        )).apply {
            setReferenceCounted(false)
            if (!isHeld) {
                acquire()
            }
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
        if (isListening.get() || !isUnpacking.compareAndSet(false, true)) return

        try {
            StorageService.unpack(
                this,
                "model-en-us",
                "model",
                { model ->
                    isUnpacking.set(false)
                    voskModel = model
                    startVoskRecognition(model)
                },
                { _ ->
                    // Retry once after 2 seconds if storage unpack had a transient issue
                    mainHandler.postDelayed({
                        if (!isListening.get()) {
                            try {
                                StorageService.unpack(
                                    this,
                                    "model-en-us",
                                    "model",
                                    { m ->
                                        isUnpacking.set(false)
                                        voskModel = m
                                        startVoskRecognition(m)
                                    },
                                    { _ ->
                                        isUnpacking.set(false)
                                        stopSelf()
                                    }
                                )
                            } catch (_: Exception) {
                                isUnpacking.set(false)
                                stopSelf()
                            }
                        } else {
                            isUnpacking.set(false)
                        }
                    }, 2000L)
                }
            )
        } catch (_: Exception) {
            isUnpacking.set(false)
        }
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
            mainHandler.postDelayed({
                voskModel?.let { startVoskRecognition(it) }
            }, 1500L)
        } catch (_: Exception) {
            isListening.set(false)
        }
    }

    private fun stopVoskListening() {
        isListening.set(false)
        mainHandler.removeCallbacks(voskRestartRunnable)
        try {
            speechService?.stop()
            speechService?.shutdown()
        } catch (_: Exception) {
        }
        speechService = null
        try {
            voskModel?.close()
        } catch (_: Exception) {
        }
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
            mainHandler.removeCallbacks(voskRestartRunnable)
            mainHandler.postDelayed(voskRestartRunnable, VOSK_RESTART_DELAY_MS)
        }
    }

    override fun onTimeout() {
        if (isListening.get()) {
            mainHandler.removeCallbacks(voskRestartRunnable)
            mainHandler.postDelayed(voskRestartRunnable, VOSK_RESTART_DELAY_MS)
        }
    }

    private fun normalizePhrase(raw: String): String {
        return raw.lowercase(Locale.ROOT)
            .replace(Regex("[^a-z0-9\\s]"), "")
            .replace(Regex("\\s+"), " ")
            .trim()
    }

    private fun checkWakePhraseMatch(rawJson: String?) {
        if (rawJson.isNullOrBlank()) return

        val transcript = try {
            val obj = JSONObject(rawJson)
            obj.optString("partial", "").ifBlank { obj.optString("text", "") }
        } catch (_: Exception) {
            return
        }

        val normTranscript = normalizePhrase(transcript)
        val normTarget = normalizePhrase(getSavedWakePhrase())
        if (normTranscript.isBlank() || normTarget.isBlank()) return

        val targetWords = normTarget.split(" ").filter { it.isNotBlank() }
        val hitCount = targetWords.count { normTranscript.contains(it) }
        val matched = normTranscript.contains(normTarget) ||
            (targetWords.size >= 2 && hitCount.toDouble() / targetWords.size >= 0.6)

        if (matched) {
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

    private fun handleWebViewSosTrigger(payloadJson: String?, stopAfter: Boolean) {
        val overrideContacts = parseContactsFromPayload(payloadJson)
        val parsedLocation = parseLocationFromPayload(payloadJson)

        if (parsedLocation != null) {
            sendDirectSimSms(parsedLocation, overrideContacts)
            if (stopAfter) {
                stopSelf()
            }
            return
        }

        fetchCurrentLocation { location ->
            sendDirectSimSms(location, overrideContacts)
            if (stopAfter) {
                stopSelf()
            }
        }
    }

    private fun parseLocationFromPayload(payloadJson: String?): Location? {
        if (payloadJson.isNullOrBlank()) return null
        return try {
            val obj = JSONObject(payloadJson)
            val locObj = obj.optJSONObject("location") ?: return null
            if (!locObj.has("lat") || !locObj.has("lng")) return null
            val lat = locObj.optDouble("lat", Double.NaN)
            val lng = locObj.optDouble("lng", Double.NaN)
            val acc = locObj.optDouble("accuracy", 50.0)
            if (lat.isNaN() || lng.isNaN() || (lat == 0.0 && lng == 0.0 && acc >= 9999.0)) {
                null
            } else {
                Location("webview").apply {
                    latitude = lat
                    longitude = lng
                    accuracy = acc.toFloat()
                }
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun parseContactsFromPayload(payloadJson: String?): List<String> {
        if (payloadJson.isNullOrBlank()) return emptyList()
        return try {
            val obj = JSONObject(payloadJson)
            val contactsObj = obj.optJSONObject("contacts") ?: return emptyList()
            val phones = mutableListOf<String>()
            for (key in listOf("circle1", "circle2", "additional")) {
                val arr = contactsObj.optJSONArray(key) ?: continue
                for (i in 0 until arr.length()) {
                    val item = arr.opt(i)
                    val rawPhone = when (item) {
                        is JSONObject -> item.optString("phone", "")
                        is String -> item
                        else -> ""
                    }
                    val normalized = normalizePhoneForSms(rawPhone)
                    if (normalized.isNotBlank()) {
                        phones.add(normalized)
                    }
                }
            }
            phones.distinct()
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun triggerCovertArmWithoutWakingScreen() {
        fetchCurrentLocation { location ->
            dispatchLocalAlerts(location)
        }
    }

    @SuppressLint("MissingPermission")
    private fun fetchCurrentLocation(onLocationResolved: (Location?) -> Unit) {
        if (ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_FINE_LOCATION
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            onLocationResolved(null)
            return
        }

        val resolved = AtomicBoolean(false)
        val finish: (Location?) -> Unit = { loc ->
            if (resolved.compareAndSet(false, true)) {
                onLocationResolved(loc)
            }
        }

        val cts = CancellationTokenSource()
        mainHandler.postDelayed({
            if (!resolved.get()) {
                cts.cancel()
                fusedLocationClient.lastLocation
                    .addOnSuccessListener { lastLoc -> finish(lastLoc) }
                    .addOnFailureListener { finish(null) }
            }
        }, 3000L)

        fusedLocationClient.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, cts.token)
            .addOnSuccessListener { location ->
                if (location != null) {
                    finish(location)
                } else {
                    fusedLocationClient.lastLocation
                        .addOnSuccessListener { lastLoc -> finish(lastLoc) }
                        .addOnFailureListener { finish(null) }
                }
            }
            .addOnFailureListener {
                fusedLocationClient.lastLocation
                    .addOnSuccessListener { lastLoc -> finish(lastLoc) }
                    .addOnFailureListener { finish(null) }
            }
    }

    private fun dispatchLocalAlerts(location: Location?) {
        sendDirectSimSms(location)
        postArmToServer(location)
    }

    private fun normalizePhoneForSms(raw: String): String {
        val digits = raw.replace(Regex("[^\\d+]"), "")
        if (digits.isBlank()) return ""
        if (digits.startsWith("+")) return digits
        if (digits.length == 11 && digits.startsWith("0")) return "+91${digits.substring(1)}"
        if (digits.length == 12 && digits.startsWith("91")) return "+$digits"
        if (digits.length == 10) return "+91$digits"
        return digits
    }

    private fun splitSavedPhones(raw: String?): List<String> {
        if (raw.isNullOrBlank()) return emptyList()
        return raw.split(",")
            .map { normalizePhoneForSms(it.trim()) }
            .filter { it.isNotBlank() }
            .distinct()
    }

    private fun getContactsFromPrefs(): List<String> {
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return (splitSavedPhones(prefs.getString(KEY_CIRCLE1_PHONE, null)) +
            splitSavedPhones(prefs.getString(KEY_CIRCLE2_PHONE, null)))
            .distinct()
    }

    private fun sendDirectSimSms(location: Location?, overridePhones: List<String> = emptyList()) {
        if (ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.SEND_SMS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }

        val rawNumbers = if (overridePhones.isNotEmpty()) {
            overridePhones.distinct()
        } else {
            getContactsFromPrefs()
        }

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

    private fun buildContactsJsonFromPrefs(): JSONObject {
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val circle1Arr = JSONArray().apply {
            for (phone in splitSavedPhones(prefs.getString(KEY_CIRCLE1_PHONE, null))) {
                put(JSONObject().put("phone", phone))
            }
        }
        val circle2Arr = JSONArray().apply {
            for (phone in splitSavedPhones(prefs.getString(KEY_CIRCLE2_PHONE, null))) {
                put(JSONObject().put("phone", phone))
            }
        }
        return JSONObject().apply {
            put("circle1", circle1Arr)
            put("circle2", circle2Arr)
        }
    }

    private fun executeArmRequest(payloadString: String, authCookie: String): Int {
        val mediaType = "application/json; charset=utf-8".toMediaType()
        val body = payloadString.toRequestBody(mediaType)
        val builder = Request.Builder()
            .url("${getServerBaseUrl()}/api/arm")
            .post(body)
        if (authCookie.isNotBlank()) {
            builder.header("Cookie", authCookie)
        }
        httpClient.newCall(builder.build()).execute().use { response ->
            response.body?.close()
            return response.code
        }
    }

    private fun mergeCookieHeader(existing: String, name: String, value: String): String {
        val pairs = linkedMapOf<String, String>()
        for (part in existing.split(";")) {
            val trimmed = part.trim()
            val eqIdx = trimmed.indexOf('=')
            if (eqIdx > 0) {
                val k = trimmed.substring(0, eqIdx).trim()
                val v = trimmed.substring(eqIdx + 1).trim()
                if (k.isNotEmpty() && v.isNotEmpty()) {
                    pairs[k] = v
                }
            }
        }
        if (value.isNotEmpty()) {
            pairs[name] = value
        } else {
            pairs.remove(name)
        }
        return pairs.entries.joinToString("; ") { "${it.key}=${it.value}" }
    }

    private fun refreshAuthCookies(authCookie: String, refreshCookie: String): String? {
        val combinedCookie = listOf(authCookie, refreshCookie)
            .filter { it.isNotBlank() }
            .joinToString("; ")
        if (combinedCookie.isBlank()) return null

        val mediaType = "application/json; charset=utf-8".toMediaType()
        val request = Request.Builder()
            .url("${getServerBaseUrl()}/api/auth/refresh")
            .header("Cookie", combinedCookie)
            .post("{}".toRequestBody(mediaType))
            .build()

        httpClient.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                response.body?.close()
                return null
            }

            var updatedAuthCookie = authCookie
            var updatedRefreshCookie = refreshCookie
            for (setCookie in response.headers("Set-Cookie")) {
                val pair = setCookie.substringBefore(";").trim()
                val eqIdx = pair.indexOf('=')
                if (eqIdx <= 0) continue
                val cookieName = pair.substring(0, eqIdx).trim()
                val cookieValue = pair.substring(eqIdx + 1).trim()
                if (cookieName == "resqnet_refresh") {
                    updatedRefreshCookie = mergeCookieHeader(updatedRefreshCookie, cookieName, cookieValue)
                } else {
                    updatedAuthCookie = mergeCookieHeader(updatedAuthCookie, cookieName, cookieValue)
                }
            }

            val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit()
                .putString(KEY_AUTH_COOKIE, updatedAuthCookie)
                .putString(KEY_REFRESH_COOKIE, updatedRefreshCookie)
                .apply()

            response.body?.close()
            return updatedAuthCookie
        }
    }

    private fun postArmToServer(location: Location?) {
        serviceScope.launch {
            try {
                val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val wakePhrase = getSavedWakePhrase()
                val ntfyTopic = prefs.getString(KEY_NTFY_TOPIC, "")?.trim() ?: ""
                val contactsJson = buildContactsJsonFromPrefs()

                val payload = JSONObject().apply {
                    put("source", "wake_phrase")
                    put("device", "android_background_service")
                    put("screenState", "locked_or_off")
                    put("timestamp", System.currentTimeMillis())
                    if (wakePhrase.isNotBlank()) {
                        put("wakePhrase", wakePhrase)
                    }
                    if (ntfyTopic.isNotBlank()) {
                        put("ntfyTopic", ntfyTopic)
                    }
                    put("contacts", contactsJson)
                    if (location != null) {
                        val locJson = JSONObject().apply {
                            put("lat", location.latitude)
                            put("lng", location.longitude)
                            put("accuracy", location.accuracy.toDouble())
                        }
                        put("location", locJson)
                    }
                }

                val payloadString = payload.toString()
                val authCookie = prefs.getString(KEY_AUTH_COOKIE, "")?.trim() ?: ""
                val refreshCookie = prefs.getString(KEY_REFRESH_COOKIE, "")?.trim() ?: ""

                val statusCode = executeArmRequest(payloadString, authCookie)
                if (statusCode == 401 && refreshCookie.isNotBlank()) {
                    val refreshedAuthCookie = refreshAuthCookies(authCookie, refreshCookie)
                    if (!refreshedAuthCookie.isNullOrBlank()) {
                        executeArmRequest(payloadString, refreshedAuthCookie)
                    }
                }
            } catch (_: Exception) {
                // Fail silently to preserve covert operation.
            } finally {
                stopSelf()
            }
        }
    }
}
