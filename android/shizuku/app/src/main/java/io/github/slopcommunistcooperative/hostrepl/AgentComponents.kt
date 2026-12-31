package io.github.slopcommunistcooperative.hostrepl

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.ToggleButton
import androidx.compose.material3.ToggleButtonShapes
import androidx.compose.material3.ToggleButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.tooling.preview.Devices
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun StatusCard(
    snapshot: AgentService.Snapshot,
    shizuku: AgentViewModel.ShizukuStatus,
    onGrantClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val (circleColor, iconTint) = when (snapshot.state) {
        AgentState.RUNNING ->
            MaterialTheme.colorScheme.primaryContainer to MaterialTheme.colorScheme.onPrimaryContainer
        AgentState.NEED_PERMISSION ->
            MaterialTheme.colorScheme.secondaryContainer to MaterialTheme.colorScheme.onSecondaryContainer
        AgentState.WAITING_SHIZUKU ->
            MaterialTheme.colorScheme.tertiaryContainer to MaterialTheme.colorScheme.onTertiaryContainer
        AgentState.ERROR ->
            MaterialTheme.colorScheme.errorContainer to MaterialTheme.colorScheme.onErrorContainer
        AgentState.CONNECTING ->
            MaterialTheme.colorScheme.primaryContainer to MaterialTheme.colorScheme.onPrimaryContainer
        AgentState.STOPPED ->
            MaterialTheme.colorScheme.surfaceContainerHighest to MaterialTheme.colorScheme.onSurfaceVariant
    }
    val icon: ImageVector? = when (snapshot.state) {
        AgentState.RUNNING -> Icons.Rounded.CheckCircle
        AgentState.NEED_PERMISSION -> Icons.Rounded.Lock
        AgentState.WAITING_SHIZUKU -> Icons.Rounded.Refresh
        AgentState.ERROR -> Icons.Rounded.Warning
        AgentState.STOPPED -> Icons.Rounded.Info
        AgentState.CONNECTING -> null
    }

    Card(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(),
        shape = MaterialTheme.shapes.extraLarge,
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 20.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .clip(CircleShape)
                        .background(circleColor),
                    contentAlignment = Alignment.Center,
                ) {
                    if (icon == null) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(24.dp),
                            strokeWidth = 2.5.dp,
                            color = iconTint,
                        )
                    } else {
                        Icon(
                            imageVector = icon,
                            contentDescription = null,
                            modifier = Modifier.size(26.dp),
                            tint = iconTint,
                        )
                    }
                }
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = snapshot.message,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Medium,
                    )
                    Text(
                        text = shizukuStatusLabel(shizuku),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            AnimatedVisibility(visible = snapshot.state == AgentState.NEED_PERMISSION) {
                Button(
                    onClick = onGrantClick,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(text = stringResource(R.string.action_grant))
                }
            }
        }
    }
}

@Composable
private fun shizukuStatusLabel(shizuku: AgentViewModel.ShizukuStatus): String {
    if (!shizuku.available) return stringResource(R.string.shizuku_not_running)
    if (shizuku.preV11) return stringResource(R.string.state_shizuku_too_old)
    if (!shizuku.permissionGranted) {
        return stringResource(R.string.shizuku_ready_unauthorized, shizuku.version)
    }
    val role = if (shizuku.uid == 0) {
        stringResource(R.string.shizuku_role_root)
    } else {
        stringResource(R.string.shizuku_role_shell, shizuku.uid)
    }
    return stringResource(R.string.shizuku_ready_authorized, shizuku.version, role)
}

