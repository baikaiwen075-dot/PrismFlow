package org.prismflow.app

import android.content.Context
import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.ResponseBody
import org.json.JSONObject
import java.io.IOException
import java.io.InterruptedIOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.TimeUnit

internal fun httpUrl(value: String): URL = URL(value).also {
    require(it.protocol in setOf("http", "https") && it.host.isNotEmpty() && it.userInfo == null)
}

internal inline fun <T> HttpURLConnection.useConnection(block: (HttpURLConnection) -> T): T =
    try { block(this) } finally { disconnect() }

internal object NodeProbes {
    private val loopback = InetAddress.getByName("127.0.0.1")
    private val speedClient = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).build()

    private suspend fun <T> withCancellationHook(onCancel: () -> Unit, block: suspend () -> T): T {
        val handle = currentCoroutineContext()[Job]?.invokeOnCompletion { cause ->
            if (cause != null) runCatching { onCancel() }
        }
        return try {
            currentCoroutineContext().ensureActive()
            block()
        } catch (error: Throwable) {
            currentCoroutineContext().ensureActive()
            throw error
        } finally {
            handle?.dispose()
        }
    }

    suspend fun tcping(node: JSONObject, timeout: Int): JSONObject {
        if (node.getString("protocol") in listOf("hysteria2", "tuic", "wireguard")) {
            return JSONObject().put("latencyMs", 0).put("unsupported", true)
        }
        val start = SystemClock.elapsedRealtime()
        Socket().use { socket ->
            withCancellationHook({ socket.close() }) {
                socket.connect(InetSocketAddress(node.getString("server"), node.getInt("port")), timeout)
            }
        }
        return JSONObject().put("latencyMs", SystemClock.elapsedRealtime() - start)
    }

    suspend fun request(context: Context, probe: JSONObject, url: URL, timeout: Int, speed: Boolean): JSONObject {
        val config = probe.getJSONObject("config")
        val inbound = config.getJSONArray("inbounds").getJSONObject(0)
        require(inbound.getString("listen") == loopback.hostAddress && inbound.getString("type") == "mixed")
        val port = ServerSocket(0, 1, loopback).use { it.localPort }
        inbound.put("listen_port", port)
        LibboxAdapter.start(context, config.toString()).use { core ->
            return withCancellationHook({ core.close() }) {
                val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress(loopback, port))
                if (speed) {
                    val client = speedClient.newBuilder().proxy(proxy)
                        .connectTimeout(timeout.toLong(), TimeUnit.MILLISECONDS)
                        .readTimeout(timeout.toLong(), TimeUnit.MILLISECONDS).build()
                    val request = Request.Builder().url(url).header("Accept-Encoding", "identity").build()
                    val call = client.newCall(request)
                    withCancellationHook({ call.cancel() }) {
                        call.execute().use { response ->
                            check(response.isSuccessful) { "Probe returned an HTTP error" }
                            download(checkNotNull(response.body), minOf(timeout, 8_000).toLong())
                        }
                    }
                } else {
                    fun connect() = (url.openConnection(proxy) as HttpURLConnection).apply {
                        instanceFollowRedirects = false
                        connectTimeout = timeout
                        readTimeout = timeout
                        setRequestProperty("Accept-Encoding", "identity")
                    }

                    val warmUp = connect()
                    try {
                        val warmLatency = withCancellationHook({ warmUp.disconnect() }) {
                            val started = SystemClock.elapsedRealtime()
                            checkResponse(warmUp)
                            val elapsed = SystemClock.elapsedRealtime() - started
                            warmUp.inputStream.use { stream ->
                                val buffer = ByteArray(4096)
                                while (true) {
                                    currentCoroutineContext().ensureActive()
                                    if (SystemClock.elapsedRealtime() - started >= timeout) throw IOException("Probe timed out")
                                    if (stream.read(buffer) < 0) break
                                }
                            }
                            elapsed
                        }
                        currentCoroutineContext().ensureActive()
                        val latency = try {
                            val second = connect()
                            withCancellationHook({ second.disconnect() }) {
                                second.useConnection {
                                    val measured = SystemClock.elapsedRealtime()
                                    checkResponse(it)
                                    SystemClock.elapsedRealtime() - measured
                                }
                            }
                        } catch (error: CancellationException) {
                            throw error
                        } catch (_: IOException) {
                            warmLatency
                        }
                        JSONObject().put("latencyMs", latency.coerceAtLeast(1))
                    } finally {
                        warmUp.disconnect()
                    }
                }
            }
        }
    }

    private fun checkResponse(connection: HttpURLConnection) {
        if (connection.responseCode !in 200..299) throw IOException("Probe returned an HTTP error")
    }

    private suspend fun download(body: ResponseBody, windowMs: Long): JSONObject {
        val rampMs = 1_200L
        val peakWindowMs = 500L
        val started = SystemClock.elapsedRealtime()
        val source = body.source()
        source.timeout().deadline(windowMs, TimeUnit.MILLISECONDS)
        val stream = source.inputStream()
        val buffer = ByteArray(64 * 1024)
        val samples = ArrayDeque<Pair<Long, Long>>()
        var bytes = 0L
        var sustainedBytes = 0L
        var windowBytes = 0L
        var peakBytes = 0L
        try {
            while (SystemClock.elapsedRealtime() - started < windowMs) {
                currentCoroutineContext().ensureActive()
                val count = stream.read(buffer)
                val elapsed = SystemClock.elapsedRealtime() - started
                if (count < 0 || elapsed >= windowMs) break
                bytes += count
                if (elapsed >= rampMs) sustainedBytes += count
                while (samples.isNotEmpty() && elapsed - samples.first().first >= peakWindowMs) {
                    windowBytes -= samples.removeFirst().second
                }
                val previous = if (samples.lastOrNull()?.first == elapsed) samples.removeLast().second else 0L
                samples.addLast(elapsed to previous + count)
                windowBytes += count
                peakBytes = maxOf(peakBytes, windowBytes)
            }
        } catch (error: InterruptedIOException) {
            if (bytes == 0L || SystemClock.elapsedRealtime() - started < windowMs) throw error
        }
        currentCoroutineContext().ensureActive()
        check(bytes > 0) { "No bytes received" }
        val elapsed = minOf(windowMs, SystemClock.elapsedRealtime() - started)
        val throughput = if (elapsed > 2_000) rate(sustainedBytes, elapsed - rampMs) else rate(bytes, elapsed)
        return JSONObject().put("bytesDownloaded", bytes).put("bytesPerSecond", throughput)
            .put("peakBytesPerSecond", rate(peakBytes, minOf(elapsed, peakWindowMs)))
    }

    private fun rate(bytes: Long, duration: Long) = bytes * 1000.0 / duration.coerceAtLeast(1)
}
