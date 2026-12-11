package org.prismflow.app

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.drawable.Icon
import android.net.VpnService
import android.os.ParcelFileDescriptor
import android.os.Process
import android.service.quicksettings.TileService
import org.json.JSONArray
import org.json.JSONObject
import org.prismflow.app.LibboxAdapter.call
import java.io.Closeable
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

private val jsonWriteSeq = AtomicLong(0L)

internal fun Context.readJson(name: String): JSONObject? {
    val target = File(filesDir, name)
    var lastError: Exception? = null
    repeat(3) { attempt ->
        if (!target.exists()) return null
        try {
            return JSONObject(target.readText(Charsets.UTF_8))
        } catch (_: FileNotFoundException) {
            return null
        } catch (error: Exception) {
            lastError = error
            if (attempt < 2) {
                try {
                    Thread.sleep(15L)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return null
                }
            }
        }
    }
    throw checkNotNull(lastError)
}

internal fun Context.writeJson(name: String, value: JSONObject) {
    val dir = filesDir.apply { mkdirs() }
    val target = File(dir, name)
    val tmp = File(dir, "$name.${Process.myPid()}.${Thread.currentThread().id}.${jsonWriteSeq.incrementAndGet()}.tmp")
    val bytes = value.toString().toByteArray(Charsets.UTF_8)
    try {
        FileOutputStream(tmp).use { output ->
            output.write(bytes)
            output.flush()
            output.fd.sync()
        }
        try {
            Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } catch (_: Exception) {
            Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }
    } catch (error: Exception) {
        tmp.delete()
        throw error
    }
}

internal fun routingConfigFingerprint(state: JSONObject?): String {
    if (state == null) return ""
    val digest = MessageDigest.getInstance("SHA-256")
    val normalized = JSONObject()
    val nodes = JSONArray()
    val rawNodes = state.optJSONArray("nodes")
    if (rawNodes != null) {
        for (i in 0 until rawNodes.length()) {
            val item = rawNodes.optJSONObject(i) ?: continue
            val copy = JSONObject(item.toString())
            copy.remove("metrics")
            copy.remove("updatedAt")
            copy.remove("createdAt")
            nodes.put(copy)
        }
    }
    normalized.put("nodes", nodes)
    normalized.put("rules", state.optJSONArray("rules") ?: JSONArray())
    normalized.put("scenarios", state.optJSONArray("scenarios") ?: JSONArray())
    val rawSettings = state.optJSONObject("settings")
    if (rawSettings != null) {
        val settings = JSONObject(rawSettings.toString())
        for (nonCore in listOf(
            "theme", "language", "updateRepo", "webdavSync",
            "delayTestUrl", "delayTestTimeoutMs", "delayTestConcurrency", "customDelayTestUrls",
            "speedTestUrl", "speedTestTimeoutMs", "speedTestConcurrency", "customSpeedTestUrls",
        )) {
            settings.remove(nonCore)
        }
        normalized.put("settings", settings)
    }
    return digest.digest(normalized.toString().toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }
}

internal fun JSONArray.strings(): List<String> = (0 until length()).map(::getString)

class ProxyVpnService : VpnService() {
    private val worker = Executors.newSingleThreadExecutor()
    private val notifications by lazy { checkNotNull(getSystemService(NotificationManager::class.java)) }
    private var core: Closeable? = null
    private var tunnel: ParcelFileDescriptor? = null
    private var perApp = JSONObject()

