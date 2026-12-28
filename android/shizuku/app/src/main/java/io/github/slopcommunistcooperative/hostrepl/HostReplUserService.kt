package io.github.slopcommunistcooperative.hostrepl

import android.content.Context
import android.system.Os
import android.util.Log
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.util.ArrayDeque
import java.util.concurrent.TimeUnit
import java.util.zip.ZipFile

/**
 * Shizuku user service. Shizuku starts this class in its own process with the
 * shell (uid 2000) or root identity, loads it from our APK, and talks to it over
 * IHostReplAgentService.
 *
 * This process is not a normal Android app process, so it only relies on plain
 * Java/Linux facilities (files, ProcessBuilder, ZipFile) and avoids Context APIs.
 */
class HostReplUserService : IHostReplAgentService.Stub {
    private var appContext: Context? = null

    constructor() {
        appContext = null
    }

    constructor(context: Context) {
        appContext = context
    }

    private val lock = java.lang.Object()
    private val logLock = java.lang.Object()
    private val logLines = ArrayDeque<String>()

    private val binaryFile = File(BINARY_PATH)
    private val versionFile = File(VERSION_PATH)
    private val pidFile = File(PID_PATH)
    private val logFile = File(LOG_PATH)

    private var desiredRunning = false
    private var currentConfig: AgentConfig? = null
    private var process: Process? = null
    private var supervisorThread: Thread? = null
    private var generation = 0
    private var startedAt = 0L
    private var restarts = 0
    private var lastExit: String? = null
    private var spawnError: String? = null

