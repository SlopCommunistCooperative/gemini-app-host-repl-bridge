package io.github.slopcommunistcooperative.hostrepl

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        if (!AgentConfigStore.isRunRequested(context)) return
        try {
            AgentService.start(context)
        } catch (t: Throwable) {
            Log.w("HostReplBoot", "Could not start agent foreground service at boot", t)
        }
    }
}
