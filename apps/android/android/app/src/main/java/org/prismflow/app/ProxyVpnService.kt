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
import android.net.ConnectivityManager
import android.net.Network
import android.net.VpnService
import android.os.Build
import android.os.Handler
import android.os.Looper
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
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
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

private val volatileNodeKeys = setOf("metrics", "updatedAt", "createdAt")
private val nonCoreSettings = setOf(
    "theme", "language", "updateRepo", "webdavSync",
    "delayTestUrl", "delayTestTimeoutMs", "delayTestConcurrency", "customDelayTestUrls",
    "speedTestUrl", "speedTestTimeoutMs", "speedTestConcurrency", "customSpeedTestUrls",
)

// Preserve Android JSONObject's insertion order and reuse nested values without reparsing them.
private fun JSONObject.withoutKeys(excluded: Set<String>): JSONObject {
    val result = JSONObject()
    for (key in keys()) if (key !in excluded) result.put(key, opt(key))
    return result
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
            nodes.put(item.withoutKeys(volatileNodeKeys))
        }
    }
    normalized.put("nodes", nodes)
    normalized.put("rules", state.optJSONArray("rules") ?: JSONArray())
    normalized.put("scenarios", state.optJSONArray("scenarios") ?: JSONArray())
    state.optJSONObject("settings")?.let { normalized.put("settings", it.withoutKeys(nonCoreSettings)) }
    return digest.digest(normalized.toString().toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }
}

internal fun JSONArray.strings(): List<String> = (0 until length()).map(::getString)

