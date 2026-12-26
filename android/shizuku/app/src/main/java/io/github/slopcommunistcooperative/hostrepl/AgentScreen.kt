package io.github.slopcommunistcooperative.hostrepl

import android.Manifest
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import androidx.activity.compose.BackHandler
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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

    if (showOutput) {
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
        )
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
) {
    var menuExpanded by remember { mutableStateOf(false) }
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
                        Box {
                            IconButton(onClick = { menuExpanded = true }) {
                                Icon(
                                    imageVector = Icons.Rounded.MoreVert,
                                    contentDescription = stringResource(R.string.action_more),
                                )
                            }
                            DropdownMenu(
                                expanded = menuExpanded,
                                onDismissRequest = { menuExpanded = false },
                            ) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.action_stop)) },
                                    leadingIcon = {
                                        Icon(
                                            painter = painterResource(R.drawable.ic_stop),
                                            contentDescription = null,
                                        )
                                    },
                                    enabled = snapshot.state != AgentState.STOPPED,
                                    onClick = {
                                        menuExpanded = false
                                        onStopClick()
                                    },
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
                            onStartClick = onStartClick,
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
                            onStartClick = onStartClick,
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
            hubUrl = "https://repl.indusy.top",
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
