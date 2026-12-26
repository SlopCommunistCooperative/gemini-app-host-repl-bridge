package io.github.slopcommunistcooperative.hostrepl

import android.content.Context

data class AgentConfig(
    val hubUrl: String,
    val nodeToken: String,
    val nodeId: String,
    val transport: String,
    val insecure: Boolean,
)

object AgentConfigStore {
    private const val PREFS_NAME = "host_repl_agent"
    private const val KEY_HUB_URL = "hub_url"
    private const val KEY_NODE_TOKEN = "node_token"
    private const val KEY_NODE_ID = "node_id"
    private const val KEY_TRANSPORT = "transport"
    private const val KEY_INSECURE = "insecure"
    private const val KEY_RUN_REQUESTED = "run_requested"

    val TRANSPORTS = listOf("auto", "ws", "sse")

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(context: Context): AgentConfig {
        val p = prefs(context)
        val transport = p.getString(KEY_TRANSPORT, "auto") ?: "auto"
        return AgentConfig(
            hubUrl = p.getString(KEY_HUB_URL, "") ?: "",
            nodeToken = p.getString(KEY_NODE_TOKEN, "") ?: "",
            nodeId = p.getString(KEY_NODE_ID, "") ?: "",
            transport = if (transport in TRANSPORTS) transport else "auto",
            insecure = p.getBoolean(KEY_INSECURE, false),
        )
    }

    fun save(context: Context, config: AgentConfig) {
        prefs(context).edit()
            .putString(KEY_HUB_URL, config.hubUrl)
            .putString(KEY_NODE_TOKEN, config.nodeToken)
            .putString(KEY_NODE_ID, config.nodeId)
            .putString(KEY_TRANSPORT, config.transport)
            .putBoolean(KEY_INSECURE, config.insecure)
            .apply()
    }

    fun isRunRequested(context: Context): Boolean =
        prefs(context).getBoolean(KEY_RUN_REQUESTED, false)

    fun setRunRequested(context: Context, requested: Boolean) {
        prefs(context).edit().putBoolean(KEY_RUN_REQUESTED, requested).apply()
    }
}
