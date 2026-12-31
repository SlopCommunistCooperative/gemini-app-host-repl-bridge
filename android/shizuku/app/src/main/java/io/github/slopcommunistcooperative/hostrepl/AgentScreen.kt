package io.github.slopcommunistcooperative.hostrepl

import android.Manifest
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.TextButton
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Devices
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.launch

@Composable
fun AgentRoute(viewModel: AgentViewModel = viewModel()) {
    val context = LocalContext.current
    val snapshot by viewModel.snapshot.collectAsStateWithLifecycle()
    val shizuku by viewModel.shizuku.collectAsStateWithLifecycle()
    val pairingState by viewModel.pairingState.collectAsStateWithLifecycle()

    val initialConfig = remember(context) { AgentConfigStore.load(context) }
    var hubUrl by rememberSaveable { mutableStateOf(initialConfig.hubUrl) }
    val nodeTokenState = rememberTextFieldState(initialConfig.nodeToken)
    val nodeTokenText = nodeTokenState.text.toString()
    var nodeId by rememberSaveable { mutableStateOf(initialConfig.nodeId) }
    var transportIndex by rememberSaveable {
        mutableIntStateOf(
            AgentConfigStore.TRANSPORTS.indexOf(initialConfig.transport).coerceAtLeast(0),
        )
    }
    var insecure by rememberSaveable { mutableStateOf(initialConfig.insecure) }
    var tokenVisible by rememberSaveable { mutableStateOf(false) }
    var hubUrlError by rememberSaveable { mutableStateOf(false) }
    var nodeTokenError by rememberSaveable { mutableStateOf(false) }
    var notificationAsked by rememberSaveable { mutableStateOf(false) }
    var showOutput by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(nodeTokenText) {
        if (nodeTokenError && nodeTokenText.isNotBlank()) {
            nodeTokenError = false
        }
    }

    LaunchedEffect(hubUrl, nodeTokenText, nodeId, transportIndex, insecure) {
        viewModel.saveDraft(
            AgentConfig(
                hubUrl = hubUrl,
                nodeToken = nodeTokenText,
                nodeId = nodeId,
                transport = AgentConfigStore.TRANSPORTS[transportIndex],
                insecure = insecure,
            ),
        )
    }

    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) {
        notificationAsked = true
    }

    fun askForNotifications() {
        if (
            Build.VERSION.SDK_INT >= 33 &&
            !notificationAsked &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            notificationAsked = true
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    LaunchedEffect(shizuku.permissionGranted, snapshot.state) {
        if (
            shizuku.permissionGranted &&
            snapshot.state != AgentState.STOPPED &&
            snapshot.state != AgentState.NEED_PERMISSION
        ) {
            askForNotifications()
        }
    }

    BackHandler(enabled = showOutput) { showOutput = false }

    val selecting = pairingState as? AgentViewModel.PairingState.SelectingNode
    if (selecting != null) {
        NodePairingDialog(
            session = selecting.session,
            defaultNodeId = remember(selecting.session.hubUrl) {
                nodeId.trim().ifBlank { OAuthPairingClient.defaultNodeId() }
            },
            onCreateNode = { newId ->
                viewModel.createPairedNode(
                    nodeId = newId,
                    onSuccess = { res ->
                        hubUrl = res.hubUrl
                        nodeId = res.nodeId
                        nodeTokenState.edit { replace(0, length, res.nodeToken) }
                        hubUrlError = false
                        nodeTokenError = false
                        scope.launch {
                            snackbarHostState.showSnackbar(
                                context.getString(R.string.pairing_success, res.nodeId),
                            )
                        }
                    },
                    onError = { msg ->
                        scope.launch { snackbarHostState.showSnackbar(msg) }
                    },
                )
            },
            onBindExisting = { existingId ->
                viewModel.bindExistingNode(
                    nodeId = existingId,
                    onSuccess = { res ->
                        hubUrl = res.hubUrl
                        nodeId = res.nodeId
                        nodeTokenState.edit { replace(0, length, res.nodeToken) }
                        hubUrlError = false
                        nodeTokenError = false
                        scope.launch {
                            snackbarHostState.showSnackbar(
                                context.getString(R.string.pairing_success, res.nodeId),
                            )
                        }
                    },
                    onError = { msg ->
                        scope.launch { snackbarHostState.showSnackbar(msg) }
                    },
                )
            },
            onDismiss = { viewModel.cancelPairing() },
        )
    }

    AnimatedContent(
        targetState = showOutput,
        transitionSpec = {
            if (targetState) {
                (slideInHorizontally(animationSpec = tween(300)) { it / 4 } + fadeIn(tween(220))) togetherWith
                    (slideOutHorizontally(animationSpec = tween(300)) { -it / 4 } + fadeOut(tween(180)))
            } else {
                (slideInHorizontally(animationSpec = tween(300)) { -it / 4 } + fadeIn(tween(220))) togetherWith
                    (slideOutHorizontally(animationSpec = tween(300)) { it / 4 } + fadeOut(tween(180)))
            }
        },
        label = "agent-screen-transition",
    ) { outputVisible ->
        if (outputVisible) {
            LogsScreen(
                logs = snapshot.logs,
                onBack = { showOutput = false },
            )
        } else {
            AgentScreen(
            hubUrl = hubUrl,
            onHubUrlChange = {
                hubUrl = it
                hubUrlError = false
            },
            hubUrlError = hubUrlError,
            nodeTokenState = nodeTokenState,
            nodeTokenError = nodeTokenError,
            nodeId = nodeId,
            onNodeIdChange = { nodeId = it },
            transport = AgentConfigStore.TRANSPORTS[transportIndex],
            onTransportChange = { mode ->
                transportIndex = AgentConfigStore.TRANSPORTS.indexOf(mode).coerceAtLeast(0)
            },
            insecure = insecure,
            onInsecureChange = { insecure = it },
            tokenVisible = tokenVisible,
            onTokenVisibleChange = { tokenVisible = it },
            snapshot = snapshot,
            shizuku = shizuku,
            snackbarHostState = snackbarHostState,
            onGrantClick = {
                viewModel.requestShizukuPermission()?.let { message ->
                    scope.launch { snackbarHostState.showSnackbar(message) }
                }
            },
            onStartClick = {
                val url = hubUrl.trim()
                val token = nodeTokenText.trim()
                hubUrlError = !url.startsWith("http://") && !url.startsWith("https://")
                nodeTokenError = token.isEmpty()
                if (!hubUrlError && !nodeTokenError) {
                    val config = AgentConfig(
                        hubUrl = url,
                        nodeToken = token,
                        nodeId = nodeId.trim(),
                        transport = AgentConfigStore.TRANSPORTS[transportIndex],
                        insecure = insecure,
                    )
                    val error = viewModel.startAgent(config)
                    if (error != null) {
                        scope.launch { snackbarHostState.showSnackbar(error) }
                    } else if (shizuku.available && !shizuku.permissionGranted) {
                        viewModel.requestShizukuPermission()?.let { message ->
                            scope.launch { snackbarHostState.showSnackbar(message) }
                        }
                    } else {
                        askForNotifications()
                    }
                }
            },
                onStopClick = { viewModel.stopAgent() },
                onShowOutputClick = { showOutput = true },
                pairingBusy = pairingState != AgentViewModel.PairingState.Idle,
                onPairClick = {
                    val trimmed = hubUrl.trim()
                    if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
                        hubUrlError = true
                    } else {
                        viewModel.beginOAuthPairing(
                            rawHubUrl = trimmed,
                            openBrowser = { authUrl ->
                                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(authUrl))
                                context.startActivity(intent)
                            },
                            onError = { message ->
                                scope.launch { snackbarHostState.showSnackbar(message) }
                            },
                        )
                    }
                },
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentScreen(
    hubUrl: String,
    onHubUrlChange: (String) -> Unit,
    hubUrlError: Boolean,
    nodeTokenState: TextFieldState,
    nodeTokenError: Boolean,
    nodeId: String,
    onNodeIdChange: (String) -> Unit,
    transport: String,
    onTransportChange: (String) -> Unit,
    insecure: Boolean,
    onInsecureChange: (Boolean) -> Unit,
    tokenVisible: Boolean,
    onTokenVisibleChange: (Boolean) -> Unit,
    snapshot: AgentService.Snapshot,
    shizuku: AgentViewModel.ShizukuStatus,
    snackbarHostState: SnackbarHostState,
    onGrantClick: () -> Unit,
    onStartClick: () -> Unit,
    onStopClick: () -> Unit,
    onShowOutputClick: () -> Unit,
    pairingBusy: Boolean = false,
    onPairClick: (() -> Unit)? = null,
) {
    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val expanded = maxWidth >= 840.dp
        Scaffold(
            modifier = Modifier.fillMaxSize(),
            containerColor = MaterialTheme.colorScheme.background,
            contentWindowInsets = WindowInsets.safeDrawing,
            snackbarHost = { SnackbarHost(snackbarHostState) },
            topBar = {
                TopAppBar(
                    title = {
                        Text(
                            text = stringResource(R.string.app_name),
                            fontWeight = FontWeight.SemiBold,
                        )
                    },
                    actions = {
                        if (!expanded) {
                            IconButton(onClick = onShowOutputClick) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_terminal),
                                    contentDescription = stringResource(R.string.action_logs),
                                )
                            }
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.background,
                    ),
                )
            },
        ) { innerPadding ->
            if (expanded) {
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(innerPadding)
                        .consumeWindowInsets(innerPadding)
                        .padding(horizontal = 24.dp),
                    horizontalArrangement = Arrangement.spacedBy(24.dp),
                ) {
                    Column(
                        modifier = Modifier
                            .weight(0.95f)
                            .fillMaxHeight()
                            .verticalScroll(rememberScrollState())
                            .padding(bottom = 24.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        StatusCard(
                            snapshot = snapshot,
                            shizuku = shizuku,
                            onGrantClick = onGrantClick,
                        )
                        ConfigCard(
                            hubUrl = hubUrl,
                            onHubUrlChange = onHubUrlChange,
                            hubUrlError = hubUrlError,
                            nodeTokenState = nodeTokenState,
                            nodeTokenError = nodeTokenError,
                            nodeId = nodeId,
                            onNodeIdChange = onNodeIdChange,
                            transport = transport,
                            onTransportChange = onTransportChange,
                            insecure = insecure,
                            onInsecureChange = onInsecureChange,
                            tokenVisible = tokenVisible,
                            onTokenVisibleChange = onTokenVisibleChange,
                            runEnabled = snapshot.state != AgentState.STOPPED,
                            onStartClick = onStartClick,
                            onStopClick = onStopClick,
                            pairingBusy = pairingBusy,
                            onPairClick = onPairClick,
                        )
                    }
                    OutputPane(
                        logs = snapshot.logs,
                        modifier = Modifier
                            .weight(1.05f)
                            .fillMaxHeight()
                            .padding(bottom = 24.dp),
                    )
                }
            } else {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(innerPadding)
                        .consumeWindowInsets(innerPadding),
                    contentAlignment = Alignment.TopCenter,
                ) {
                    Column(
                        modifier = Modifier
                            .widthIn(max = 760.dp)
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp)
                            .padding(bottom = 24.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        StatusCard(
                            snapshot = snapshot,
                            shizuku = shizuku,
                            onGrantClick = onGrantClick,
                        )
                        ConfigCard(
                            hubUrl = hubUrl,
                            onHubUrlChange = onHubUrlChange,
                            hubUrlError = hubUrlError,
                            nodeTokenState = nodeTokenState,
                            nodeTokenError = nodeTokenError,
                            nodeId = nodeId,
                            onNodeIdChange = onNodeIdChange,
                            transport = transport,
                            onTransportChange = onTransportChange,
                            insecure = insecure,
                            onInsecureChange = onInsecureChange,
                            tokenVisible = tokenVisible,
                            onTokenVisibleChange = onTokenVisibleChange,
                            runEnabled = snapshot.state != AgentState.STOPPED,
                            onStartClick = onStartClick,
                            onStopClick = onStopClick,
                            pairingBusy = pairingBusy,
                            onPairClick = onPairClick,
                        )
                    }
                }
            }
        }
    }
}

