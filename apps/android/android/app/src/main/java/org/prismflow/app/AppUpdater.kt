package org.prismflow.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.Proxy
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

internal object AppUpdater {
    private val baseClient = OkHttpClient.Builder()
        .followRedirects(true)
        .followSslRedirects(true)
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    private fun buildClient(proxy: Proxy?): OkHttpClient = baseClient.newBuilder()
        .proxy(proxy ?: Proxy.NO_PROXY)
        .build()

    private fun <T> executeWithFallback(
        request: Request,
        proxy: Proxy?,
        read: (okhttp3.Response) -> T,
    ): T {
        if (proxy != null) {
            try {
                return buildClient(proxy).newCall(request).execute().use(read)
            } catch (_: IOException) {
                // Fall back to direct connection if local proxy is unavailable.
            }
        }
        return buildClient(null).newCall(request).execute().use(read)
    }

    private fun parseSha256Sums(text: String): Map<String, String> {
        val result = mutableMapOf<String, String>()
        val pattern = Regex("^\\s*([0-9a-fA-F]{64})\\s+\\*?(.+?)\\s*$")
        for (line in text.lineSequence()) {
            val match = pattern.matchEntire(line) ?: continue
            val filename = match.groupValues[2].removePrefix("./").substringAfterLast('/').substringAfterLast('\\')
            if (filename.isNotEmpty()) result[filename] = match.groupValues[1].lowercase()
        }
        return result
    }

    fun installFromGithub(
        context: Context,
        currentVersion: String,
        repo: String,
        proxy: Proxy?,
        onProgress: (stage: String, received: Long, total: Long, bps: Long, message: String?) -> Unit,
    ): JSObject {
        require(Regex("[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+").matches(repo))
        require(repo.split('/').none { it == "." || it == ".." })

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            val settingsIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(settingsIntent)
            return JSObject().put("started", false).put("action", "permission_required")
        }

        onProgress("checking", 0, 0, 0, null)
        val userAgent = "PrismFlow/$currentVersion"
        val apiReq = Request.Builder()
            .url("https://api.github.com/repos/$repo/releases/latest")
            .header("User-Agent", userAgent)
            .header("Accept", "application/vnd.github+json")
            .build()

        val release = executeWithFallback(apiReq, proxy) { response ->
            check(response.isSuccessful) { "GitHub Releases returned HTTP ${response.code}" }
            JSONObject(checkNotNull(response.body).string())
        }

        val latestVersion = release.getString("tag_name").removePrefix("v")
        if (latestVersion == currentVersion.removePrefix("v")) {
            onProgress("done", 0, 0, 0, currentVersion)
            return JSObject().put("started", false).put("version", currentVersion).put("action", "up_to_date")
        }

        val downloadPrefix = "https://github.com/$repo/releases/download/"
        val assets = release.optJSONArray("assets")
        var apkName: String? = null
        var apkUrl: String? = null
        var apkSize = 0L
        var checksumUrl: String? = null

        if (assets != null) {
            for (index in 0 until assets.length()) {
                val asset = assets.optJSONObject(index) ?: continue
                val name = asset.optString("name")
                val url = asset.optString("browser_download_url")
                if (!url.startsWith(downloadPrefix)) continue
                if (name == "SHA256SUMS.txt") {
                    checksumUrl = url
                } else if (name.endsWith(".apk", ignoreCase = true)) {
                    val isReleaseApk = !name.contains("debug", ignoreCase = true)
                    if (apkUrl == null || isReleaseApk) {
                        apkName = name
                        apkUrl = url
                        apkSize = asset.optLong("size", 0L).coerceAtLeast(0L)
                    }
                }
            }
        }
        val targetName = checkNotNull(apkName) { "No Android APK found in release v$latestVersion" }
        val targetUrl = checkNotNull(apkUrl) { "No Android APK download URL found" }

        val updatesDir = File(context.cacheDir, "updates").apply { mkdirs() }
        val apkFile = File(updatesDir, "PrismFlow-update.apk")
        val tmpFile = File(updatesDir, "PrismFlow-update.apk.part")
        if (tmpFile.exists()) tmpFile.delete()

        onProgress("downloading", 0, apkSize, 0, null)
        val downloadReq = Request.Builder().url(targetUrl).header("User-Agent", userAgent).build()
        val digest = MessageDigest.getInstance("SHA-256")
        var received = 0L
        var total = apkSize

        try {
            executeWithFallback(downloadReq, proxy) { response ->
                check(response.isSuccessful && response.request.url.isHttps) { "APK download failed" }
                val body = checkNotNull(response.body)
                digest.reset()
                received = 0L
                if (body.contentLength() > 0) total = body.contentLength()
                val startedAt = SystemClock.elapsedRealtime()
                var lastEmit = 0L
                val buffer = ByteArray(64 * 1024)
                body.byteStream().use { input ->
                    FileOutputStream(tmpFile).use { output ->
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            output.write(buffer, 0, count)
                            digest.update(buffer, 0, count)
                            received += count
                            val now = SystemClock.elapsedRealtime()
                            if (now - lastEmit >= 200 || (total > 0 && received >= total)) {
                                lastEmit = now
                                val elapsedSec = ((now - startedAt).coerceAtLeast(100)) / 1000.0
                                onProgress("downloading", received, total, (received / elapsedSec).toLong(), null)
                            }
                        }
                    }
                }
            }

            if (checksumUrl != null) {
                onProgress("verifying", received, total, 0, null)
                val sumReq = Request.Builder().url(checksumUrl).header("User-Agent", userAgent).build()
                val sumsText = executeWithFallback(sumReq, proxy) { response ->
                    check(response.isSuccessful && response.request.url.isHttps) { "Could not download SHA256SUMS.txt" }
                    checkNotNull(response.body).string()
                }
                val expected = parseSha256Sums(sumsText)[targetName]
                if (expected != null) {
                    val actual = digest.digest().joinToString("") { "%02x".format(it) }
                    check(actual == expected) { "APK SHA-256 verification failed" }
                }
            }

            if (apkFile.exists()) apkFile.delete()
            check(tmpFile.renameTo(apkFile)) { "Could not stage APK file" }

            onProgress("installing", received, total, 0, latestVersion)
            val contentUri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(installIntent)
            onProgress("done", received, total, 0, latestVersion)
            return JSObject().put("started", true).put("version", latestVersion).put("action", "installer_opened")
        } catch (error: Throwable) {
            tmpFile.delete()
            onProgress("error", received, total, 0, error.message)
            throw error
        }
    }
}
