package io.github.slopcommunistcooperative.hostrepl

import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.IBinder
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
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

    sealed class PairingState {
        data object Idle : PairingState()
        data object Authorizing : PairingState()
        data class SelectingNode(val session: OAuthPairingSession) : PairingState()
        data object Submitting : PairingState()
    }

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

    private val _pairingState = MutableStateFlow<PairingState>(PairingState.Idle)
    val pairingState: StateFlow<PairingState> = _pairingState.asStateFlow()

    private var pairingJob: Job? = null
    private var activeLoopback: java.net.ServerSocket? = null
    private var activeSession: OAuthPairingSession? = null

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

    fun beginOAuthPairing(
        rawHubUrl: String,
        openBrowser: (String) -> Unit,
        onError: (String) -> Unit,
    ) {
        if (_pairingState.value != PairingState.Idle) return
        val hubUrl = try {
            OAuthPairingClient.normalizeHubUrl(rawHubUrl)
        } catch (t: Throwable) {
            onError(t.message ?: app.getString(R.string.error_hub_url))
            return
        }
        _pairingState.value = PairingState.Authorizing
        pairingJob = viewModelScope.launch {
            var socket: java.net.ServerSocket? = null
            try {
                val metadata = withContext(Dispatchers.IO) {
                    OAuthPairingClient.discoverMetadata(hubUrl)
                }
                socket = withContext(Dispatchers.IO) {
                    OAuthPairingClient.openLoopbackSocket()
                }
                activeLoopback = socket
                val redirectUri = Uri.Builder()
                    .scheme("http")
                    .encodedAuthority("127.0.0.1:${socket.localPort}")
                    .path("/callback")
                    .build()
                    .toString()
                val clientId = withContext(Dispatchers.IO) {
                    OAuthPairingClient.registerClient(metadata.registrationEndpoint, redirectUri)
                }
                val state = OAuthPairingClient.randomUrlSafe(24)
                val verifier = OAuthPairingClient.randomUrlSafe(48)
                val challenge = OAuthPairingClient.pkceChallengeS256(verifier)
                val authorizeUrl = OAuthPairingClient.buildAuthorizeUrl(
                    authorizationEndpoint = metadata.authorizationEndpoint,
                    clientId = clientId,
                    redirectUri = redirectUri,
                    state = state,
                    codeChallenge = challenge,
                )
                openBrowser(authorizeUrl)
                val code = withContext(Dispatchers.IO) {
                    OAuthPairingClient.awaitAuthorizationCode(socket, state)
                }
                val accessToken = withContext(Dispatchers.IO) {
                    OAuthPairingClient.exchangeCode(
                        tokenEndpoint = metadata.tokenEndpoint,
                        clientId = clientId,
                        code = code,
                        redirectUri = redirectUri,
                        codeVerifier = verifier,
                    )
                }
                val nodes = try {
                    withContext(Dispatchers.IO) {
                        OAuthPairingClient.listNodes(hubUrl, accessToken)
                    }
                } catch (t: Throwable) {
                    withContext(Dispatchers.IO) {
                        OAuthPairingClient.revokeAccessTokenQuietly(
                            OAuthPairingSession(hubUrl, clientId, accessToken, metadata.revocationEndpoint, emptyList()),
                        )
                    }
                    throw t
                }
                val session = OAuthPairingSession(
                    hubUrl = hubUrl,
                    clientId = clientId,
                    accessToken = accessToken,
                    revocationEndpoint = metadata.revocationEndpoint,
                    nodes = nodes,
                )
                activeSession = session
                _pairingState.value = PairingState.SelectingNode(session)
            } catch (t: Throwable) {
                if (t !is kotlinx.coroutines.CancellationException) {
                    _pairingState.value = PairingState.Idle
                    onError(app.getString(R.string.pairing_error_generic, t.message ?: t.javaClass.simpleName))
                }
            } finally {
                runCatching { socket?.close() }
                if (activeLoopback === socket) activeLoopback = null
            }
        }
    }

    fun createPairedNode(
        nodeId: String,
        onSuccess: (PairResult) -> Unit,
        onError: (String) -> Unit,
    ) {
        completePairing(
            action = { session -> OAuthPairingClient.createNode(session.hubUrl, session.accessToken, nodeId) },
            onSuccess = onSuccess,
            onError = onError,
        )
    }

    fun bindExistingNode(
        nodeId: String,
        onSuccess: (PairResult) -> Unit,
        onError: (String) -> Unit,
    ) {
        completePairing(
            action = { session -> OAuthPairingClient.rotateNodeToken(session.hubUrl, session.accessToken, nodeId) },
            onSuccess = onSuccess,
            onError = onError,
        )
    }

    private fun completePairing(
        action: (OAuthPairingSession) -> PairResult,
        onSuccess: (PairResult) -> Unit,
        onError: (String) -> Unit,
    ) {
        val session = activeSession ?: return
        _pairingState.value = PairingState.Submitting
        viewModelScope.launch {
            try {
                val result = withContext(Dispatchers.IO) {
                    try {
                        action(session)
                    } finally {
                        OAuthPairingClient.revokeAccessTokenQuietly(session)
                    }
                }
                activeSession = null
                _pairingState.value = PairingState.Idle
                onSuccess(result)
            } catch (t: Throwable) {
                activeSession = null
                _pairingState.value = PairingState.Idle
                onError(app.getString(R.string.pairing_error_generic, t.message ?: t.javaClass.simpleName))
            }
        }
    }

    fun cancelPairing() {
        pairingJob?.cancel()
        pairingJob = null
        runCatching { activeLoopback?.close() }
        activeLoopback = null
        val session = activeSession
        activeSession = null
        _pairingState.value = PairingState.Idle
        if (session != null) {
            viewModelScope.launch(Dispatchers.IO) {
                OAuthPairingClient.revokeAccessTokenQuietly(session)
            }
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
        cancelPairing()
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