@Preview(name = "Phone", device = Devices.PHONE, showBackground = true)
@Preview(
    name = "Phone dark",
    device = Devices.PHONE,
    showBackground = true,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
)
@Preview(name = "Tablet", widthDp = 1280, heightDp = 800, showBackground = true)
@Composable
private fun AgentScreenPreview() {
    HostReplTheme(dynamicColor = false) {
        AgentScreen(
            hubUrl = "https://your-hub.example.com",
            onHubUrlChange = {},
            hubUrlError = false,
            nodeTokenState = rememberTextFieldState("shizuku-node-token-example"),
            nodeTokenError = false,
            nodeId = "phone",
            onNodeIdChange = {},
            transport = "auto",
            onTransportChange = {},
            insecure = false,
            onInsecureChange = {},
            tokenVisible = false,
            onTokenVisibleChange = {},
            snapshot = AgentService.Snapshot(
                state = AgentState.RUNNING,
                message = "Running",
                logs = "",
            ),
            shizuku = AgentViewModel.ShizukuStatus(
                available = true,
                preV11 = false,
                permissionGranted = true,
                uid = 2000,
                version = 13,
            ),
            snackbarHostState = remember { SnackbarHostState() },
            onGrantClick = {},
            onStartClick = {},
            onStopClick = {},
            onShowOutputClick = {},
        )
    }
}

