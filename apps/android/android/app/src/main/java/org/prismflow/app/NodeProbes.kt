package org.prismflow.app

import android.content.Context
import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.URL

internal fun httpUrl(value: String): URL = URL(value).also {
    require(it.protocol in setOf("http", "https") && it.host.isNotEmpty() && it.userInfo == null)
}

internal inline fun <T> HttpURLConnection.useConnection(block: (HttpURLConnection) -> T): T =
    try { block(this) } finally { disconnect() }

internal object NodeProbes {
    private val loopback = InetAddress.getByName("127.0.0.1")

    fun tcping(node: JSONObject, timeout: Int): JSONObject {
        if (node.getString("protocol") in listOf("hysteria2", "tuic", "wireguard")) {
            return JSONObject().put("latencyMs", 0).put("unsupported", true)
        }
        val start = SystemClock.elapsedRealtime()
        Socket().use { it.connect(InetSocketAddress(node.getString("server"), node.getInt("port")), timeout) }
        return JSONObject().put("latencyMs", SystemClock.elapsedRealtime() - start)
    }

    suspend fun request(context: Context, probe: JSONObject, url: URL, timeout: Int, speed: Boolean): JSONObject {
        val config = probe.getJSONObject("config")
        val inbound = config.getJSONArray("inbounds").getJSONObject(0)
        require(inbound.getString("listen") == loopback.hostAddress && inbound.getString("type") == "mixed")
        val port = ServerSocket(0, 1, loopback).use { it.localPort }
        inbound.put("listen_port", port)
        LibboxAdapter.start(context, config.toString()).use {
            val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress(loopback, port))
            fun connect() = (url.openConnection(proxy) as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = timeout
                readTimeout = timeout
                setRequestProperty("Accept-Encoding", "identity")
            }
            if (speed) return connect().useConnection {
                val started = SystemClock.elapsedRealtime()
                checkResponse(it)
                download(it, started, timeout)
            }

            val warmUp = connect()
            try {
                val started = SystemClock.elapsedRealtime()
                checkResponse(warmUp)
                val warmLatency = SystemClock.elapsedRealtime() - started
                warmUp.inputStream.use { stream ->
                    val buffer = ByteArray(4096)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        if (SystemClock.elapsedRealtime() - started >= timeout) throw IOException("Probe timed out")
                        if (stream.read(buffer) < 0) break
                    }
                }
                currentCoroutineContext().ensureActive()
                val latency = try {
                    connect().useConnection {
                        val measured = SystemClock.elapsedRealtime()
                        checkResponse(it)
                        SystemClock.elapsedRealtime() - measured
                    }
                } catch (error: CancellationException) {
                    throw error
                } catch (_: IOException) {
                    warmLatency
                }
                return JSONObject().put("latencyMs", latency.coerceAtLeast(1))
            } finally {
                warmUp.disconnect()
            }
        }
    }

    private fun checkResponse(connection: HttpURLConnection) {
        if (connection.responseCode !in 200..299) throw IOException("Probe returned an HTTP error")
    }

    private suspend fun download(connection: HttpURLConnection, started: Long, timeout: Int): JSONObject {
        var bytes = 0L
        var windowBytes = 0L
        var windowStart = started
        var peak = 0.0
        connection.inputStream.use { stream ->
            val buffer = ByteArray(32 * 1024)
            while (SystemClock.elapsedRealtime() - started < timeout) {
                currentCoroutineContext().ensureActive()
                val count = stream.read(buffer)
                if (count < 0) break
                bytes += count
                windowBytes += count
                val now = SystemClock.elapsedRealtime()
                if (now - windowStart >= 1000) {
                    peak = maxOf(peak, rate(windowBytes, now - windowStart))
                    windowStart = now
                    windowBytes = 0
                }
            }
        }
        check(bytes > 0) { "No bytes received" }
        val average = rate(bytes, SystemClock.elapsedRealtime() - started)
        return JSONObject().put("bytesDownloaded", bytes).put("bytesPerSecond", average)
            .put("peakBytesPerSecond", maxOf(average, peak))
    }

    private fun rate(bytes: Long, duration: Long) = bytes * 1000.0 / duration.coerceAtLeast(1)
}
