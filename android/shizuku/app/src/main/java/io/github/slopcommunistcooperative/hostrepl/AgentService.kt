package io.github.slopcommunistcooperative.hostrepl

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import org.json.JSONObject
import rikka.shizuku.Shizuku
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

enum class AgentState {
    STOPPED,
    WAITING_SHIZUKU,
    NEED_PERMISSION,
    CONNECTING,
    RUNNING,
    ERROR,
}

class AgentService : Service() {
    data class Snapshot(val state: AgentState, val message: String, val logs: String)

    inner class LocalBinder : Binder() {
        fun getService(): AgentService = this@AgentService
    }

    private val binder = LocalBinder()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<(Snapshot) -> Unit>()
    private val io: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "host-repl-agent-io").apply { isDaemon = true }
    }

    private var state = AgentState.STOPPED
    private var message = ""
    private var logs = ""
    private var desiredRunning = false
    private var remote: IHostReplAgentService? = null
    private var bindingInProgress = false
    private var pollScheduled = false
    private var foregroundStarted = false
    private var destroyed = false
    @Volatile private var lifecycleGen = 0

    private val userServiceArgs: Shizuku.UserServiceArgs by lazy {
        Shizuku.UserServiceArgs(ComponentName(packageName, HostReplUserService::class.java.name))
            .daemon(true)
            .tag("host-repl-agent")
            .version(BuildConfig.VERSION_CODE)
            .debuggable(BuildConfig.DEBUG)
            .processNameSuffix("agent")
    }

    private val binderReceivedListener = Shizuku.OnBinderReceivedListener {
        mainHandler.post {
            if (destroyed) return@post
            if (desiredRunning) tryBindNow()
        }
    }

    private val binderDeadListener = Shizuku.OnBinderDeadListener {
        mainHandler.post {
            if (destroyed) return@post
            bindingInProgress = false
            remote = null
            pollScheduled = false
            mainHandler.removeCallbacks(pollRunnable)
            mainHandler.removeCallbacks(retryRunnable)
            mainHandler.removeCallbacks(bindTimeoutRunnable)
            if (desiredRunning) {
                setState(AgentState.WAITING_SHIZUKU, getString(R.string.state_waiting_shizuku))
            } else {
                setState(AgentState.STOPPED, getString(R.string.state_stopped))
            }
        }
    }

    private val permissionResultListener =
        Shizuku.OnRequestPermissionResultListener { _, grantResult ->
            mainHandler.post {
                if (destroyed) return@post
                if (grantResult == PackageManager.PERMISSION_GRANTED) {
                    if (desiredRunning) tryBindNow()
                } else if (desiredRunning) {
                    setState(
                        AgentState.NEED_PERMISSION,
                        getString(R.string.state_permission_denied),
                    )
                }
            }
        }

    private val retryRunnable = Runnable { tryBindNow() }

    private val bindTimeoutRunnable = Runnable {
        if (!bindingInProgress || destroyed || !desiredRunning) return@Runnable
        bindingInProgress = false
        setState(
            AgentState.ERROR,
            getString(R.string.state_bind_failed, "timeout"),
        )
        scheduleRetry()
    }

    private val pollRunnable = Runnable {
        pollScheduled = false
        val currentRemote = remote
        if (!desiredRunning || destroyed || currentRemote == null) return@Runnable
        io.execute {
            val statusJson = try {
                JSONObject(currentRemote.status())
            } catch (_: Throwable) {
                null
            }
            val logText = try {
                currentRemote.logs(200)
            } catch (_: Throwable) {
                null
            }
            mainHandler.post {
                if (destroyed || !desiredRunning || remote !== currentRemote) return@post
                if (logText != null) logs = logText
                if (statusJson != null) {
                    applyStatus(statusJson)
                } else {
                    publish()
                }
                schedulePoll()
            }
        }
    }

    private val userServiceConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            mainHandler.removeCallbacks(bindTimeoutRunnable)
            bindingInProgress = false
            if (destroyed || !desiredRunning) return
            if (service == null || !service.pingBinder()) {
                setState(
                    AgentState.ERROR,
                    getString(R.string.state_bind_failed, "empty binder"),
                )
                scheduleRetry()
                return
            }
            val currentRemote = IHostReplAgentService.Stub.asInterface(service)
            remote = currentRemote
            requestStart(currentRemote)
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            mainHandler.removeCallbacks(bindTimeoutRunnable)
            bindingInProgress = false
            remote = null
            pollScheduled = false
            mainHandler.removeCallbacks(pollRunnable)
            if (desiredRunning && !destroyed) {
                setState(AgentState.CONNECTING, getString(R.string.state_connecting))
                scheduleRetry()
            }
        }

        override fun onBindingDied(name: ComponentName?) {
            onServiceDisconnected(name)
        }

        override fun onNullBinding(name: ComponentName?) {
            mainHandler.removeCallbacks(bindTimeoutRunnable)
            bindingInProgress = false
            if (desiredRunning && !destroyed) {
                setState(
                    AgentState.ERROR,
                    getString(R.string.state_bind_failed, "null binding"),
                )
                scheduleRetry()
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        desiredRunning = AgentConfigStore.isRunRequested(this)
        createNotificationChannel()
        Shizuku.addBinderReceivedListenerSticky(binderReceivedListener)
        Shizuku.addBinderDeadListener(binderDeadListener)
        Shizuku.addRequestPermissionResultListener(permissionResultListener)
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            desiredRunning = false
            AgentConfigStore.setRunRequested(this, false)
            stopAgentInternal()
            return START_NOT_STICKY
        }

        desiredRunning = AgentConfigStore.isRunRequested(this)
        if (!desiredRunning) {
            if (foregroundStarted) {
                try {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                } catch (_: Throwable) {
                }
                foregroundStarted = false
            }
            setState(AgentState.STOPPED, getString(R.string.state_stopped))
            stopSelf()
            return START_NOT_STICKY
        }

        if (!startForegroundCompat()) {
            desiredRunning = false
            AgentConfigStore.setRunRequested(this, false)
            setState(
                AgentState.ERROR,
                getString(R.string.state_start_failed, "foreground service failed"),
            )
            stopSelf()
            return START_NOT_STICKY
        }
        lifecycleGen += 1
        val currentRemote = remote
        if (currentRemote != null) {
            requestStart(currentRemote)
        } else {
            tryBindNow()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        destroyed = true
        mainHandler.removeCallbacks(pollRunnable)
        mainHandler.removeCallbacks(retryRunnable)
        mainHandler.removeCallbacks(bindTimeoutRunnable)
        try {
            Shizuku.removeBinderReceivedListener(binderReceivedListener)
            Shizuku.removeBinderDeadListener(binderDeadListener)
            Shizuku.removeRequestPermissionResultListener(permissionResultListener)
        } catch (_: Throwable) {
        }
        io.shutdownNow()
        super.onDestroy()
    }

    fun addListener(listener: (Snapshot) -> Unit) {
        listeners.add(listener)
        val current = snapshot()
        if (Looper.myLooper() == Looper.getMainLooper()) {
            try {
                listener(current)
            } catch (_: Throwable) {
            }
        } else {
            mainHandler.post {
                try {
                    listener(current)
                } catch (_: Throwable) {
                }
            }
        }
    }

    fun removeListener(listener: (Snapshot) -> Unit) {
        listeners.remove(listener)
    }

    fun snapshot(): Snapshot =
        Snapshot(state, message.ifEmpty { getString(R.string.state_stopped) }, logs)

    fun onPermissionGranted() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { onPermissionGranted() }
            return
        }
        if (desiredRunning && !destroyed) tryBindNow()
    }

    fun stopAgent() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { stopAgent() }
            return
        }
        AgentConfigStore.setRunRequested(this, false)
        stopAgentInternal()
    }

    private fun stopAgentInternal() {
        desiredRunning = false
        val stopGen = ++lifecycleGen
        mainHandler.removeCallbacks(pollRunnable)
        mainHandler.removeCallbacks(retryRunnable)
        mainHandler.removeCallbacks(bindTimeoutRunnable)
        pollScheduled = false
        bindingInProgress = false
        val currentRemote = remote
        remote = null
        if (foregroundStarted) {
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (_: Throwable) {
            }
            foregroundStarted = false
        }
        setState(AgentState.STOPPED, getString(R.string.state_stopped))
        Thread({
            if (lifecycleGen != stopGen) return@Thread
            if (currentRemote != null) {
                try {
                    currentRemote.stop()
                } catch (_: Throwable) {
                }
            }
            if (lifecycleGen != stopGen) return@Thread
            try {
                Shizuku.unbindUserService(userServiceArgs, userServiceConnection, true)
            } catch (_: Throwable) {
            }
            mainHandler.post {
                if (lifecycleGen == stopGen && !desiredRunning && !destroyed) stopSelf()
            }
        }, "host-repl-agent-stop").apply {
            isDaemon = true
            start()
        }
    }

    private fun tryBindNow() {
        if (destroyed || !desiredRunning) return
        if (remote != null || bindingInProgress) return
        try {
            if (!Shizuku.pingBinder()) {
                setState(AgentState.WAITING_SHIZUKU, getString(R.string.state_waiting_shizuku))
                return
            }
            if (Shizuku.isPreV11()) {
                setState(AgentState.ERROR, getString(R.string.state_shizuku_too_old))
                return
            }
            val granted = Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                setState(AgentState.NEED_PERMISSION, getString(R.string.state_need_permission))
                return
            }
        } catch (_: Throwable) {
            setState(AgentState.WAITING_SHIZUKU, getString(R.string.state_waiting_shizuku))
            scheduleRetry()
            return
        }

        bindingInProgress = true
        mainHandler.removeCallbacks(bindTimeoutRunnable)
        mainHandler.postDelayed(bindTimeoutRunnable, BIND_TIMEOUT_MS)
        setState(AgentState.CONNECTING, getString(R.string.state_connecting))
        try {
            Shizuku.bindUserService(userServiceArgs, userServiceConnection)
        } catch (t: Throwable) {
            mainHandler.removeCallbacks(bindTimeoutRunnable)
            bindingInProgress = false
            setState(
                AgentState.ERROR,
                getString(R.string.state_bind_failed, t.message ?: t.javaClass.simpleName),
            )
            scheduleRetry()
        }
    }

    private fun scheduleRetry() {
        if (destroyed || !desiredRunning) return
        mainHandler.removeCallbacks(retryRunnable)
        mainHandler.postDelayed(retryRunnable, RETRY_INTERVAL_MS)
    }

    private fun schedulePoll() {
        if (destroyed || !desiredRunning || pollScheduled || remote == null) return
        pollScheduled = true
        mainHandler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
    }

    private fun requestStart(currentRemote: IHostReplAgentService) {
        val config = AgentConfigStore.load(this)
        setState(AgentState.CONNECTING, getString(R.string.state_starting_agent))
        io.execute {
            val result = try {
                JSONObject(
                    currentRemote.start(
                        config.hubUrl,
                        config.nodeToken,
                        config.nodeId,
                        config.transport,
                        config.insecure,
                    ),
                )
            } catch (t: Throwable) {
                Log.w(TAG, "start call failed", t)
                null
            }
            mainHandler.post {
                if (destroyed || !desiredRunning || remote !== currentRemote) return@post
                if (result == null) {
                    setState(
                        AgentState.ERROR,
                        getString(R.string.state_start_failed, "IPC error"),
                    )
                    schedulePoll()
                    return@post
                }
                if (!result.optBoolean("ok", false)) {
                    val error = result.optString("error", "unknown")
                    setState(
                        AgentState.ERROR,
                        getString(R.string.state_start_failed, error),
                    )
                    schedulePoll()
                    return@post
                }
                applyStatus(result)
                schedulePoll()
            }
        }
    }

    private fun applyStatus(statusJson: JSONObject) {
        val running = statusJson.optBoolean("running", false)
        val starting = statusJson.optBoolean("starting", false)
        if (running) {
            setState(
                AgentState.RUNNING,
                getString(R.string.state_running_detail),
            )
        } else if (state != AgentState.ERROR) {
            val text = if (starting) {
                getString(R.string.state_starting_agent)
            } else {
                getString(R.string.state_agent_not_running)
            }
            setState(AgentState.CONNECTING, text)
        } else {
            publish()
        }
    }

    private fun setState(newState: AgentState, newMessage: String) {
        state = newState
        message = newMessage
        publish()
    }

    private fun publish() {
        val current = snapshot()
        for (listener in listeners) {
            try {
                listener(current)
            } catch (_: Throwable) {
            }
        }
        if (foregroundStarted && !destroyed) {
            try {
                getSystemService(NotificationManager::class.java)
                    .notify(NOTIFICATION_ID, buildNotification())
            } catch (_: Throwable) {
            }
        }
    }

    private fun startForegroundCompat(): Boolean {
        val notification = buildNotification()
        return try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundStarted = true
            true
        } catch (t: Throwable) {
            Log.e(TAG, "startForeground failed", t)
            foregroundStarted = false
            false
        }
    }

    private fun createNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            NOTIFICATION_CHANNEL_ID,
            getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        )
        channel.description = getString(R.string.notification_channel_description)
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, AgentService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopAction = Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_stop),
            getString(R.string.action_stop),
            stopIntent,
        ).build()
        val text = message.ifEmpty { getString(R.string.notification_text_idle) }
        return Notification.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_agent)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(contentIntent)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .addAction(stopAction)
            .build()
    }

    companion object {
        private const val TAG = "HostReplAgentSvc"
        const val ACTION_START =
            "io.github.slopcommunistcooperative.hostrepl.action.START"
        const val ACTION_STOP =
            "io.github.slopcommunistcooperative.hostrepl.action.STOP"
        private const val NOTIFICATION_CHANNEL_ID = "host_repl_agent"
        private const val NOTIFICATION_ID = 1001
        private const val POLL_INTERVAL_MS = 2000L
        private const val RETRY_INTERVAL_MS = 2000L
        private const val BIND_TIMEOUT_MS = 10_000L

        fun start(context: Context) {
            context.startForegroundService(
                Intent(context, AgentService::class.java).setAction(ACTION_START),
            )
        }
    }
}