@Composable
private fun NodePairingDialog(
    session: OAuthPairingSession,
    defaultNodeId: String,
    onCreateNode: (String) -> Unit,
    onBindExisting: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var newNodeId by rememberSaveable { mutableStateOf(defaultNodeId) }
    val existingNodes = session.nodes
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.pairing_dialog_title)) },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                OutlinedTextField(
                    value = newNodeId,
                    onValueChange = { newNodeId = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(stringResource(R.string.pairing_new_node_label)) },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                )
                androidx.compose.material3.Button(
                    onClick = { onCreateNode(newNodeId.trim()) },
                    enabled = newNodeId.trim().isNotEmpty(),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(stringResource(R.string.pairing_create_button))
                }
                if (existingNodes.isNotEmpty()) {
                    HorizontalDivider()
                    Text(
                        text = stringResource(R.string.pairing_existing_header),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    existingNodes.forEach { node ->
                        val isStatic = node.source == "static"
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = node.id,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                )
                                if (isStatic) {
                                    Text(
                                        text = stringResource(R.string.pairing_node_static),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            TextButton(
                                onClick = { onBindExisting(node.id) },
                                enabled = !isStatic,
                            ) {
                                Text(stringResource(R.string.pairing_node_rotate))
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {},
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.pairing_cancel))
            }
        },
    )
}
