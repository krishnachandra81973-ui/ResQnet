package com.chaitanya.guardian

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/**
 * BootReceiver
 *
 * Automatically restarts ResQnetWakeService after device reboot or quick-boot
 * so locked-screen wake-phrase protection resumes without user interaction.
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED ||
            action == Intent.ACTION_LOCKED_BOOT_COMPLETED ||
            action == "android.intent.action.QUICKBOOT_POWERON"
        ) {
            val prefs = context.getSharedPreferences(
                ResQnetWakeService.PREFS_NAME,
                Context.MODE_PRIVATE
            )
            val enabled = prefs.getBoolean(ResQnetWakeService.KEY_SERVICE_ENABLED, true)
            if (enabled) {
                try {
                    val serviceIntent = Intent(context, ResQnetWakeService::class.java)
                    ContextCompat.startForegroundService(context, serviceIntent)
                } catch (_: Exception) {
                    // Android 14/15 may block microphone FGS start from BOOT_COMPLETED
                }
            }
        }
    }
}
