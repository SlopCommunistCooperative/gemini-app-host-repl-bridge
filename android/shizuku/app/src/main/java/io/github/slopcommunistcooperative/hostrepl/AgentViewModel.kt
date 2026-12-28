package io.github.slopcommunistcooperative.hostrepl

import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.IBinder
import androidx.lifecycle.AndroidViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import rikka.shizuku.Shizuku

class AgentViewModel(application: Application) : AndroidViewModel(application) {
    data class ShizukuStatus(
        val available: Boolean = false,
        val preV11: Boolean = false,
        val permissionGranted: Boolean = false,
        val uid: Int = -1,
        val version: Int = -1,
    )

    private val app: Application = application
    private val _snapshot = MutableStateFlow(
        AgentService.Snapshot(
            AgentState.STOPPED,
            app.getString(R.string.state_stopped),
            "",
        ),
    )
    val snapshot: StateFlow<AgentService.Snapshot> = _snapshot.asStateFlow()

    private val _shizuku = MutableStateFlow(ShizukuStatus())
    val shizuku: StateFlow<ShizukuStatus> = _shizuku.asStateFlow()

    private var service: AgentService? = null
    private var bound = false

    private val snapshotListener: (AgentService.Snapshot) -> Unit = { snapshot ->
        _snapshot.value = snapshot
    }

    private val serviceConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val local = binder as? AgentService.LocalBinder ?: return
            val svc = local.getService()
            service = svc
            svc.addListener(snapshotListener)
            _snapshot.value = svc.snapshot()
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            service?.removeListener(snapshotListener)
            service = null
        }
    }

    private val binderReceivedListener = Shizuku.OnBinderReceivedListener {
        refreshShizuku()
    }

    private val binderDeadListener = Shizuku.OnBinderDeadListener {
        refreshShizuku()
    }

    private val permissionResultListener =
        Shizuku.OnRequestPermissionResultListener { _, grantResult ->
            if (grantResult == PackageManager.PERMISSION_GRANTED) {
                service?.onPermissionGranted()
            }
            refreshShizuku()
        }

    init {
        bound = app.bindService(
            Intent(app, AgentService::class.java),
            serviceConnection,
            Context.BIND_AUTO_CREATE,
        )
        if (AgentConfigStore.isRunRequested(app)) {
            try {
                AgentService.start(app)
            } catch (_: Throwable) {
            }
        }
        Shizuku.addBinderReceivedListenerSticky(binderReceivedListener)
        Shizuku.addBinderDeadListener(binderDeadListener)
        Shizuku.addRequestPermissionResultListener(permissionResultListener)
        refreshShizuku()
    }

    fun refreshShizuku() {
        var available = false
        var preV11 = false
        var granted = false
        var uid = -1
        var version = -1
        try {
            if (Shizuku.pingBinder()) {
                available = true
                preV11 = Shizuku.isPreV11()
                if (!preV11) {
                    granted = Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
                    uid = Shizuku.getUid()
                    version = Shizuku.getVersion()
                }
            }
        } catch (_: Throwable) {
            available = false
        }
        _shizuku.value = ShizukuStatus(
            available = available,
            preV11 = preV11,
            permissionGranted = granted,
            uid = uid,
            version = version,
        )
    }

    fun requestShizukuPermission(): String? {
        return try {
            if (!Shizuku.pingBinder()) {
                return app.getString(R.string.state_waiting_shizuku)
            }
            if (Shizuku.isPreV11()) {
                return app.getString(R.string.state_shizuku_too_old)
            }
            Shizuku.requestPermission(REQUEST_CODE_SHIZUKU)
            null
        } catch (t: Throwable) {
            app.getString(R.string.state_binder_error, t.message ?: t.javaClass.simpleName)
        }
    }

    fun saveDraft(config: AgentConfig) {
        AgentConfigStore.save(app, config)
    }

    fun startAgent(config: AgentConfig): String? {
        AgentConfigStore.save(app, config)
        AgentConfigStore.setRunRequested(app, true)
        return try {
            AgentService.start(app)
            null
        } catch (t: Throwable) {
            AgentConfigStore.setRunRequested(app, false)
            app.getString(R.string.state_binder_error, t.message ?: t.javaClass.simpleName)
        }
    }

    fun stopAgent() {
        AgentConfigStore.setRunRequested(app, false)
        val svc = service
        if (svc != null) {
            svc.stopAgent()
        } else {
            try {
                app.startService(
                    Intent(app, AgentService::class.java).setAction(AgentService.ACTION_STOP),
                )
            } catch (_: Throwable) {
            }
        }
    }

    override fun onCleared() {
        service?.removeListener(snapshotListener)
        service = null
        if (bound) {
            app.unbindService(serviceConnection)
            bound = false
        }
        try {
            Shizuku.removeBinderReceivedListener(binderReceivedListener)
            Shizuku.removeBinderDeadListener(binderDeadListener)
            Shizuku.removeRequestPermissionResultListener(permissionResultListener)
        } catch (_: Throwable) {
        }
        super.onCleared()
    }

    private companion object {
        const val REQUEST_CODE_SHIZUKU = 1001
    }
}
