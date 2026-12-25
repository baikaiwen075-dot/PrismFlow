package org.prismflow.app

import android.content.Context
import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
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
import java.util.concurrent.atomic.AtomicInteger

internal fun httpUrl(value: String): URL = URL(value).also {
    require(it.protocol in setOf("http", "https") && it.host.isNotEmpty() && it.userInfo == null)
}

internal inline fun <T> HttpURLConnection.useConnection(block: (HttpURLConnection) -> T): T =
    try { block(this) } finally { disconnect() }

internal object NodeProbes {
    private val loopback = InetAddress.getByName("127.0.0.1")
    private val probeMutex = Mutex()
    private val baseClient = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).build()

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

    private fun allocatePorts(count: Int): List<Int> {
        val reservations = mutableListOf<ServerSocket>()
        return try {
            List(count) {
                ServerSocket(0, 1, loopback).also { reservations.add(it) }.localPort
            }
        } finally {
            reservations.forEach { runCatching { it.close() } }
        }
    }

    private suspend fun waitForPort(port: Int) {
        val deadline = SystemClock.elapsedRealtime() + 1_500L
        while (SystemClock.elapsedRealtime() < deadline) {
            currentCoroutineContext().ensureActive()
            val ready = try {
                Socket().use { it.connect(InetSocketAddress(loopback, port), 150) }
                true
            } catch (_: IOException) {
                false
            }
            if (ready) return
            kotlinx.coroutines.delay(25)
        }
    }

    private suspend fun probeOverPort(port: Int, url: URL, timeout: Int, speed: Boolean): JSONObject {
        val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress(loopback, port))
        val builder = baseClient.newBuilder()
            .proxy(proxy)
            .connectionPool(ConnectionPool(2, 15, TimeUnit.SECONDS))
            .connectTimeout(timeout.toLong(), TimeUnit.MILLISECONDS)
            .readTimeout(timeout.toLong(), TimeUnit.MILLISECONDS)
        if (!speed) builder.callTimeout(timeout.toLong(), TimeUnit.MILLISECONDS)
        val client = builder.build()
        try {
            if (speed) {
                val request = Request.Builder().url(url).header("Accept-Encoding", "identity").build()
                val call = client.newCall(request)
                return withCancellationHook({ call.cancel() }) { job ->
                    call.execute().use { response ->
                        check(response.isSuccessful) { "Probe returned an HTTP error" }
                        download(checkNotNull(response.body), minOf(timeout, 8_000).toLong(), job)
                    }
                }
            }
            suspend fun measure(drainBody: Boolean): Long {
                val request = Request.Builder().url(url).header("Accept-Encoding", "identity").build()
                val call = client.newCall(request)
                return withCancellationHook({ call.cancel() }) { job ->
                    val started = SystemClock.elapsedRealtime()
                    call.execute().use { response ->
                        if (response.code !in 200..299) throw IOException("Probe returned an HTTP error")
                        val elapsed = SystemClock.elapsedRealtime() - started
                        if (drainBody) {
                            response.body?.byteStream()?.use { stream ->
                                val buffer = ByteArray(4096)
                                while (true) {
                                    job.ensureActive()
                                    if (stream.read(buffer) < 0) break
                                }
                            }
                        }
                        elapsed
                    }
                }
            }
            val warmLatency = measure(true)
            currentCoroutineContext().ensureActive()
            val latency = try {
                measure(false)
            } catch (error: CancellationException) {
                throw error
            } catch (_: IOException) {
                warmLatency
            }
            return JSONObject().put("latencyMs", latency.coerceAtLeast(1))
        } finally {
            client.connectionPool.evictAll()
        }
    }

    suspend fun request(context: Context, probe: JSONObject, url: URL, timeout: Int, speed: Boolean): JSONObject =
        probeMutex.withLock {
            val config = JSONObject(probe.getJSONObject("config").toString())
            val inbound = config.getJSONArray("inbounds").getJSONObject(0)
            require(inbound.getString("listen") == loopback.hostAddress && inbound.getString("type") == "mixed")
            val port = allocatePorts(1).first()
            inbound.put("listen_port", port)
            LibboxAdapter.start(context, config.toString()).use {
                currentCoroutineContext().ensureActive()
                probeOverPort(port, url, timeout, speed)
            }
        }

    private suspend fun selectProxy(client: OkHttpClient, port: Int, secret: String, selector: String, tag: String) {
        val payload = JSONObject().put("name", tag).toString()
        val request = Request.Builder()
            .url("http://127.0.0.1:$port/proxies/$selector")
            .header("Authorization", "Bearer $secret")
            .put(payload.toRequestBody("application/json".toMediaType()))
            .build()
        val call = client.newCall(request)
        withCancellationHook({ call.cancel() }) {
            call.execute().use { check(it.isSuccessful) { "Selector switch failed" } }
        }
    }

    suspend fun runPool(
        context: Context,
        pool: JSONObject,
        url: URL,
        timeout: Int,
        speed: Boolean,
        concurrency: Int,
        onResult: suspend (nodeId: String, result: JSONObject) -> Unit,
    ): List<JSONObject> = probeMutex.withLock {
        val nodeIds = pool.getJSONArray("nodeIds").strings()
        val nodeTags = pool.getJSONArray("nodeTags").strings()
        val selectors = pool.getJSONArray("selectorTags").strings()
        val config = JSONObject(pool.getJSONObject("config").toString())
        val api = config.getJSONObject("experimental").getJSONObject("clash_api")
        val secret = api.get("secret") as String
        val inbounds = config.getJSONArray("inbounds")
        val ports = patchProbePoolPorts(
            nodeIds, nodeTags, selectors,
            List(inbounds.length()) { i ->
                val inbound = inbounds.getJSONObject(i)
                ProbeInbound(inbound.getString("type"), inbound.getString("listen"), inbound.getInt("listen_port"))
            },
            api.getString("external_controller"), secret, ::allocatePorts,
        )
        ports.workerPorts.forEachIndexed { i, port -> inbounds.getJSONObject(i).put("listen_port", port) }
        api.put("external_controller", ports.controller)

        val kind = if (speed) "speed" else "realDelay"
        val workers = minOf(selectors.size, concurrency.coerceIn(1, if (speed) 2 else 4))
        val results = arrayOfNulls<JSONObject>(nodeIds.size)
        val cursor = AtomicInteger()
        val client = baseClient.newBuilder().proxy(Proxy.NO_PROXY)
            .connectionPool(ConnectionPool(workers, 5, TimeUnit.SECONDS))
            .callTimeout(2, TimeUnit.SECONDS).build()
        LibboxAdapter.start(context, config.toString()).use {
            try {
                waitForPort(ports.clashApiPort)
                waitForPort(ports.workerPorts.first())
                coroutineScope {
                    List(workers) { w ->
                        async(Dispatchers.IO) {
                            while (true) {
                                currentCoroutineContext().ensureActive()
                                val index = cursor.getAndIncrement()
                                if (index >= nodeIds.size) break
                                val nodeId = nodeIds[index]
                                val result = try {
                                    selectProxy(client, ports.clashApiPort, secret, selectors[w], nodeTags[index])
                                    currentCoroutineContext().ensureActive()
                                    probeOverPort(ports.workerPorts[w], url, timeout, speed)
                                } catch (error: CancellationException) {
                                    throw error
                                } catch (_: Exception) {
                                    currentCoroutineContext().ensureActive()
                                    JSONObject().put("error", "Probe failed").put(
                                        if (speed) "bytesPerSecond" else "latencyMs", if (speed) 0 else -1)
                                }
                                result.put("kind", kind).put("nodeId", nodeId)
                                results[index] = result
                                onResult(nodeId, result)
                            }
                        }
                    }.awaitAll()
                }
            } finally {
                client.connectionPool.evictAll()
            }
        }
        results.filterNotNull()
    }

    suspend fun runBatch(
        context: Context,
        batch: JSONObject,
        url: URL,
        timeout: Int,
        speed: Boolean,
        concurrency: Int,
        onResult: suspend (nodeId: String, result: JSONObject) -> Unit,
    ): List<JSONObject> = probeMutex.withLock {
        val nodeIds = batch.getJSONArray("nodeIds").strings()
        if (nodeIds.isEmpty()) return emptyList()
        val config = JSONObject(batch.getJSONObject("config").toString())
        val inbounds = config.getJSONArray("inbounds")
        require(inbounds.length() == nodeIds.size)
        val ports = allocatePorts(nodeIds.size)
        for (i in 0 until inbounds.length()) {
            val inbound = inbounds.getJSONObject(i)
            require(inbound.getString("listen") == loopback.hostAddress && inbound.getString("type") == "mixed")
            inbound.put("listen_port", ports[i])
        }
        val kind = if (speed) "speed" else "realDelay"
        val results = arrayOfNulls<JSONObject>(nodeIds.size)
        val cursor = AtomicInteger(0)
        LibboxAdapter.start(context, config.toString()).use {
            waitForPort(ports.first())
            coroutineScope {
                val workers = concurrency.coerceIn(1, nodeIds.size)
                List(workers) {
                    async(Dispatchers.IO) {
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val index = cursor.getAndIncrement()
                            if (index >= nodeIds.size) break
                            val nodeId = nodeIds[index]
                            val result = try {
                                probeOverPort(ports[index], url, timeout, speed)
                            } catch (error: CancellationException) {
                                throw error
                            } catch (_: Throwable) {
                                JSONObject().put("error", "Probe failed").put(
                                    if (speed) "bytesPerSecond" else "latencyMs", if (speed) 0 else -1)
                            }
                            result.put("kind", kind).put("nodeId", nodeId)
                            results[index] = result
                            onResult(nodeId, result)
                        }
                    }
                }.awaitAll()
            }
        }
        results.filterNotNull()
    }

    private fun download(body: ResponseBody, windowMs: Long, job: Job): JSONObject {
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
                job.ensureActive()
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
        job.ensureActive()
        check(bytes > 0) { "No bytes received" }
        val elapsed = minOf(windowMs, SystemClock.elapsedRealtime() - started)
        val throughput = if (elapsed > 2_000) rate(sustainedBytes, elapsed - rampMs) else rate(bytes, elapsed)
        return JSONObject().put("bytesDownloaded", bytes).put("bytesPerSecond", throughput)
            .put("peakBytesPerSecond", rate(peakBytes, minOf(elapsed, peakWindowMs)))
    }

    private fun rate(bytes: Long, duration: Long) = bytes * 1000.0 / duration.coerceAtLeast(1)
}