@Composable
internal fun ConfigCard(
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
    runEnabled: Boolean,
    onStartClick: () -> Unit,
    onStopClick: () -> Unit,
    pairingBusy: Boolean = false,
    onPairClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    Card(
        modifier = modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.extraLarge,
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            OutlinedTextField(
                value = hubUrl,
                onValueChange = onHubUrlChange,
                modifier = Modifier.fillMaxWidth(),
                label = { Text(stringResource(R.string.label_hub_url)) },
                placeholder = { Text(stringResource(R.string.hint_hub_url)) },
                supportingText = if (hubUrlError) {
                    { Text(stringResource(R.string.error_hub_url)) }
                } else {
                    null
                },
                isError = hubUrlError,
                singleLine = true,
                shape = RoundedCornerShape(16.dp),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Next,
                ),
            )
            if (onPairClick != null) {
                OutlinedButton(
                    onClick = onPairClick,
                    enabled = !pairingBusy,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                ) {
                    Text(
                        text = stringResource(
                            if (pairingBusy) R.string.pairing_authorizing else R.string.action_pair_hub,
                        ),
                    )
                }
            }
            OutlinedSecureTextField(
                state = nodeTokenState,
                modifier = Modifier.fillMaxWidth(),
                label = { Text(stringResource(R.string.label_node_token)) },
                placeholder = { Text(stringResource(R.string.hint_node_token)) },
                supportingText = if (nodeTokenError) {
                    { Text(stringResource(R.string.error_token)) }
                } else {
                    null
                },
                isError = nodeTokenError,
                shape = RoundedCornerShape(16.dp),
                textObfuscationMode = if (tokenVisible) {
                    TextObfuscationMode.Visible
                } else {
                    TextObfuscationMode.Hidden
                },
                trailingIcon = {
                    TextButton(
                        onClick = { onTokenVisibleChange(!tokenVisible) },
                        contentPadding = PaddingValues(horizontal = 8.dp),
                    ) {
                        Text(
                            text = stringResource(
                                if (tokenVisible) {
                                    R.string.action_hide_token
                                } else {
                                    R.string.action_show_token
                                },
                            ),
                        )
                    }
                },
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    imeAction = ImeAction.Next,
                ),
            )
            OutlinedTextField(
                value = nodeId,
                onValueChange = onNodeIdChange,
                modifier = Modifier.fillMaxWidth(),
                label = { Text(stringResource(R.string.label_node_id)) },
                placeholder = { Text(stringResource(R.string.hint_node_id)) },
                singleLine = true,
                shape = RoundedCornerShape(16.dp),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Text,
                    imeAction = ImeAction.Done,
                ),
            )
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = stringResource(R.string.label_transport),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                    AgentConfigStore.TRANSPORTS.forEachIndexed { index, mode ->
                        SegmentedButton(
                            selected = transport == mode,
                            onClick = { onTransportChange(mode) },
                            shape = SegmentedButtonDefaults.itemShape(
                                index = index,
                                count = AgentConfigStore.TRANSPORTS.size,
                            ),
                            label = { Text(mode) },
                        )
                    }
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = stringResource(R.string.label_insecure),
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.weight(1f),
                )
                Switch(
                    checked = insecure,
                    onCheckedChange = onInsecureChange,
                )
            }
            ToggleButton(
                checked = runEnabled,
                onCheckedChange = { enabled ->
                    if (enabled) onStartClick() else onStopClick()
                },
                shapes = ToggleButtonShapes(
                    shape = CircleShape,
                    pressedShape = CircleShape,
                    checkedShape = CircleShape,
                ),
                colors = ToggleButtonDefaults.colors(
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = MaterialTheme.colorScheme.onPrimary,
                    checkedContainerColor = MaterialTheme.colorScheme.primary,
                    checkedContentColor = MaterialTheme.colorScheme.onPrimary,
                ),
                icon = {
                    Icon(
                        painter = painterResource(
                            if (runEnabled) R.drawable.ic_stop else R.drawable.ic_play,
                        ),
                        contentDescription = null,
                    )
                },
            ) {
                Text(
                    text = stringResource(
                        if (runEnabled) R.string.action_stop else R.string.action_start,
                    ),
                )
            }
        }
    }
}

@Composable
internal fun OutputPane(
    logs: String,
    modifier: Modifier = Modifier,
) {
    val scrollState = rememberScrollState()
    LaunchedEffect(logs, scrollState.maxValue) {
        if (logs.isNotEmpty()) scrollState.scrollTo(scrollState.maxValue)
    }
    Card(
        modifier = modifier,
        shape = MaterialTheme.shapes.extraLarge,
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                text = stringResource(R.string.label_logs),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainerLowest,
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(scrollState)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                ) {
                    LogText(logs = logs)
                }
            }
        }
    }
}

@Composable
private fun LogText(logs: String) {
    if (logs.isEmpty()) {
        Text(
            text = stringResource(R.string.logs_empty),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    } else {
        SelectionContainer {
            Text(
                text = logs,
                style = MaterialTheme.typography.bodySmall.copy(
                    fontFamily = FontFamily.Monospace,
                    lineHeight = 17.sp,
                ),
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LogsScreen(
    logs: String,
    onBack: () -> Unit,
) {
    val scrollState = rememberScrollState()
    LaunchedEffect(logs, scrollState.maxValue) {
        if (logs.isNotEmpty()) scrollState.scrollTo(scrollState.maxValue)
    }
    Scaffold(
        modifier = Modifier.fillMaxSize(),
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.safeDrawing,
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        text = stringResource(R.string.label_logs),
                        fontWeight = FontWeight.SemiBold,
                    )
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = stringResource(R.string.action_back),
                        )
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background,
                ),
            )
        },
    ) { innerPadding ->
        Surface(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            shape = MaterialTheme.shapes.large,
            color = MaterialTheme.colorScheme.surfaceContainerLowest,
        ) {
            if (logs.isEmpty()) {
                Box(
                    modifier = Modifier.fillMaxSize(),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.logs_empty),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            } else {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(scrollState)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                ) {
                    LogText(logs = logs)
                }
            }
        }
    }
}

@Preview(name = "Output page", device = Devices.PHONE, showBackground = true)
@Composable
private fun LogsScreenPreview() {
    HostReplTheme(dynamicColor = false) {
        LogsScreen(
            logs = """
                [host-repl] extracted host-repl-agent (6488224 bytes)
                [host-repl] agent spawned (uid=2000)
                [host-repl-agent] loaded 290 Android root CA certificates
                [host-repl-agent] starting (gemini-host-repl-agent-go/8f757b4, platform=android, shell=/system/bin/sh, cwd=/data/local/tmp, uid=2000)
                [host-repl-agent] connecting via WebSocket to wss://your-hub.example.com/agent/ws...
                [host-repl-agent] connected as node 'phone'
            """.trimIndent(),
            onBack = {},
        )
    }
}
