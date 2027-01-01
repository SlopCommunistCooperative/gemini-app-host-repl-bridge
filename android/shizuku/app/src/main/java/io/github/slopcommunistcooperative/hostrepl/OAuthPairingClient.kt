package io.github.slopcommunistcooperative.hostrepl

import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

data class HubNodeSummary(
    val id: String,
    val source: String,
    val status: String,
    val online: Boolean,
    val description: String,
)

data class OAuthPairingSession(
    val hubUrl: String,
    val clientId: String,
    val accessToken: String,
    val revocationEndpoint: String?,
    val nodes: List<HubNodeSummary>,
)

data class PairResult(
    val hubUrl: String,
    val nodeId: String,
    val nodeToken: String,
)

data class OAuthMetadata(
    val authorizationEndpoint: String,
    val tokenEndpoint: String,
    val registrationEndpoint: String,
    val revocationEndpoint: String?,
)

class OAuthPairingException(message: String) : Exception(message)

object OAuthPairingClient {
    private const val CONNECT_TIMEOUT_MS = 12_000
    private const val READ_TIMEOUT_MS = 20_000
    private const val CALLBACK_TIMEOUT_MS = 180_000
    private const val LOOPBACK_BACKLOG = 8
    private const val MAX_REQUEST_HEADER_LINES = 64
    private val LOOPBACK_IPV4: InetAddress = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))

    fun normalizeHubUrl(raw: String): String {
        val trimmed = raw.trim().trimEnd('/')
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            throw OAuthPairingException("Hub URL must start with http:// or https://")
        }
        return trimmed
    }

    fun defaultNodeId(): String {
        val raw = (Build.MODEL ?: "android-phone")
            .lowercase()
            .replace(Regex("[^a-z0-9]+"), "-")
            .trim('-')
            .take(32)
            .trim('-')
        return if (raw.isNotEmpty()) raw else "android-phone"
    }

    fun defaultDescription(): String {
        val model = Build.MODEL?.trim().orEmpty()
        val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
        val title = when {
            model.isEmpty() -> "Android Device"
            manufacturer.isNotEmpty() && !model.startsWith(manufacturer, ignoreCase = true) ->
                "$manufacturer $model"
            else -> model
        }
        return "$title (Android ${Build.VERSION.RELEASE})"
    }

    fun defaultTags(): List<String> {
        val abi = Build.SUPPORTED_ABIS.firstOrNull().orEmpty().lowercase()
        val arch = when {
            abi.contains("arm64") -> "arm64"
            abi.contains("armeabi") -> "arm"
            abi.contains("x86_64") -> "x86_64"
            else -> "android"
        }
        return if (arch == "android") listOf("android", "mobile") else listOf("android", arch, "mobile")
    }

    fun randomUrlSafe(byteCount: Int = 32): String {
        val bytes = ByteArray(byteCount)
        SecureRandom().nextBytes(bytes)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    fun pkceChallengeS256(verifier: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(verifier.toByteArray(StandardCharsets.US_ASCII))
        return Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
    }

    fun discoverMetadata(hubUrl: String): OAuthMetadata {
        val (status, body) = httpRequest("GET", "$hubUrl/.well-known/oauth-authorization-server")
        if (status !in 200..299) {
            throw OAuthPairingException("OAuth metadata unavailable (HTTP $status). Make sure OAuth is enabled on the Hub.")
        }
        val json = JSONObject(body)
        val authEndpoint = json.optString("authorization_endpoint")
        val tokenEndpoint = json.optString("token_endpoint")
        val regEndpoint = json.optString("registration_endpoint")
        if (authEndpoint.isBlank() || tokenEndpoint.isBlank() || regEndpoint.isBlank()) {
            throw OAuthPairingException("Hub OAuth metadata is missing required endpoints.")
        }
        val revokeEndpoint = json.optString("revocation_endpoint").takeIf { it.isNotBlank() }
        return OAuthMetadata(
            authorizationEndpoint = authEndpoint,
            tokenEndpoint = tokenEndpoint,
            registrationEndpoint = regEndpoint,
            revocationEndpoint = revokeEndpoint,
        )
    }

    fun openLoopbackSocket(): ServerSocket {
        return ServerSocket(0, LOOPBACK_BACKLOG, LOOPBACK_IPV4).apply {
            soTimeout = CALLBACK_TIMEOUT_MS
        }
    }

    fun registerClient(registrationEndpoint: String, redirectUri: String): String {
        val payload = JSONObject()
            .put("client_name", "Host REPL Agent (Android)")
            .put("redirect_uris", JSONArray().put(redirectUri))
            .put("grant_types", JSONArray().put("authorization_code"))
            .put("response_types", JSONArray().put("code"))
            .put("token_endpoint_auth_method", "none")
        val (status, body) = httpRequest(
            method = "POST",
            url = registrationEndpoint,
            contentType = "application/json",
            body = payload.toString(),
        )
        if (status !in 200..299) {
            throw OAuthPairingException("OAuth client registration failed (HTTP $status): $body")
        }
        val clientId = JSONObject(body).optString("client_id")
        if (clientId.isBlank()) {
            throw OAuthPairingException("OAuth registration response missing client_id.")
        }
        return clientId
    }

    fun buildAuthorizeUrl(
        authorizationEndpoint: String,
        clientId: String,
        redirectUri: String,
        state: String,
        codeChallenge: String,
    ): String {
        val query = listOf(
            "response_type" to "code",
            "client_id" to clientId,
            "redirect_uri" to redirectUri,
            "state" to state,
            "code_challenge" to codeChallenge,
            "code_challenge_method" to "S256",
        ).joinToString("&") { (k, v) -> "${enc(k)}=${enc(v)}" }
        val sep = if (authorizationEndpoint.contains("?")) "&" else "?"
        return "$authorizationEndpoint$sep$query"
    }

    fun awaitAuthorizationCode(serverSocket: ServerSocket, expectedState: String): String {
        val deadline = System.currentTimeMillis() + CALLBACK_TIMEOUT_MS
        while (true) {
            val remaining = (deadline - System.currentTimeMillis()).toInt()
            if (remaining <= 0) {
                throw OAuthPairingException("Authorization timed out.")
            }
            serverSocket.soTimeout = remaining
            val socket = try {
                serverSocket.accept()
            } catch (_: SocketTimeoutException) {
                throw OAuthPairingException("Authorization timed out.")
            }
            try {
                socket.use { s ->
                    s.soTimeout = 5_000
                    val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
                    val requestLine = reader.readLine().orEmpty()
                    if (requestLine.isBlank()) {
                        return@use
                    }
                    var headerLines = 0
                    while (headerLines++ < MAX_REQUEST_HEADER_LINES) {
                        val line = reader.readLine()
                        if (line.isNullOrEmpty()) break
                    }
                    val path = requestLine.split(" ").getOrNull(1).orEmpty()
                    val route = path.substringBefore('?')
                    if (route != "/callback") {
                        writeSimpleHtml(s, 404, "Not found")
                        return@use
                    }
                    val params = parseQuery(path.substringAfter('?', ""))
                    val err = params["error"]
                    if (!err.isNullOrBlank()) {
                        val desc = params["error_description"].orEmpty().ifBlank { err }
                        writeSimpleHtml(s, 400, "Authorization failed: $desc. You can close this tab.")
                        throw OAuthPairingException("Authorization denied: $desc")
                    }
                    val state = params["state"]
                    val code = params["code"]
                    if (state != expectedState || code.isNullOrBlank()) {
                        writeSimpleHtml(s, 400, "Invalid authorization response. You can close this tab.")
                        throw OAuthPairingException("Invalid OAuth callback state or missing code.")
                    }
                    writeSimpleHtml(
                        s,
                        200,
                        "Authorization complete. Return to Host REPL Agent to finish node setup.",
                    )
                    return code
                }
            } catch (_: IOException) {
                continue
            }
        }
    }

    fun exchangeCode(
        tokenEndpoint: String,
        clientId: String,
        code: String,
        redirectUri: String,
        codeVerifier: String,
    ): String {
        val form = listOf(
            "grant_type" to "authorization_code",
            "client_id" to clientId,
            "code" to code,
            "redirect_uri" to redirectUri,
            "code_verifier" to codeVerifier,
        ).joinToString("&") { (k, v) -> "${enc(k)}=${enc(v)}" }
        val (status, body) = httpRequest(
            method = "POST",
            url = tokenEndpoint,
            contentType = "application/x-www-form-urlencoded",
            body = form,
        )
        if (status !in 200..299) {
            throw OAuthPairingException("Token exchange failed (HTTP $status): $body")
        }
        val token = JSONObject(body).optString("access_token")
        if (token.isBlank()) {
            throw OAuthPairingException("Token response missing access_token.")
        }
        return token
    }

    fun listNodes(hubUrl: String, accessToken: String): List<HubNodeSummary> {
        val (status, body) = httpRequest(
            method = "GET",
            url = "$hubUrl/api/nodes",
            bearerToken = accessToken,
        )
        if (status !in 200..299) {
            throw OAuthPairingException("Failed to fetch nodes (HTTP $status): $body")
        }
        val arr = JSONObject(body).optJSONArray("nodes") ?: JSONArray()
        val result = ArrayList<HubNodeSummary>(arr.length())
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val id = obj.optString("id")
            if (id.isBlank()) continue
            result.add(
                HubNodeSummary(
                    id = id,
                    source = obj.optString("source", "static"),
                    status = obj.optString("status", "active"),
                    online = obj.optBoolean("online", false),
                    description = obj.optString("description", ""),
                ),
            )
        }
        return result
    }

    fun createNode(
        hubUrl: String,
        accessToken: String,
        nodeId: String,
    ): PairResult {
        val cleanId = nodeId.trim()
        val payload = JSONObject()
            .put("node_id", cleanId)
            .put("description", defaultDescription())
            .put("tags", JSONArray(defaultTags()))
        val (status, body) = httpRequest(
            method = "POST",
            url = "$hubUrl/api/nodes",
            contentType = "application/json",
            body = payload.toString(),
            bearerToken = accessToken,
        )
        if (status !in 200..299) {
            val msg = runCatching { JSONObject(body).optString("error") }.getOrNull().orEmpty().ifBlank { body }
            throw OAuthPairingException("Create node failed (HTTP $status): $msg")
        }
        val json = JSONObject(body)
        val token = json.optString("node_token")
        val finalId = json.optString("node_id", cleanId)
        if (token.isBlank()) {
            throw OAuthPairingException("Hub response did not include node_token.")
        }
        return PairResult(hubUrl = hubUrl, nodeId = finalId, nodeToken = token)
    }

    fun rotateNodeToken(
        hubUrl: String,
        accessToken: String,
        nodeId: String,
    ): PairResult {
        val (status, body) = httpRequest(
            method = "POST",
            url = "$hubUrl/api/nodes/${enc(nodeId)}/rotate-token",
            contentType = "application/json",
            body = "{}",
            bearerToken = accessToken,
        )
        if (status !in 200..299) {
            val msg = runCatching { JSONObject(body).optString("error") }.getOrNull().orEmpty().ifBlank { body }
            throw OAuthPairingException("Rotate token failed (HTTP $status): $msg")
        }
        val json = JSONObject(body)
        val token = json.optString("node_token")
        if (token.isBlank()) {
            throw OAuthPairingException("Hub response did not include node_token.")
        }
        return PairResult(hubUrl = hubUrl, nodeId = nodeId, nodeToken = token)
    }

    fun revokeAccessTokenQuietly(session: OAuthPairingSession) {
        val endpoint = session.revocationEndpoint ?: return
        runCatching {
            val form = "token=${enc(session.accessToken)}&client_id=${enc(session.clientId)}"
            httpRequest(
                method = "POST",
                url = endpoint,
                contentType = "application/x-www-form-urlencoded",
                body = form,
            )
        }
    }

    private fun httpRequest(
        method: String,
        url: String,
        contentType: String? = null,
        body: String? = null,
        bearerToken: String? = null,
    ): Pair<Int, String> {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
            instanceFollowRedirects = true
            setRequestProperty("Accept", "application/json")
            if (bearerToken != null) {
                setRequestProperty("Authorization", "Bearer $bearerToken")
            }
            if (contentType != null) {
                setRequestProperty("Content-Type", contentType)
            }
            if (body != null) {
                doOutput = true
            }
        }
        return try {
            if (body != null) {
                conn.outputStream.use { os ->
                    os.write(body.toByteArray(StandardCharsets.UTF_8))
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
            code to text
        } finally {
            conn.disconnect()
        }
    }

    private fun writeSimpleHtml(socket: java.net.Socket, status: Int, message: String) {
        val safeMsg = message
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
        val html = "<!doctype html><meta charset='utf-8'><title>Host REPL Agent</title>" +
            "<body style='font-family:system-ui;padding:2rem;text-align:center'><h2>$safeMsg</h2></body>"
        val bytes = html.toByteArray(StandardCharsets.UTF_8)
        val statusText = if (status == 200) "OK" else "Error"
        val headers = "HTTP/1.1 $status $statusText\r\n" +
            "Content-Type: text/html; charset=utf-8\r\n" +
            "Content-Length: ${bytes.size}\r\n" +
            "Connection: close\r\n\r\n"
        socket.getOutputStream().apply {
            write(headers.toByteArray(StandardCharsets.US_ASCII))
            write(bytes)
            flush()
        }
        runCatching { socket.shutdownOutput() }
    }

    private fun parseQuery(query: String): Map<String, String> {
        if (query.isBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (pair in query.split("&")) {
            val idx = pair.indexOf('=')
            if (idx <= 0) continue
            val k = URLDecoder.decode(pair.substring(0, idx), StandardCharsets.UTF_8.name())
            val v = URLDecoder.decode(pair.substring(idx + 1), StandardCharsets.UTF_8.name())
            out[k] = v
        }
        return out
    }

    private fun enc(v: String): String = URLEncoder.encode(v, StandardCharsets.UTF_8.name())
}
