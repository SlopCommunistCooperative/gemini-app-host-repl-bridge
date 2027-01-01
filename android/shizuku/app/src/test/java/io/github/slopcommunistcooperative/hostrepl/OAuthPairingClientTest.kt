package io.github.slopcommunistcooperative.hostrepl

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.Inet4Address
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class OAuthPairingClientTest {
    @Test
    fun openLoopbackSocketBindsIpv4Loopback() {
        OAuthPairingClient.openLoopbackSocket().use { server ->
            assertTrue(server.inetAddress is Inet4Address)
            assertEquals("127.0.0.1", server.inetAddress.hostAddress)
            Socket("127.0.0.1", server.localPort).use { client ->
                assertTrue(client.isConnected)
            }
        }
    }

    @Test
    fun awaitAuthorizationCodeSurvivesPreconnectAndFavicon() {
        val executor = Executors.newSingleThreadExecutor()
        try {
            OAuthPairingClient.openLoopbackSocket().use { server ->
                val future = executor.submit<String> {
                    OAuthPairingClient.awaitAuthorizationCode(server, "expected-state")
                }

                Socket("127.0.0.1", server.localPort).use { }

                val faviconResp = sendRawHttp(
                    server.localPort,
                    "GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1:${server.localPort}\r\n\r\n",
                )
                assertTrue(faviconResp.startsWith("HTTP/1.1 404"))

                val callbackResp = sendRawHttp(
                    server.localPort,
                    "GET /callback?code=auth-code-123&state=expected-state HTTP/1.1\r\n" +
                        "Host: 127.0.0.1:${server.localPort}\r\n" +
                        "User-Agent: Chrome\r\n\r\n",
                )
                assertTrue(callbackResp.startsWith("HTTP/1.1 200"))
                assertEquals("auth-code-123", future.get(5, TimeUnit.SECONDS))
            }
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun awaitAuthorizationCodeRejectsMismatchedState() {
        val executor = Executors.newSingleThreadExecutor()
        try {
            OAuthPairingClient.openLoopbackSocket().use { server ->
                val future = executor.submit<String> {
                    OAuthPairingClient.awaitAuthorizationCode(server, "expected-state")
                }
                val resp = sendRawHttp(
                    server.localPort,
                    "GET /callback?code=auth-code-123&state=wrong-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                )
                assertTrue(resp.startsWith("HTTP/1.1 400"))
                try {
                    future.get(5, TimeUnit.SECONDS)
                    fail("Expected OAuthPairingException")
                } catch (e: java.util.concurrent.ExecutionException) {
                    assertTrue(e.cause is OAuthPairingException)
                }
            }
        } finally {
            executor.shutdownNow()
        }
    }

    private fun sendRawHttp(port: Int, request: String): String {
        Socket("127.0.0.1", port).use { socket ->
            socket.soTimeout = 5_000
            socket.getOutputStream().apply {
                write(request.toByteArray(StandardCharsets.US_ASCII))
                flush()
            }
            return socket.getInputStream().bufferedReader(StandardCharsets.UTF_8).readText()
        }
    }
}
