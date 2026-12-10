package com.chaitanya.guardian

import android.Manifest
import android.app.ForegroundServiceStartNotAllowedException
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.UserManager
import androidx.annotation.RequiresApi
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * BootReceiver
 *
 * Automatically restarts ResQnetWakeService after device reboot, unlock, or app update
 * so locked-screen wake-phrase protection resumes without user interaction.
 */
class BootReceiver : BroadcastReceiver() {

    companion object {
        private const val NOTIFICATION_ID_BOOT_RESUME = 1044
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED ||
            action == Intent.ACTION_LOCKED_BOOT_COMPLETED ||
            action == "android.intent.action.QUICKBOOT_POWERON" ||
            action == Intent.ACTION_USER_UNLOCKED ||
            action == Intent.ACTION_MY_PACKAGE_REPLACED
        ) {
            var postedResumeNotification = false

            if (isServiceEnabled(context)) {
                val serviceIntent = Intent(context, ResQnetWakeService::class.java)
                try {
                    ContextCompat.startForegroundService(context, serviceIntent)
                } catch (e: Exception) {
                    if (isFgsStartRestricted(e) || e is SecurityException || e is IllegalStateException) {
                        // Android 14/15 may block microphone FGS start from background boot/update broadcasts.
                        // Post a discreet silent notification launching MainActivity so tapping resumes protection.
                        postDiscreetResumeNotification(context)
                        postedResumeNotification = true
                    }
                }
            }

            if (hasGuardianMonitorConfig(context)) {
                val guardianIntent = Intent(context, GuardianAlertService::class.java)
                guardianIntent.action = GuardianAlertService.ACTION_START_MONITOR
                try {
                    ContextCompat.startForegroundService(context, guardianIntent)
                } catch (e: Exception) {
                    if (!postedResumeNotification &&
                        (isFgsStartRestricted(e) || e is SecurityException || e is IllegalStateException)
                    ) {
                        postDiscreetResumeNotification(context)
                    }
                }
            }
        }
    }

    private fun isServiceEnabled(context: Context): Boolean {
        val userManager = context.getSystemService(UserManager::class.java)
        val isUnlocked = userManager?.isUserUnlocked ?: true

        if (isUnlocked) {
            try {
                val cePrefs = context.getSharedPreferences(
                    ResQnetWakeService.PREFS_NAME,
                    Context.MODE_PRIVATE
                )
                return cePrefs.getBoolean(ResQnetWakeService.KEY_SERVICE_ENABLED, true)
            } catch (_: IllegalStateException) {
                // Credential-encrypted storage still locked; fall back to device-protected storage.
            }
        }

        return try {
            val dpContext = context.createDeviceProtectedStorageContext()
            val dpPrefs = dpContext.getSharedPreferences(
                ResQnetWakeService.PREFS_NAME,
                Context.MODE_PRIVATE
            )
            dpPrefs.getBoolean(ResQnetWakeService.KEY_SERVICE_ENABLED, true)
        } catch (_: Exception) {
            true
        }
    }

    private fun hasGuardianMonitorConfig(context: Context): Boolean {
        val userManager = context.getSystemService(UserManager::class.java)
        val isUnlocked = userManager?.isUserUnlocked ?: true

        if (isUnlocked) {
            try {
                val cePrefs = context.getSharedPreferences(
                    ResQnetWakeService.PREFS_NAME,
                    Context.MODE_PRIVATE
                )
                val topic = cePrefs.getString(GuardianAlertService.KEY_GUARDIAN_NTFY_TOPIC, "")?.trim().orEmpty()
                val token = cePrefs.getString(GuardianAlertService.KEY_GUARDIAN_TRACK_TOKEN, "")?.trim().orEmpty()
                if (topic.isNotEmpty() || token.isNotEmpty()) return true
            } catch (_: IllegalStateException) {
                // Credential-encrypted storage still locked; fall back to device-protected storage.
            }
        }

        return try {
            val dpContext = context.createDeviceProtectedStorageContext()
            val dpPrefs = dpContext.getSharedPreferences(
                ResQnetWakeService.PREFS_NAME,
                Context.MODE_PRIVATE
            )
            val topic = dpPrefs.getString(GuardianAlertService.KEY_GUARDIAN_NTFY_TOPIC, "")?.trim().orEmpty()
            val token = dpPrefs.getString(GuardianAlertService.KEY_GUARDIAN_TRACK_TOKEN, "")?.trim().orEmpty()
            topic.isNotEmpty() || token.isNotEmpty()
        } catch (_: Exception) {
            false
        }
    }

    private fun isFgsStartRestricted(error: Exception): Boolean {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            isForegroundServiceStartNotAllowedApi31(error)
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun isForegroundServiceStartNotAllowedApi31(error: Exception): Boolean {
        return error is ForegroundServiceStartNotAllowedException
    }

    private fun postDiscreetResumeNotification(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ActivityCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }

        try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    ResQnetWakeService.CHANNEL_ID,
                    "Device Health & Battery",
                    NotificationManager.IMPORTANCE_MIN
                ).apply {
                    description = "Background battery optimization monitor"
                    setShowBadge(false)
                    setSound(null, null)
                    enableVibration(false)
                    enableLights(false)
                }
                manager.createNotificationChannel(channel)
            }

            val launchIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pendingIntent = PendingIntent.getActivity(
                context,
                NOTIFICATION_ID_BOOT_RESUME,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val notification = NotificationCompat.Builder(context, ResQnetWakeService.CHANNEL_ID)
                .setContentTitle("Device Health Monitor")
                .setContentText("Tap to resume battery optimization")
                .setSmallIcon(android.R.drawable.ic_lock_idle_charging)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setSilent(true)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build()

            manager.notify(NOTIFICATION_ID_BOOT_RESUME, notification)
        } catch (_: SecurityException) {
            // Notification permission unavailable
        } catch (_: Exception) {
        }
    }
}