class ProxyVpnService : VpnService() {
    private val main = Handler(Looper.getMainLooper())
    private val tunnelLock = Any()
    @Volatile private var stopping = false
    private val notifications by lazy { checkNotNull(getSystemService(NotificationManager::class.java)) }
    private var core: Closeable? = null
    private var tunnel: ParcelFileDescriptor? = null
    @Volatile private var perApp = JSONObject()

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
                    check(!stopping && prepare(this) == null)
                    val session = checkNotNull(readJson(SESSION))
                    val nodeName = session.optString("nodeName")
                    val language = session.optString("language")
                    postNotification(false, nodeName, language)
                    val config = session.getString("configJson")
                    perApp = session.getJSONObject("perApp")
                    val effectiveConfig = withInstalledPackages(config)
                    core = LibboxAdapter.start(this, effectiveConfig, this)
                    check(!stopping && synchronized(tunnelLock) { tunnel != null }) { "A TUN inbound is required" }
                    status = JSONObject().put("running", true).put("pid", Process.myPid())
                        .put("nodeId", session.getString("nodeId")).put("startedAt", System.currentTimeMillis())
                }
            } catch (_: Throwable) {
                closeCore()
                status = JSONObject().put("running", false).put("error", "VPN operation failed")
                emitLog("VPN operation failed. Check the node, TUN settings and libbox version.", "error")
            } finally {
                val published = runCatching { publish(status.put("request", request)) }.isSuccess
                if (published && !stopping && status.optBoolean("running")) {
                    // Publish before posting so a concurrent permission callback can always re-post.
                    runCatching { refreshNotification() }
                } else {
                    if (!published) closeCore()
                    stopSelf(startId)
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun refreshNotification() {
        val session = checkNotNull(readJson(SESSION))
        postNotification(true, session.optString("nodeName"), session.optString("language"))
    }

    private fun postNotification(connected: Boolean, nodeName: String, language: String) {
        main.post {
            if (!stopping) runCatching {
                notifications.notify(NOTIFICATION, notification(connected, nodeName, language))
            }
        }
    }

    private fun publish(status: JSONObject) {
        writeJson(STATUS, status)
        runCatching { sendBroadcast(Intent(STATUS_CHANGED).setPackage(packageName)) }
        runCatching { TileService.requestListeningState(this, ComponentName(this, ProxyTileService::class.java)) }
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

    @Suppress("DEPRECATION")
    private fun isPackageInstalled(name: String): Boolean = try {
        packageManager.getApplicationInfo(name, 0)
        true
    } catch (_: PackageManager.NameNotFoundException) {
        false
    }

    private fun installedPackages(mode: String): List<String> {
        val rawPackages = perApp.getJSONArray("packages").strings()
        val resolved = resolvePerAppPackages(mode, rawPackages, packageName, ::isPackageInstalled)
        if (mode == "include") {
            // An empty Android allowlist would route all apps, including PrismFlow.
            require(resolved.selectedInstalledCount > 0) { "Select at least one installed application" }
        }
        return resolved.effectivePackages
    }

    // libbox resolves package names to UIDs before openTun. Keep the synced selection intact on disk.
    private fun withInstalledPackages(config: String): String {
        val mode = perApp.getString("mode")
        val packages = installedPackages(mode)
        val effective = JSONObject(config)
        val inbounds = effective.optJSONArray("inbounds") ?: return config
        for (i in 0 until inbounds.length()) {
            val inbound = inbounds.getJSONObject(i)
            if (inbound.optString("type") != "tun") continue
            inbound.remove("include_package")
            inbound.remove("exclude_package")
            if (packages.isNotEmpty()) inbound.put("${mode}_package", JSONArray(packages))
        }
        return effective.toString()
    }

    internal fun openTun(options: Any): Int {
        val builder = Builder().setSession(getString(R.string.app_name)).setMtu(options.call("getMTU") as Int)
        fun prefixes(name: String, apply: (String, Int) -> Unit) {
            val iterator = options.call(name) ?: return
            while (iterator.call("hasNext") == true) {
                val prefix = checkNotNull(iterator.call("next"))
                apply(prefix.call("address") as String, prefix.call("prefix") as Int)
            }
        }
        prefixes("getInet4Address") { ip, bits -> builder.addAddress(ip, bits) }
        prefixes("getInet6Address") { ip, bits -> builder.addAddress(ip, bits) }
        if (options.call("getAutoRoute") == true) {
            val dnsMode = options.call("getDNSMode")?.call("getValue") as? String
            if (dnsMode != "disabled") {
                val dnsIterator = options.call("getDNSServerAddress")
                if (dnsIterator != null) {
                    while (dnsIterator.call("hasNext") == true) {
                        val server = dnsIterator.call("next") as? String
                        if (!server.isNullOrBlank()) builder.addDnsServer(server)
                    }
                }
            }
            prefixes("getInet4RouteRange") { ip, bits -> builder.addRoute(ip, bits) }
            prefixes("getInet6RouteRange") { ip, bits -> builder.addRoute(ip, bits) }
        }

        val mode = perApp.getString("mode")
        val packages = installedPackages(mode)
        if (mode == "include") {
            val added = packages.count { name ->
                try { builder.addAllowedApplication(name); true } catch (_: PackageManager.NameNotFoundException) { false }
            }
            require(added > 0) { "Select at least one installed application" }
        } else {
            builder.addDisallowedApplication(packageName)
            packages.forEach { name ->
                try { builder.addDisallowedApplication(name) } catch (_: PackageManager.NameNotFoundException) { }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) builder.setMetered(false)
        val connectivity = checkNotNull(getSystemService(ConnectivityManager::class.java))
        // Serialize snapshot + establish with callbacks so a handover cannot get lost in between.
        return synchronized(tunnelLock) {
            check(!stopping)
            connectivity.physicalNetworks().best()?.let { builder.setUnderlyingNetworks(arrayOf(it)) }
            val descriptor = checkNotNull(builder.establish()) { "VPN consent revoked" }
            runCatching { tunnel?.close() }
            tunnel = descriptor
            descriptor.fd
        }
    }

    internal fun updateUnderlyingNetwork(network: Network?) {
        synchronized(tunnelLock) {
            if (tunnel != null && !stopping) {
                runCatching { setUnderlyingNetworks(network?.let { arrayOf(it) }) }
            }
        }
    }

    internal fun emitLog(message: String, level: String = "info") {
        sendBroadcast(Intent(LOG).setPackage(packageName).putExtra("message", message.take(4096)).putExtra("level", level))
    }

    private fun closeCore() {
        // Never hold tunnelLock while libbox waits for a network callback to finish.
        val descriptor = synchronized(tunnelLock) { tunnel.also { tunnel = null } }
        runCatching { core?.close() }
        core = null
        runCatching { descriptor?.close() }
    }

    override fun onRevoke() {
        // Android can revoke consent on a binder thread, with background service starts restricted.
        stopping = true
        super.onRevoke()
    }

    override fun onDestroy() {
        stopping = true
        stopForeground(STOP_FOREGROUND_REMOVE)
        worker.execute {
            closeCore()
            runCatching {
                val last = readJson(STATUS)
                if (last?.optBoolean("running") == true) publish(last.put("running", false))
            }
        }
        super.onDestroy()
    }

    companion object {
        // A newly created service must wait for the previous service's asynchronous shutdown.
        private val worker = ThreadPoolExecutor(1, 1, 30, TimeUnit.SECONDS, LinkedBlockingQueue<Runnable>()).apply {
            allowCoreThreadTimeOut(true)
        }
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
