package org.prismflow.app

import android.util.Base64
import com.getcapacitor.JSObject
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.Proxy
import java.net.URI
import java.net.URLDecoder
import java.util.concurrent.TimeUnit

internal object WebDavClient {
    private const val MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
    private const val LAN_ONLY = "Plain HTTP WebDAV requires a loopback or private LAN address"
    private const val DOWNLOAD_TOO_LARGE = "WebDAV download exceeds 16 MB"
    private val jsonType = "application/json; charset=utf-8".toMediaType()
    private val ipv4Host = Regex("[0-9.]+")

    internal class Failure(override val message: String) : IOException(message)

    // Android's HttpURLConnection cannot send PROPFIND or MKCOL.
    private val client = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .callTimeout(20, TimeUnit.SECONDS)
        .build()

    private val lanClient = client.newBuilder().dns(object : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
            val local = Dns.SYSTEM.lookup(hostname).filter(::isLocal)
            if (local.isEmpty()) throw Failure(LAN_ONLY)
            return local
        }
    }).build()

    private data class Connection(val endpoint: HttpUrl, val authorization: String?)

    private fun isLocal(address: InetAddress): Boolean =
        address.isLoopbackAddress || (address is Inet4Address && address.isSiteLocalAddress)

    private fun connection(config: JSONObject): Connection {
        val input = (config.opt("endpoint") as? String)?.trim().orEmpty()
        val authority = runCatching { URI(input).rawAuthority }.getOrNull()
            ?: throw Failure("Invalid WebDAV endpoint")
        val endpoint = input.toHttpUrlOrNull() ?: throw Failure("Invalid WebDAV endpoint")
        if ('@' in authority || endpoint.username.isNotEmpty() || endpoint.password.isNotEmpty()) {
            throw Failure("Enter WebDAV credentials separately from the endpoint URL")
        }
        // OkHttp skips its DNS hook for numeric addresses.
        if (endpoint.scheme == "http" && (':' in endpoint.host || ipv4Host.matches(endpoint.host))) {
            val address = runCatching { InetAddress.getByName(endpoint.host) }.getOrNull()
            if (address == null || !isLocal(address)) throw Failure(LAN_ONLY)
        }
        val username = config.opt("username") as? String ?: throw Failure("Invalid WebDAV credentials")
        val password = if (config.has("password")) {
            config.opt("password") as? String ?: throw Failure("Invalid WebDAV credentials")
        } else ""
        if (':' in username) throw Failure("Invalid WebDAV credentials")
        val authorization = if (username.isEmpty() && password.isEmpty()) null else {
            val credentials = "$username:$password".toByteArray(Charsets.UTF_8)
            "Basic " + Base64.encodeToString(credentials, Base64.NO_WRAP)
        }
        return Connection(endpoint.newBuilder().fragment(null).build(), authorization)
    }

    private fun pathSegments(config: JSONObject): List<String> {
        val path = (config.opt("remotePath") as? String)?.trim().orEmpty().ifEmpty { "/prismflow.json" }
        val segments = path.replace('\\', '/').split('/').filter { it.isNotEmpty() }.map { part ->
            val segment = try {
                URLDecoder.decode(part.replace("+", "%2B"), "UTF-8")
            } catch (_: IllegalArgumentException) {
                throw Failure("Invalid WebDAV remote path")
            }
            if (segment == ".." || segment.any { it == '/' || it == '\\' || it.isISOControl() }) {
                throw Failure("Invalid WebDAV remote path")
            }
            segment
        }.filter { it != "." }
        if (segments.isEmpty()) throw Failure("Invalid WebDAV remote path")
        return segments
    }

    private fun remoteUrl(endpoint: HttpUrl, segments: List<String>): HttpUrl {
        val target = endpoint.newBuilder()
            .encodedPath(endpoint.encodedPath.trimEnd('/').ifEmpty { "/" })
        segments.forEach { target.addPathSegment(it) }
        return target.build()
    }

    private fun <T> request(
        connection: Connection,
        method: String,
        url: HttpUrl = connection.endpoint,
        body: RequestBody? = null,
        read: (Response) -> T,
    ): T {
        val request = Request.Builder().url(url).method(method, body).apply {
            connection.authorization?.let { header("Authorization", it) }
            if (method == "PROPFIND") header("Depth", "0")
        }.build()
        val transport = if (url.scheme == "http") lanClient else client
        try {
            return transport.newCall(request).execute().use(read)
        } catch (error: Failure) {
            throw error
        } catch (_: InterruptedIOException) {
            throw Failure("WebDAV request timed out")
        } catch (_: IOException) {
            throw Failure("WebDAV connection failed")
        }
    }

    fun test(config: JSONObject): JSObject = try {
        val connection = connection(config)
        var status = request(connection, "PROPFIND") { it.code }
        if (status == 405 || status == 501) status = request(connection, "OPTIONS") { it.code }
        val ok = status in 200..299
        JSObject().put("ok", ok).put("status", status)
            .put("message", if (ok) "WebDAV connection succeeded" else statusMessage(status))
    } catch (error: Failure) {
        JSObject().put("ok", false).put("message", error.message)
    }

    fun upload(config: JSONObject, payload: String): JSObject {
        val connection = connection(config)
        val segments = pathSegments(config)
        requireJson(payload)
        val bytes = payload.toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_DOWNLOAD_BYTES) throw Failure("WebDAV upload exceeds 16 MB")
        for (depth in 1 until segments.size) {
            val parent = remoteUrl(connection.endpoint, segments.take(depth))
            try {
                // A directory may already exist or be managed by the server.
                request(connection, "MKCOL", parent) { it.code }
            } catch (_: Failure) {
                // The final PUT determines whether the backup can be written.
            }
        }
        request(connection, "PUT", remoteUrl(connection.endpoint, segments), bytes.toRequestBody(jsonType)) {
            if (!it.isSuccessful) throw Failure(statusMessage(it.code))
        }
        return JSObject().put("ok", true).put("syncedAt", System.currentTimeMillis())
    }

    fun download(config: JSONObject): JSObject {
        val connection = connection(config)
        val target = remoteUrl(connection.endpoint, pathSegments(config))
        val payload = request(connection, "GET", target) { response ->
            if (!response.isSuccessful) throw Failure(statusMessage(response.code))
            val body = response.body ?: throw Failure("Invalid WebDAV JSON payload")
            if (body.contentLength() > MAX_DOWNLOAD_BYTES) throw Failure(DOWNLOAD_TOO_LARGE)
            val content = ByteArrayOutputStream()
            val chunk = ByteArray(8192)
            body.byteStream().use { stream ->
                while (true) {
                    val count = stream.read(chunk)
                    if (count < 0) break
                    if (content.size() + count > MAX_DOWNLOAD_BYTES) throw Failure(DOWNLOAD_TOO_LARGE)
                    content.write(chunk, 0, count)
                }
            }
            content.toString(Charsets.UTF_8.name())
        }
        requireJson(payload)
        return JSObject().put("payload", payload)
    }

    private fun requireJson(payload: String) {
        try {
            JSONObject(payload)
        } catch (_: org.json.JSONException) {
            throw Failure("Invalid WebDAV JSON payload")
        }
    }

    private fun statusMessage(status: Int) = "WebDAV server returned HTTP $status"
}
