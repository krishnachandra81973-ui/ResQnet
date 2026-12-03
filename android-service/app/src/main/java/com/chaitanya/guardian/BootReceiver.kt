package com.chaitanya.guardian

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/**
 * BootReceiver
 *
 * Automatically restarts ChaitanyaWakeService after device reboot or quick-boot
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
                ChaitanyaWakeService.PREFS_NAME,
                Context.MODE_PRIVATE
            )
            val enabled = prefs.getBoolean(ChaitanyaWakeService.KEY_SERVICE_ENABLED, true)
            if (enabled) {
                val serviceIntent = Intent(context, ChaitanyaWakeService::class.java)
                ContextCompat.startForegroundService(context, serviceIntent)
            }
        }
    }
}
