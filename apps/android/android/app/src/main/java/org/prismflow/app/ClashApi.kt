package org.prismflow.app

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.Proxy
import java.time.Instant

internal class ClashApi(private val context: Context) {
    fun request(path: String, method: String = "GET"): JSONObject? {
        if (!ProxyVpnService.status(context).optBoolean("running")) return null
        val session = context.readJson(ProxyVpnService.SESSION) ?: return null
        val api = JSONObject(session.getString("configJson")).getJSONObject("experimental").getJSONObject("clash_api")
        val endpoint = httpUrl("http://" + api.getString("external_controller"))
        require(endpoint.host == "127.0.0.1" && endpoint.port > 0)
        val token = api.getString("secret")
        require(token.isNotBlank())
        val connection = httpUrl(endpoint.toString() + path).openConnection(Proxy.NO_PROXY) as HttpURLConnection
        return connection.useConnection {
            it.requestMethod = method
            it.instanceFollowRedirects = false
            it.connectTimeout = 1500
            it.readTimeout = 1500
            it.setRequestProperty("Authorization", "Bearer $token")
            check(it.responseCode in 200..299) { "Clash API request failed" }
            if (method == "GET") JSONObject(it.inputStream.bufferedReader().use { reader -> reader.readText() }) else null
        }
    }

    fun connections(): JSONArray {
        val rows = request("/connections")?.optJSONArray("connections") ?: return JSONArray()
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
        request(if (id == null) "/connections" else "/connections/" + Uri.encode(id), "DELETE")
    }
}