    override fun onCreate() {
        super.onCreate()
        notifications.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.vpn_channel), NotificationManager.IMPORTANCE_LOW))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == REFRESH_NOTIFICATION) {
            worker.execute {
                if (core != null) {
                    runCatching { refreshNotification() }
                } else {
                    stopSelf(startId)
                }
            }
            return START_NOT_STICKY
        }
        val request = intent?.getStringExtra("request").orEmpty()
        val starting = intent?.action == START || intent?.action == RESTART
        val clearRuleSetCache = intent?.action == RESTART && intent.getBooleanExtra(CLEAR_RULE_SET_CACHE, false)
        if (starting && !clearRuleSetCache) startForeground(NOTIFICATION, notification(false))
        worker.execute {
            var status = JSONObject().put("running", false)
            try {
                val shouldStart = starting && (!clearRuleSetCache || core != null)
                closeCore()
                if (clearRuleSetCache) ruleSetCacheFiles(this).forEach { file ->
                    check(!file.isFile || file.delete() || !file.exists()) { "Could not clear rule-set cache" }
                }
                if (shouldStart) {
                    check(prepare(this) == null)
                    val session = checkNotNull(readJson(SESSION))
                    val nodeName = session.optString("nodeName")
                    val language = session.optString("language")
                    runCatching { notifications.notify(NOTIFICATION, notification(false, nodeName, language)) }
                    val config = session.getString("configJson")
                    perApp = session.getJSONObject("perApp")
                    core = LibboxAdapter.start(this, config, this)
                    check(tunnel != null) { "A TUN inbound is required" }
                    status = JSONObject().put("running", true).put("pid", Process.myPid())
                        .put("nodeId", session.getString("nodeId")).put("startedAt", System.currentTimeMillis())
                }
            } catch (_: Throwable) {
                closeCore()
                status = JSONObject().put("running", false).put("error", "VPN operation failed")
                emitLog("VPN operation failed. Check the node, TUN settings and libbox version.", "error")
            } finally {
                publish(status.put("request", request))
                if (status.optBoolean("running")) {
                    // Publish before posting so a concurrent permission callback can always re-post.
                    runCatching { refreshNotification() }
                } else {
                    stopSelf(startId)
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun refreshNotification() {
        val session = checkNotNull(readJson(SESSION))
        notifications.notify(NOTIFICATION,
            notification(true, session.optString("nodeName"), session.optString("language")))
    }

    private fun publish(status: JSONObject) {
        writeJson(STATUS, status)
        sendBroadcast(Intent(STATUS_CHANGED).setPackage(packageName))
        TileService.requestListeningState(this, ComponentName(this, ProxyTileService::class.java))
    }

    private fun notification(connected: Boolean, nodeName: String = "", language: String = ""): Notification {
        val labels = if (language.isBlank()) this else {
            val locale = if (language.startsWith("zh", ignoreCase = true)) Locale.SIMPLIFIED_CHINESE else Locale.US
            createConfigurationContext(Configuration(resources.configuration).apply { setLocale(locale) })
        }
        val actionFlags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, command(this, STOP), actionFlags)
        val restart = PendingIntent.getForegroundService(this, 2, command(this, RESTART), actionFlags)
        val actionIcon = Icon.createWithResource(this, R.drawable.ic_prism)
        return Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_prism)
            .setContentTitle(nodeName.ifBlank { getString(R.string.app_name) })
            .setContentText(labels.getString(if (connected) R.string.vpn_connected else R.string.vpn_connecting))
            .setContentIntent(open).setOngoing(true)
            .addAction(Notification.Action.Builder(actionIcon, labels.getString(R.string.vpn_stop), stop).build())
            .addAction(Notification.Action.Builder(actionIcon, labels.getString(R.string.vpn_restart), restart).build())
            .build()
    }

    internal fun openTun(options: Any): Int {
        val builder = Builder().setSession(getString(R.string.app_name)).setMtu(options.call("getMTU") as Int)
        fun prefixes(name: String, apply: (String, Int) -> Unit) {
            val iterator = checkNotNull(options.call(name))
            while (iterator.call("hasNext") == true) {
                val prefix = checkNotNull(iterator.call("next"))
                apply(prefix.call("address") as String, prefix.call("prefix") as Int)
            }
        }
        prefixes("getInet4Address") { ip, bits -> builder.addAddress(ip, bits) }
        prefixes("getInet6Address") { ip, bits -> builder.addAddress(ip, bits) }
        if (options.call("getAutoRoute") == true) {
            val dns = checkNotNull(options.call("getDNSServerAddress"))
            builder.addDnsServer(dns.call("getValue") as String)
            prefixes("getInet4RouteRange") { ip, bits -> builder.addRoute(ip, bits) }
            prefixes("getInet6RouteRange") { ip, bits -> builder.addRoute(ip, bits) }
        }

        val mode = perApp.getString("mode")
        val packages = perApp.getJSONArray("packages").strings().toSet() - packageName
        if (mode == "include") {
            val installed = packages.count { name ->
                try { builder.addAllowedApplication(name); true } catch (_: PackageManager.NameNotFoundException) { false }
            }
            // An empty Android allowlist would route all apps, including PrismFlow.
            require(installed > 0) { "Select at least one installed application" }
        } else {
            builder.addDisallowedApplication(packageName)
            if (mode == "exclude") packages.forEach { name ->
                try { builder.addDisallowedApplication(name) } catch (_: PackageManager.NameNotFoundException) { }
            }
        }
        val descriptor = checkNotNull(builder.establish()) { "VPN consent revoked" }
        tunnel?.close()
        tunnel = descriptor
        return descriptor.fd
    }

    internal fun emitLog(message: String, level: String = "info") {
        sendBroadcast(Intent(LOG).setPackage(packageName).putExtra("message", message.take(4096)).putExtra("level", level))
    }

    private fun closeCore() {
        runCatching { core?.close() }
        core = null
        runCatching { tunnel?.close() }
        tunnel = null
    }

    override fun onRevoke() {
        startService(command(this, STOP))
    }

    override fun onDestroy() {
        worker.execute {
            closeCore()
            val last = readJson(STATUS)
            if (last?.optBoolean("running") == true) publish(last.put("running", false))
        }
        worker.shutdown()
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "proxy-vpn"
        private const val NOTIFICATION = 1
        internal const val START = "org.prismflow.app.START"
        internal const val STOP = "org.prismflow.app.STOP"
        internal const val RESTART = "org.prismflow.app.RESTART"
        internal const val REFRESH_NOTIFICATION = "org.prismflow.app.REFRESH_NOTIFICATION"
        internal const val CLEAR_RULE_SET_CACHE = "clearRuleSetCache"
        internal const val STATUS_CHANGED = "org.prismflow.app.STATUS"
        internal const val LOG = "org.prismflow.app.LOG"
        internal const val SESSION = "vpn-session.json"
        internal const val STATUS = "vpn-status.json"

        internal fun command(context: Context, action: String, request: String = "") =
            Intent(context, ProxyVpnService::class.java).setAction(action).putExtra("request", request)

        internal fun ruleSetCacheFiles(context: Context): List<File> = with(context) {
            listOf(File(filesDir, "vpn-core/work"), File(filesDir, "vpn-core"), File(cacheDir, "vpn-core"),
                File(filesDir, "runtime"), File(cacheDir, "runtime"), filesDir, cacheDir)
                .map { File(it, "cache.db") }
        }

        @Suppress("DEPRECATION")
        internal fun status(context: Context): JSONObject {
            val status = context.readJson(STATUS) ?: return JSONObject().put("running", false)
            if (status.optBoolean("running")) {
                val manager = checkNotNull(context.getSystemService(ActivityManager::class.java))
                val alive = manager.getRunningServices(Int.MAX_VALUE).any {
                    it.service.className == ProxyVpnService::class.java.name && it.pid == status.optInt("pid")
                }
                if (!alive) return JSONObject().put("running", false)
            }
            return status
        }
    }
}
