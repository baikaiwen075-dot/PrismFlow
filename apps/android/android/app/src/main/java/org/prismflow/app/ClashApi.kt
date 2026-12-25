package org.prismflow.app

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.isActive
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.Proxy
import java.time.Instant
import java.util.concurrent.TimeUnit

internal class ClashApi(private val context: Context) {
    private class Endpoint(val url: HttpUrl, val secret: String)
    @Volatile private var cachedEndpoint: Endpoint? = null
    @Volatile private var generation = 0L

    private val client by lazy {
        OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .connectTimeout(1500, TimeUnit.MILLISECONDS)
            .readTimeout(1500, TimeUnit.MILLISECONDS)
            .build()
    }
    private val streaming by lazy { client.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).build() }
    private val json = "application/json".toMediaType()

    @Synchronized fun invalidate() {
        generation++
        cachedEndpoint = null
    }

    private fun endpoint(): Endpoint {
        cachedEndpoint?.let { return it }
        val current = generation
        val session = context.readJson(ProxyVpnService.SESSION) ?: throw IOException("Missing VPN session")
        val api = try {
            JSONObject(session.getString("configJson")).getJSONObject("experimental").getJSONObject("clash_api")
        } catch (error: JSONException) {
            throw IOException("Missing Clash configuration", error)
        }
        val address = api.getString("external_controller")
        require(address.substringBefore(':') == "127.0.0.1")
        val port = address.substringAfter(':').toInt()
        val url = HttpUrl.Builder().scheme("http").host("127.0.0.1").port(port).build()
        val secret = api.getString("secret")
        require(secret.isNotBlank())
        val resolved = Endpoint(url, secret)
        // Invalidation on the main thread must not block on disk or JSON parsing.
        synchronized(this) {
            if (current != generation) throw IOException("VPN session changed")
            cachedEndpoint = resolved
        }
        return resolved
    }

    private fun Endpoint.call(path: String, method: String = "GET", id: String? = null, body: JSONObject? = null): Call {
        val target = url.newBuilder().addPathSegment(path)
        if (id != null) {
            require(id.isNotBlank() && id != "." && id != "..")
            target.addPathSegment(id)
        }
        val request = Request.Builder().url(target.build()).header("Authorization", "Bearer $secret")
            .method(method, body?.toString()?.toRequestBody(json)).build()
        return (if (path == "traffic") streaming else client).newCall(request)
    }

    private inline fun <T> Call.checked(block: (Response) -> T): T = execute().use { response ->
        if (response.code == 401) throw IOException("Clash authorization changed")
        check(response.isSuccessful) { "Clash API request failed" }
        block(response)
    }

    private fun request(path: String, method: String = "GET", id: String? = null, body: JSONObject? = null): JSONObject? {
        repeat(2) { attempt ->
            try {
                if (cachedEndpoint == null && !ProxyVpnService.status(context).optBoolean("running")) {
                    check(method == "GET" || method == "DELETE")
                    return null
                }
                return endpoint().call(path, method, id, body).checked {
                    if (method == "GET") JSONObject(checkNotNull(it.body).string()) else null
                }
            } catch (error: IOException) {
                invalidate()
                if (attempt != 0) throw error
            }
        }
        return null
    }

    fun selectProxy(group: String, name: String) {
        require(group.isNotBlank() && name.isNotBlank())
        request("proxies", "PUT", group, JSONObject().put("name", name))
    }

    fun patchMode(mode: String) {
        request("configs", "PATCH", body = JSONObject().put("mode", clashModeName(mode)))
    }

    suspend fun streamTraffic(onTick: (up: Long, down: Long, upTotal: Long, downTotal: Long) -> Unit) {
        val endpoint = endpoint()
        val initial = endpoint.call("connections")
        val totals = try {
            withCancellationHook(initial::cancel) {
                initial.checked { JSONObject(checkNotNull(it.body).string()) }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            null
        }
        var upTotal = totals?.optLong("uploadTotal") ?: 0L
        var downTotal = totals?.optLong("downloadTotal") ?: 0L
        val call = endpoint.call("traffic")
        withCancellationHook(call::cancel) { job ->
            call.checked { response ->
                val source = checkNotNull(response.body).source()
                while (job.isActive) {
                    val line = source.readUtf8LineStrict(1024L * 1024)
                    if (line.isBlank()) continue
                    val data = JSONObject(line)
                    val up = data.optLong("up")
                    val down = data.optLong("down")
                    upTotal = data.optLong("upTotal", upTotal + up)
                    downTotal = data.optLong("downTotal", downTotal + down)
                    if (job.isActive) onTick(up, down, upTotal, downTotal)
                }
            }
        }
    }

    fun connections(): JSONArray {
        val rows = request("connections")?.optJSONArray("connections") ?: return JSONArray()
        val result = JSONArray()
        for (index in 0 until rows.length()) {
            val row = rows.getJSONObject(index)
            val meta = row.optJSONObject("metadata") ?: JSONObject()
            val host = meta.optString("host")
            val address = meta.optString("destinationIP").ifBlank { host }
            val port = meta.optString("destinationPort")
            val destination = if (port.isBlank()) address
                else if (':' in address) "[$address]:$port" else "$address:$port"
            result.put(JSONObject().put("id", row.getString("id")).put("host", host)
                .put("destination", destination).put("network", meta.optString("network"))
                .put("processName", meta.optString("process")).put("rule", row.optString("rule"))
                .put("chains", row.optJSONArray("chains") ?: JSONArray())
                .put("upload", row.optLong("upload")).put("download", row.optLong("download"))
                .put("startedAt", runCatching { Instant.parse(row.getString("start")).toEpochMilli() }.getOrDefault(0)))
        }
        return result
    }

    fun close(id: String?) {
        request("connections", "DELETE", id)
    }
}