    override fun start(
        hubUrl: String,
        nodeToken: String,
        nodeId: String,
        transport: String,
        insecure: Boolean,
    ): String {
        return try {
            val url = hubUrl.trim()
            val token = nodeToken.trim()
            val id = nodeId.trim()
            val mode = transport.trim().lowercase().ifEmpty { "auto" }
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                return errorJson("hub_url must start with http:// or https://")
            }
            if (token.isEmpty()) {
                return errorJson("node_token is required")
            }
            if (mode != "auto" && mode != "ws" && mode != "sse") {
                return errorJson("transport must be auto, ws, or sse")
            }
            startAgent(AgentConfig(url, token, id, mode, insecure))
        } catch (t: Throwable) {
            Log.e(TAG, "start failed", t)
            errorJson(t.message ?: t.javaClass.simpleName)
        }
    }

    override fun stop(): String {
        return try {
            synchronized(lock) {
                desiredRunning = false
                generation += 1
                killCurrentProcessLocked()
                supervisorThread?.interrupt()
                supervisorThread = null
                startedAt = 0
                spawnError = null
                lock.notifyAll()
                statusJsonLocked().put("ok", true).put("message", "agent stopped").toString()
            }
        } catch (t: Throwable) {
            Log.e(TAG, "stop failed", t)
            errorJson(t.message ?: t.javaClass.simpleName)
        }
    }

    override fun status(): String {
        return try {
            synchronized(lock) {
                statusJsonLocked().put("ok", true).toString()
            }
        } catch (t: Throwable) {
            errorJson(t.message ?: t.javaClass.simpleName)
        }
    }

    override fun logs(maxLines: Int): String {
        val limit = maxLines.coerceIn(1, MAX_LOG_LINES)
        return synchronized(logLock) {
            if (logLines.isEmpty()) "" else logLines.toList().takeLast(limit).joinToString("\n")
        }
    }

    override fun destroy() {
        try {
            stop()
        } catch (_: Throwable) {
        }
        try {
            appendLog("[host-repl] user service destroyed")
        } catch (_: Throwable) {
        }
        System.exit(0)
    }

    private fun startAgent(config: AgentConfig): String {
        synchronized(lock) {
            val alreadyRunning =
                desiredRunning && currentConfig == config && process?.isAlive == true
            val binaryChanged = try {
                ensureBinaryLocked()
            } catch (t: Throwable) {
                return errorJson(
                    "host-repl-agent binary unavailable: ${t.message ?: t.javaClass.simpleName}",
                )
            }
            if (alreadyRunning && !binaryChanged && generation != 0) {
                return statusJsonLocked()
                    .put("ok", true)
                    .put("message", "agent already running")
                    .toString()
            }

            generation += 1
            val myGen = generation
            desiredRunning = true
            currentConfig = config
            restarts = 0
            startedAt = System.currentTimeMillis()
            lastExit = null
            spawnError = null
            killCurrentProcessLocked()

            val thread = Thread({ supervise(myGen) }, "host-repl-supervisor-$myGen")
            thread.isDaemon = true
            supervisorThread = thread
            thread.start()

            val deadline = System.currentTimeMillis() + START_TIMEOUT_MS
            while (generation == myGen && process == null && spawnError == null) {
                val remaining = deadline - System.currentTimeMillis()
                if (remaining <= 0) break
                try {
                    lock.wait(remaining)
                } catch (_: InterruptedException) {
                    break
                }
            }

            val err = spawnError
            if (err != null) {
                spawnError = null
                desiredRunning = false
                generation += 1
                killCurrentProcessLocked()
                return errorJson("failed to launch host-repl-agent: $err")
            }
            if (generation != myGen || process == null) {
                desiredRunning = false
                generation += 1
                killCurrentProcessLocked()
                return errorJson("timed out waiting for host-repl-agent to start")
            }
            return statusJsonLocked().put("ok", true).put("message", "agent started").toString()
        }
    }

    private fun supervise(myGen: Int) {
        var firstAttempt = true
        var spawnCount = 0
        while (true) {
            val config = synchronized(lock) {
                if (!desiredRunning || generation != myGen) return
                currentConfig ?: return
            }
            var started: Process? = null
            try {
                val pb = ProcessBuilder(
                    "/system/bin/sh",
                    "-c",
                    "echo $$ > $PID_PATH; exec $BINARY_PATH",
                )
                pb.directory(File(TMP_DIR))
                pb.redirectErrorStream(true)
                val env = pb.environment()
                for (key in env.keys.toList()) {
                    if (key.startsWith("HOST_REPL_")) env.remove(key)
                }
                env["HOST_REPL_HUB_URL"] = config.hubUrl
                env["HOST_REPL_NODE_TOKEN"] = config.nodeToken
                env["HOST_REPL_AGENT_TRANSPORT"] = config.transport
                if (config.nodeId.isNotEmpty()) env["HOST_REPL_NODE_ID"] = config.nodeId
                if (config.insecure) env["HOST_REPL_INSECURE"] = "1"
                if (env["PATH"].isNullOrBlank()) {
                    env["PATH"] =
                        "/system/bin:/system/xbin:/vendor/bin:/product/bin:/apex/com.android.runtime/bin"
                }

                val proc = pb.start()
                started = proc
                synchronized(lock) {
                    if (!desiredRunning || generation != myGen) {
                        try {
                            proc.destroy()
                        } catch (_: Throwable) {
                        }
                        return
                    }
                    process = proc
                    if (spawnCount > 0) restarts += 1
                    spawnCount += 1
                    lock.notifyAll()
                }
                appendLog("[host-repl] agent spawned (uid=${android.os.Process.myUid()})")

                readOutput(proc)
                val exit = proc.waitFor()
                var stopping: Boolean
                synchronized(lock) {
                    if (process === proc) {
                        process = null
                        deletePidFile()
                    }
                    stopping = !desiredRunning || generation != myGen
                    if (generation == myGen) {
                        lastExit = "exit code $exit"
                    }
                }
                appendLog("[host-repl] agent exited with code $exit")
                if (stopping) return
            } catch (t: Throwable) {
                val msg = t.message ?: t.javaClass.simpleName
                appendLog("[host-repl] agent error: $msg")
                if (firstAttempt) {
                    synchronized(lock) {
                        if (generation == myGen) {
                            spawnError = msg
                            lock.notifyAll()
                        }
                    }
                }
                synchronized(lock) {
                    if (process === started) process = null
                }
            }

            firstAttempt = false
            val shouldReturn = synchronized(lock) {
                if (!desiredRunning || generation != myGen) return@synchronized true
                val wakeAt = System.currentTimeMillis() + RESTART_DELAY_MS
                while (desiredRunning && generation == myGen) {
                    val remaining = wakeAt - System.currentTimeMillis()
                    if (remaining <= 0) break
                    try {
                        lock.wait(remaining)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
                !desiredRunning || generation != myGen
            }
            if (shouldReturn) return
        }
    }

    private fun readOutput(proc: Process) {
        try {
            BufferedReader(InputStreamReader(proc.inputStream, Charsets.UTF_8)).use { reader ->
                while (true) {
                    val line = reader.readLine() ?: break
                    appendLog(line)
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun ensureBinaryLocked(): Boolean {
        val apkPath = findApkPath()
            ?: throw IllegalStateException("cannot locate this app's APK")
        ZipFile(apkPath).use { zip ->
            val entry = zip.getEntry(ASSET_ENTRY)
                ?: throw IllegalStateException(
                    "APK is missing $ASSET_ENTRY; build the APK with android/build-shizuku-apk.sh",
                )
            val marker = "${entry.size}:${entry.crc}"
            if (
                binaryFile.isFile &&
                binaryFile.length() == entry.size &&
                binaryFile.canExecute() &&
                versionFile.isFile &&
                versionFile.readText().trim() == marker
            ) {
                return false
            }

            val tmp = File("$BINARY_PATH.tmp")
            zip.getInputStream(entry).use { input ->
                FileOutputStream(tmp).use { output ->
                    input.copyTo(output, 64 * 1024)
                }
            }
            Os.chmod(tmp.absolutePath, 448) // 0700
            if (binaryFile.exists() && !binaryFile.delete()) {
                tmp.delete()
                throw IllegalStateException("cannot replace existing $BINARY_PATH")
            }
            if (!tmp.renameTo(binaryFile)) {
                tmp.delete()
                throw IllegalStateException("cannot move binary into $BINARY_PATH")
            }
            versionFile.writeText(marker)
            appendLog("[host-repl] extracted host-repl-agent (${binaryFile.length()} bytes)")
            return true
        }
    }

    private fun findApkPath(): String? {
        try {
            val location = HostReplUserService::class.java.protectionDomain?.codeSource?.location
            if (location != null) {
                val path = try {
                    File(location.toURI()).absolutePath
                } catch (_: Throwable) {
                    location.path
                }
                if (path.endsWith(".apk") && File(path).isFile) return path
            }
        } catch (_: Throwable) {
        }
        try {
            val fromContext = appContext?.applicationInfo?.sourceDir
            if (!fromContext.isNullOrEmpty() && File(fromContext).isFile) return fromContext
        } catch (_: Throwable) {
        }
        val classPath = System.getProperty("java.class.path") ?: ""
        for (part in classPath.split(':')) {
            if (part.endsWith(".apk") && File(part).isFile) return part
        }
        return null
    }

    private fun killCurrentProcessLocked() {
        val proc = process
        process = null
        if (proc != null) {
            try {
                proc.destroy()
                if (!proc.waitFor(1200, TimeUnit.MILLISECONDS)) {
                    proc.destroyForcibly()
                    proc.waitFor(300, TimeUnit.MILLISECONDS)
                }
            } catch (_: Throwable) {
                try {
                    proc.destroyForcibly()
                } catch (_: Throwable) {
                }
            }
        } else {
            killStaleAgentFromPidFile()
        }
        deletePidFile()
    }

    private fun killStaleAgentFromPidFile() {
        val pid = readPidFile()
        if (pid > 1 && isAgentPid(pid)) {
            try {
                android.os.Process.killProcess(pid)
                appendLog("[host-repl] killed stale agent pid $pid")
            } catch (_: Throwable) {
            }
        }
    }

    private fun isAgentPid(pid: Int): Boolean {
        return try {
            val cmdline = File("/proc/$pid/cmdline").readBytes().toString(Charsets.UTF_8)
            cmdline.contains("host-repl-agent")
        } catch (_: Throwable) {
            false
        }
    }

    private fun readPidFile(): Int {
        return try {
            pidFile.readText().trim().toInt().takeIf { it > 1 } ?: -1
        } catch (_: Throwable) {
            -1
        }
    }

    private fun deletePidFile() {
        try {
            if (pidFile.exists()) pidFile.delete()
        } catch (_: Throwable) {
        }
    }

    private fun statusJsonLocked(): JSONObject {
        val running = desiredRunning && process?.isAlive == true
        return JSONObject()
            .put("running", running)
            .put("pid", if (running) readPidFile() else -1)
            .put("uid", android.os.Process.myUid())
            .put("starting", desiredRunning && process == null)
            .put("restarts", restarts)
            .put("started_at", startedAt)
            .put("last_exit", lastExit ?: JSONObject.NULL)
            .put("hub_url", currentConfig?.hubUrl ?: JSONObject.NULL)
            .put("node_id", currentConfig?.nodeId?.takeIf { it.isNotEmpty() } ?: JSONObject.NULL)
            .put("transport", currentConfig?.transport ?: JSONObject.NULL)
            .put("insecure", currentConfig?.insecure ?: false)
            .put("binary_path", BINARY_PATH)
            .put("log_path", LOG_PATH)
    }

    private fun appendLog(line: String) {
        val trimmed = if (line.length > 1000) line.substring(0, 1000) + "…" else line
        synchronized(logLock) {
            logLines.addLast(trimmed)
            while (logLines.size > MAX_LOG_LINES) logLines.removeFirst()
            try {
                if (logFile.length() > MAX_LOG_BYTES) logFile.writeText("")
                logFile.appendText(trimmed + "\n")
            } catch (_: Throwable) {
            }
        }
    }

    private fun errorJson(message: String): String {
        return try {
            JSONObject().put("ok", false).put("error", message).toString()
        } catch (_: Throwable) {
            "{\"ok\":false,\"error\":\"internal error\"}"
        }
    }

    companion object {
        private const val TAG = "HostReplUS"
        private const val TMP_DIR = "/data/local/tmp"
        private const val BINARY_PATH = "$TMP_DIR/host-repl-agent"
        private const val VERSION_PATH = "$TMP_DIR/host-repl-agent.version"
        private const val PID_PATH = "$TMP_DIR/host-repl-agent.pid"
        private const val LOG_PATH = "$TMP_DIR/host-repl-agent.log"
        private const val ASSET_ENTRY = "assets/host-repl-agent"
        private const val MAX_LOG_LINES = 400
        private const val MAX_LOG_BYTES = 1024 * 1024
        private const val RESTART_DELAY_MS = 2000L
        private const val START_TIMEOUT_MS = 8000L
    }
}
