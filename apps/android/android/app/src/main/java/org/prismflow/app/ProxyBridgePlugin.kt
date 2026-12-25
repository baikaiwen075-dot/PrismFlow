package org.prismflow.app

import android.Manifest
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.net.VpnService
import android.os.Build
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.util.UUID

@CapacitorPlugin(
    name = "ProxyBridge",
    permissions = [Permission(alias = "camera", strings = [Manifest.permission.CAMERA])],
)
class ProxyBridgePlugin : Plugin() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val lifecycle = Mutex()
    private val disk = Mutex()
    private var tests: Job? = null
    private var consentPending = false
    private var qrScanPending = false
    private var backupSavePending = false
    private var receiving = false
    private var foreground = true
    private var isRunning = false
    private var trafficJob: Job? = null
    private var statusJob: Job? = null
    private var lastRoutingFingerprint: String? = null
    private val clash by lazy { ClashApi(context) }
    private val logs = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            notifyListeners("log", JSObject().put("message", intent.getStringExtra("message").orEmpty())
                .put("level", intent.getStringExtra("level") ?: "info").put("timestamp", System.currentTimeMillis()))
        }
    }

    private val statusChanges = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            refreshVpnStatus()
        }
    }

    override fun load() {
        ContextCompat.registerReceiver(context, logs, IntentFilter(ProxyVpnService.LOG), ContextCompat.RECEIVER_NOT_EXPORTED)
        ContextCompat.registerReceiver(context, statusChanges, IntentFilter(ProxyVpnService.STATUS_CHANGED),
            ContextCompat.RECEIVER_NOT_EXPORTED)
        receiving = true
        refreshVpnStatus()
    }

    private fun publicStatus(status: JSONObject): JSObject = JSObject.fromJSONObject(status).apply {
        remove("request")
        remove("pid")
        LibboxAdapter.version()?.let { put("coreVersion", it) }
    }

    // A missing or corrupt service status must not prevent loading or saving the user's state.
    private fun vpnRunning(): Boolean =
        runCatching { ProxyVpnService.status(context).optBoolean("running") }.getOrDefault(false)

    private fun refreshVpnStatus() {
        statusJob?.cancel()
        trafficJob?.cancel()
        trafficJob = null
        clash.invalidate()
        statusJob = scope.launch {
            val status = withContext(Dispatchers.IO) {
                runCatching { publicStatus(ProxyVpnService.status(context)) }
                    .getOrElse { JSObject().put("running", false) }
            }
            val wasRunning = isRunning
            isRunning = status.optBoolean("running")
            notifyListeners("statusChange", status)
            if (wasRunning && !isRunning) traffic(0, 0, 0, 0)
            syncTrafficStream()
        }
    }

    private fun syncTrafficStream() {
        if (!foreground || !isRunning) {
            trafficJob?.cancel()
            trafficJob = null
            return
        }
        if (trafficJob?.isActive == true) return
        trafficJob = scope.launch(Dispatchers.IO) {
            var retryDelay = 1000L
            while (isActive) {
                try {
                    clash.streamTraffic { up, down, uploaded, downloaded ->
                        retryDelay = 1000L
                        launch(Dispatchers.Main) { traffic(up, down, uploaded, downloaded) }
                    }
                } catch (error: CancellationException) {
                    throw error
                } catch (_: Exception) {
                    // Reconnect only after a stream failure. Normal ticks perform no disk or service reads.
                }
                delay(retryDelay)
                retryDelay = (retryDelay * 2).coerceAtMost(30_000L)
                clash.invalidate()
                if (!vpnRunning()) {
                    // A terminated VPN process may not have published STATUS_CHANGED.
                    withContext(Dispatchers.Main) { refreshVpnStatus() }
                    break
                }
            }
        }
    }

    override fun handleOnResume() {
        super.handleOnResume()
        foreground = true
        refreshVpnStatus()
    }

    override fun handleOnPause() {
        foreground = false
        syncTrafficStream()
        super.handleOnPause()
    }

    private fun traffic(up: Long, down: Long, uploaded: Long, downloaded: Long) =
        notifyListeners("traffic", JSObject().put("upBps", up).put("downBps", down)
            .put("upTotal", uploaded).put("downTotal", downloaded))

    override fun handleOnDestroy() {
        if (receiving) {
            receiving = false
            runCatching { context.unregisterReceiver(logs) }
            runCatching { context.unregisterReceiver(statusChanges) }
        }
        scope.cancel()
        super.handleOnDestroy()
    }

    private fun run(call: PluginCall, work: suspend () -> JSObject?) {
        scope.launch {
            try {
                val response = work()
                if (response == null) call.resolve() else call.resolve(response)
            } catch (error: CancellationException) {
                call.reject("Operation cancelled")
                throw error
            } catch (error: WebDavClient.Failure) {
                call.reject(error.message)
            } catch (_: Exception) {
                call.reject("Android operation failed")
            }
        }
    }

    private fun io(call: PluginCall, work: () -> JSObject?) {
        run(call) { withContext(Dispatchers.IO) { work() } }
    }

    @PluginMethod fun getPlatformInfo(call: PluginCall) =
        call.resolve(JSObject().put("platform", "android").put("arch", Build.SUPPORTED_ABIS.firstOrNull()))

    @PluginMethod fun getCoreStatus(call: PluginCall) = io(call) {
        publicStatus(ProxyVpnService.status(context))
    }

    @PluginMethod fun getCoreVersion(call: PluginCall) = io(call) {
        JSObject().put("version", LibboxAdapter.version() ?: JSONObject.NULL)
    }

    @Suppress("DEPRECATION")
    private fun appVersion(): String =
        checkNotNull(context.packageManager.getPackageInfo(context.packageName, 0).versionName)

    @PluginMethod fun getAppVersion(call: PluginCall) = io(call) {
        JSObject().put("version", appVersion())
    }

    private fun localProxy(): Proxy? {
        if (!ProxyVpnService.status(context).optBoolean("running")) return null
        val port = runCatching { context.readJson("state.json")?.optJSONObject("settings")?.optInt("mixedPort", 10808) }
            .getOrNull()?.takeIf { it in 1..65535 } ?: 10808
        return Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", port))
    }

    private fun openProxyAware(url: URL, block: (HttpURLConnection) -> JSObject): JSObject {
        val proxy = localProxy()
        if (proxy != null) {
            try {
                return (url.openConnection(proxy) as HttpURLConnection).useConnection(block)
            } catch (_: IOException) {
                // Fall back to direct connection if local mixed proxy is unavailable.
            }
        }
        return (url.openConnection(Proxy.NO_PROXY) as HttpURLConnection).useConnection(block)
    }

    @PluginMethod fun checkAppUpdate(call: PluginCall) = io(call) {
        val repo = checkNotNull(call.getString("repo"))
        require(Regex("[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+").matches(repo))
        require(repo.split('/').none { it == "." || it == ".." })
        val version = appVersion()
        val url = URL("https://api.github.com/repos/$repo/releases/latest")
        openProxyAware(url) {
            it.instanceFollowRedirects = false
            it.connectTimeout = 15_000
            it.readTimeout = 15_000
            it.setRequestProperty("User-Agent", "PrismFlow/$version")
            it.setRequestProperty("Accept", "application/vnd.github+json")
            check(it.responseCode in 200..299)
            JSObject().put("currentVersion", version).put("release", JSONObject(readResponse(it)))
        }
    }

    @PluginMethod fun installAppUpdate(call: PluginCall) = io(call) {
        val repo = call.getString("repo")?.trim().takeUnless { it.isNullOrEmpty() } ?: "baikaiwen075-dot/PrismFlow"
        val version = appVersion()
        AppUpdater.installFromGithub(context, version, repo, localProxy()) { stage, received, total, bps, message ->
            val payload = JSObject()
                .put("target", "app")
                .put("stage", stage)
                .put("receivedBytes", received)
                .put("totalBytes", total)
                .put("bytesPerSecond", bps)
            if (!message.isNullOrBlank()) payload.put("message", message)
            notifyListeners("updateProgress", payload)
        }
    }

    @PluginMethod fun openExternalUrl(call: PluginCall) = run(call) {
        val value = checkNotNull(call.getString("url"))
        val url = URI(value)
        require(value.startsWith("https://") && url.host != null && url.rawUserInfo == null && url.port <= 65535)
        activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(value)).addCategory(Intent.CATEGORY_BROWSABLE))
        null
    }

    @PluginMethod fun setSystemProxy(call: PluginCall) = call.reject("System proxy is Windows-only")
    @PluginMethod fun checkAdminPrivileges(call: PluginCall) = call.resolve(JSObject().put("granted", false))
    @PluginMethod fun downloadCore(call: PluginCall) = call.reject("Android libbox is bundled with the APK")

    @PluginMethod fun scanNativeQr(call: PluginCall) {
        val mode = call.getString("mode") ?: "camera"
        if (mode != "camera" && mode != "gallery") {
            call.reject("Invalid QR scan mode")
            return
        }
        activity.runOnUiThread {
            if (qrScanPending || consentPending || backupSavePending) {
                call.reject("Another Android activity result is pending")
                return@runOnUiThread
            }
            qrScanPending = true
            if (mode == "camera" && getPermissionState("camera") != PermissionState.GRANTED) {
                try {
                    requestPermissionForAlias("camera", call, "cameraPermissionCallback")
                } catch (_: Exception) {
                    qrScanPending = false
                    call.reject("Could not request camera permission")
                }
            } else {
                launchQrScan(call, mode)
            }
        }
    }

    @PermissionCallback
    private fun cameraPermissionCallback(call: PluginCall?) {
        if (call != null && getPermissionState("camera") == PermissionState.GRANTED) {
            launchQrScan(call, "camera")
        } else {
            qrScanPending = false
            call?.reject("Camera permission denied")
        }
    }

    private fun launchQrScan(call: PluginCall, mode: String) {
        scope.launch {
            try {
                val language = call.getString("language") ?: resolveLanguage()
                val intent = Intent(context, QrScanActivity::class.java)
                    .putExtra(QrScanActivity.EXTRA_MODE, mode)
                    .putExtra(QrScanActivity.EXTRA_LANGUAGE, language)
                startActivityForResult(call, intent, "qrScanResult")
            } catch (error: CancellationException) {
                qrScanPending = false
                call.reject("Operation cancelled")
                throw error
            } catch (_: Exception) {
                qrScanPending = false
                call.reject("Could not open the QR scanner")
            }
        }
    }

    private suspend fun resolveLanguage(): String = withContext(Dispatchers.IO) {
        disk.withLock {
            val state = runCatching { context.readJson("state.json") }.getOrNull()
            state?.optJSONObject("settings")?.optString("language").orEmpty().ifBlank { "zh-CN" }
        }
    }

    @ActivityCallback
    private fun qrScanResult(call: PluginCall?, result: ActivityResult) {
        qrScanPending = false
        val text = if (result.resultCode == Activity.RESULT_OK) {
            result.data?.getStringExtra(QrScanActivity.EXTRA_QR_RESULT)?.takeIf { it.isNotBlank() }
        } else null
        call?.resolve(JSObject().put("text", text ?: JSONObject.NULL))
    }

    @PluginMethod fun startProxy(call: PluginCall) {
        clash.invalidate()
        activity.runOnUiThread {
            if (consentPending) {
                call.reject("VPN consent is already pending")
                return@runOnUiThread
            }
            val consent = try {
                VpnService.prepare(context)
            } catch (_: Exception) {
                call.reject("Could not prepare VPN consent")
                return@runOnUiThread
            }
            if (consent == null) start(call) else {
                if (qrScanPending || backupSavePending) {
                    call.reject("Another Android activity result is pending")
                    return@runOnUiThread
                }
                consentPending = true
                try {
                    startActivityForResult(call, consent, "vpnConsent")
                } catch (_: Exception) {
                    consentPending = false
                    call.reject("Could not open VPN consent")
                }
            }
        }
    }

    @ActivityCallback
    private fun vpnConsent(call: PluginCall?, result: ActivityResult) {
        consentPending = false
        if (call == null) return
        if (result.resultCode == Activity.RESULT_OK) start(call) else call.reject("VPN consent denied")
    }

    @PluginMethod fun restartProxy(call: PluginCall) = startProxy(call)

    private fun savedNodeName(nodeId: String): String {
        val nodes = runCatching { context.readJson("state.json") }.getOrNull()?.optJSONArray("nodes") ?: return ""
        return (0 until nodes.length()).asSequence()
            .mapNotNull { nodes.optJSONObject(it) }
            .firstOrNull { it.optString("id") == nodeId }?.optString("name").orEmpty()
    }

    private fun start(call: PluginCall) = run(call) {
        lifecycle.withLock {
            (activity as? MainActivity)?.requestNotifications()
            val config = checkNotNull(call.getString("configJson"))
            val settings = checkNotNull(call.getObject("settings"))
            val perApp = normalizePerApp(settings.getJSONObject("perAppProxy"))
            val nodeId = checkNotNull(call.getString("nodeId"))
            withContext(Dispatchers.IO) {
                disk.withLock {
                    val nodeName = savedNodeName(nodeId).ifBlank { call.getString("nodeName").orEmpty() }
                    val session = JSONObject().put("nodeId", nodeId).put("nodeName", nodeName)
                        .put("language", settings.optString("language"))
                        .put("configJson", config).put("perApp", perApp)
                        .put("stale", false)
                    context.writeJson(ProxyVpnService.SESSION, session)
                }
            }
            sendCommand(ProxyVpnService.START)
            null
        }
    }

    @PluginMethod fun stopProxy(call: PluginCall) = run(call) {
        clash.invalidate()
        lifecycle.withLock {
            if (withContext(Dispatchers.IO) { ProxyVpnService.status(context).optBoolean("running") }) {
                sendCommand(ProxyVpnService.STOP)
            }
            null
        }
    }

    @PluginMethod fun selectNode(call: PluginCall) = hotSwitch(call) { _, config ->
        val nodeId = checkNotNull(call.getString("nodeId"))
        val outboundTag = checkNotNull(call.getString("outboundTag"))
        require(nodeId.isNotBlank() && outboundTag.isNotBlank())
        val outbounds = config.getJSONArray("outbounds")
        val selector = (0 until outbounds.length()).asSequence()
            .mapNotNull { outbounds.optJSONObject(it) }
            .first { it.optString("type") == "selector" && it.optString("tag") == "proxy" }
        val members = selector.getJSONArray("outbounds")
        check((0 until members.length()).any { members.opt(it) == outboundTag })
        clash.selectProxy("proxy", outboundTag)
        selector.put("default", outboundTag)
        nodeId
    }

    @PluginMethod fun setRoutingMode(call: PluginCall) = hotSwitch(call) { session, config ->
        val mode = checkNotNull(call.getString("mode"))
        val api = config.getJSONObject("experimental").getJSONObject("clash_api")
        // Keep the original capabilities across Rule -> Direct -> Rule and tile restarts.
        val compiledMode = if (session.has("compiledMode")) session.getString("compiledMode")
            else api.getString("default_mode")
        val rules = config.optJSONObject("route")?.optJSONArray("rules")
        val modes = (0 until (rules?.length() ?: 0)).mapNotNullTo(mutableSetOf()) {
            rules?.optJSONObject(it)?.opt("clash_mode") as? String
        }
        check(supportsRoutingMode(compiledMode, modes, mode))
        clash.patchMode(mode)
        session.put("compiledMode", compiledMode)
        api.put("default_mode", clashModeName(mode))
        null
    }

    // A successful selector change returns its node ID. A mode change only updates the session.
    private fun hotSwitch(call: PluginCall, change: (JSONObject, JSONObject) -> String?) = run(call) {
        lifecycle.withLock {
            try {
                val updatedStatus = withContext(Dispatchers.IO) {
                    val status = ProxyVpnService.status(context)
                    check(status.optBoolean("running"))
                    disk.withLock {
                        val session = checkNotNull(context.readJson(ProxyVpnService.SESSION))
                        val config = JSONObject(session.getString("configJson"))
                        val nodeId = change(session, config)
                        session.put("configJson", config.toString())
                        if (nodeId != null) {
                            session.put("nodeId", nodeId).put("nodeName", savedNodeName(nodeId))
                        }
                        // A notification action can stop or replace the VPN in the other process.
                        val current = checkNotNull(context.readJson(ProxyVpnService.STATUS))
                        check(current.optBoolean("running") && current.optLong("startedAt") == status.optLong("startedAt"))
                        context.writeJson(ProxyVpnService.SESSION, session)
                        if (nodeId == null) null else {
                            current.put("nodeId", nodeId)
                            context.writeJson(ProxyVpnService.STATUS, current)
                            publicStatus(current)
                        }
                    }
                }
                if (updatedStatus != null) {
                    context.startService(ProxyVpnService.command(context, ProxyVpnService.REFRESH_NOTIFICATION))
                    notifyListeners("statusChange", updatedStatus)
                }
                JSObject().put("switched", true)
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                JSObject().put("switched", false)
            }
        }
    }

    private suspend fun sendCommand(action: String, clearRuleSetCache: Boolean = false) {
        val request = UUID.randomUUID().toString()
        val intent = ProxyVpnService.command(context, action, request)
        if (clearRuleSetCache) intent.putExtra(ProxyVpnService.CLEAR_RULE_SET_CACHE, true)
        if (action == ProxyVpnService.START) context.startForegroundService(intent) else context.startService(intent)
        val completed = withTimeoutOrNull(25_000L) {
            var reply: JSONObject?
            do {
                delay(100)
                reply = withContext(Dispatchers.IO) { context.readJson(ProxyVpnService.STATUS) }
            } while (reply?.optString("request") != request)
            reply
        }
        check(completed != null && !completed.has("error"))
    }

    @PluginMethod fun webdavTest(call: PluginCall) = io(call) {
        WebDavClient.test(checkNotNull(call.getObject("config")))
    }

    @PluginMethod fun webdavUpload(call: PluginCall) = io(call) {
        WebDavClient.upload(checkNotNull(call.getObject("config")), checkNotNull(call.getString("payload")))
    }

    @PluginMethod fun webdavDownload(call: PluginCall) = io(call) {
        WebDavClient.download(checkNotNull(call.getObject("config")))
    }

    @PluginMethod fun getRuleSetCacheInfo(call: PluginCall) = io(call) {
        val cache = ProxyVpnService.ruleSetCacheFiles(context).firstOrNull { it.isFile }
        JSObject().put("exists", cache != null).put("sizeBytes", cache?.length() ?: 0L)
            .put("updatedAt", cache?.lastModified()?.takeIf { it > 0 } ?: JSONObject.NULL)
    }

    @PluginMethod fun refreshRuleSetCache(call: PluginCall) = run(call) {
        lifecycle.withLock {
            sendCommand(ProxyVpnService.RESTART, clearRuleSetCache = true)
        }
        null
    }

    @PluginMethod fun syncNativeTheme(call: PluginCall) = run(call) {
        (activity as? MainActivity)?.syncTheme(checkNotNull(call.getString("theme")))
        null
    }

    @PluginMethod fun saveBackupFile(call: PluginCall) {
        activity.runOnUiThread {
            if (backupSavePending || consentPending || qrScanPending) {
                call.reject("Another Android activity result is pending")
                return@runOnUiThread
            }
            if (call.getString("payload") == null) {
                call.reject("Invalid backup payload")
                return@runOnUiThread
            }
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/json")
                .putExtra(Intent.EXTRA_TITLE, "prismflow-backup.json")
            backupSavePending = true
            try {
                startActivityForResult(call, intent, "backupFileCreated")
            } catch (_: Exception) {
                backupSavePending = false
                call.reject("Could not open the document picker")
            }
        }
    }

    @ActivityCallback
    private fun backupFileCreated(call: PluginCall?, result: ActivityResult) {
        backupSavePending = false
        if (call == null) return
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            call.resolve(JSObject().put("saved", false))
            return
        }
        io(call) {
            val payload = checkNotNull(call.getString("payload"))
            checkNotNull(context.contentResolver.openOutputStream(uri, "wt")).use {
                it.write(payload.toByteArray(Charsets.UTF_8))
            }
            JSObject().put("saved", true)
        }
    }

    @PluginMethod fun loadState(call: PluginCall) = run(call) {
        withContext(Dispatchers.IO) {
            disk.withLock {
                val state = context.readJson("state.json")
                lastRoutingFingerprint = if (vpnRunning()) null else routingConfigFingerprint(state)
                JSObject().put("state", state ?: JSONObject.NULL)
            }
        }
    }

    @PluginMethod fun saveState(call: PluginCall) = run(call) {
        val next = checkNotNull(call.getObject("state"))
        withContext(Dispatchers.IO) {
            disk.withLock {
                if (vpnRunning()) {
                    context.writeJson("state.json", next)
                    lastRoutingFingerprint = null
                    return@withLock
                }
                val previous = lastRoutingFingerprint
                    ?: routingConfigFingerprint(runCatching { context.readJson("state.json") }.getOrNull())
                val fingerprint = routingConfigFingerprint(next)
                context.writeJson("state.json", next)
                lastRoutingFingerprint = fingerprint
                if (previous != fingerprint) {
                    runCatching {
                        context.readJson(ProxyVpnService.SESSION)?.let { session ->
                            context.writeJson(ProxyVpnService.SESSION, session.put("stale", true))
                        }
                    }
                }
            }
        }
        null
    }

    @PluginMethod fun fetchSubscription(call: PluginCall) = io(call) {
        val url = httpUrl(checkNotNull(call.getString("url")))
        openProxyAware(url) {
            it.connectTimeout = 10_000
            it.readTimeout = 15_000
            it.setRequestProperty("User-Agent", call.getString("userAgent") ?: "PrismFlow")
            check(it.responseCode in 200..299)
            JSObject().put("body", readResponse(it)).put("userInfoHeader",
                it.getHeaderField("subscription-userinfo") ?: JSONObject.NULL)
        }
    }

    private fun readResponse(connection: HttpURLConnection): String = connection.inputStream.bufferedReader().use { reader ->
        val buffer = CharArray(8192)
        val content = StringBuilder()
        while (true) {
            val count = reader.read(buffer)
            if (count < 0) break
            require(content.length + count <= 8 * 1024 * 1024)
            content.append(buffer, 0, count)
        }
        content.toString()
    }

    @PluginMethod fun getInstalledApps(call: PluginCall) = io(call) {
        val apps = JSONArray()
        val manager = context.packageManager
        manager.getInstalledApplications(0).filter { it.packageName != context.packageName }.forEach {
            apps.put(JSONObject().put("packageName", it.packageName).put("label", it.loadLabel(manager).toString())
                .put("isSystemApp", it.flags and ApplicationInfo.FLAG_SYSTEM != 0))
        }
        JSObject().put("apps", apps)
    }

    private fun normalizePerApp(config: JSONObject): JSONObject {
        val mode = config.getString("mode")
        require(mode in setOf("all", "include", "exclude"))
        val packages = config.getJSONArray("packages").strings().distinct().filter { it != context.packageName }
        return JSONObject().put("mode", mode).put("packages", JSONArray(packages))
    }

    @PluginMethod fun setPerAppProxy(call: PluginCall) = run(call) {
        val config = normalizePerApp(checkNotNull(call.getObject("config")))
        withContext(Dispatchers.IO) {
            disk.withLock {
                context.readJson(ProxyVpnService.SESSION)?.let {
                    context.writeJson(ProxyVpnService.SESSION, it.put("perApp", config))
                }
            }
        }
        null
    }

    @PluginMethod fun getConnections(call: PluginCall) = io(call) { JSObject().put("connections", clash.connections()) }
    @PluginMethod fun closeConnection(call: PluginCall) = io(call) {
        clash.close(checkNotNull(call.getString("id")))
        null
    }
    @PluginMethod fun closeAllConnections(call: PluginCall) = io(call) { clash.close(null); null }

    @PluginMethod fun readClipboard(call: PluginCall) = run(call) {
        val clip = context.getSystemService(ClipboardManager::class.java)?.primaryClip
        JSObject().put("text", clip?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty())
    }

    @PluginMethod fun writeClipboard(call: PluginCall) = run(call) {
        val value = checkNotNull(call.getString("text"))
        val clipboard = checkNotNull(context.getSystemService(ClipboardManager::class.java))
        clipboard.setPrimaryClip(ClipData.newPlainText("PrismFlow", value))
        null
    }

    @PluginMethod fun testTcping(call: PluginCall) = batch(call, "tcping")
    @PluginMethod fun testRealDelay(call: PluginCall) = batch(call, "realDelay")
    @PluginMethod fun testDownloadSpeed(call: PluginCall) = batch(call, "speed")
    @PluginMethod fun cancelTests(call: PluginCall) = run(call) {
        val active = tests
        active?.cancel()
        withTimeoutOrNull(3_000L) { active?.join() }
        null
    }

    private fun batch(call: PluginCall, kind: String) {
        scope.launch {
            if (tests?.isCompleted == false) {
                call.reject("A test batch is already running")
                return@launch
            }
            tests = launch {
                try {
                    call.resolve(runBatch(call, kind))
                } catch (error: CancellationException) {
                    call.reject("Tests cancelled")
                    throw error
                } catch (_: Throwable) {
                    call.reject("Test batch failed")
                }
            }
        }
    }

    private suspend fun runBatch(call: PluginCall, kind: String): JSObject = coroutineScope {
        val tcping = kind == "tcping"
        val speed = kind == "speed"
        val prefix = if (speed) "speedTest" else "delayTest"
        val settings = call.getObject("settings")
        val timeout = (if (tcping) call.getInt("timeoutMs") ?: 5_000
            else checkNotNull(settings).getInt(prefix + "TimeoutMs")).coerceIn(250, 60_000)
        val concurrency = (if (tcping) call.getInt("concurrency") ?: 8
            else checkNotNull(settings).getInt(prefix + "Concurrency")).coerceIn(1, if (tcping) 16 else 4)
        val url = if (tcping) null else httpUrl(checkNotNull(settings?.getString(prefix + "Url")))
        val results = JSONArray()
        val batchId = call.getString("batchId")
        if (!tcping) {
            val pools = call.getArray("pools")
            val batches = pools ?: call.getArray("batches")
            if (batches != null) {
                var total = 0
                for (i in 0 until batches.length()) {
                    total += batches.getJSONObject(i).getJSONArray("nodeIds").length()
                }
                var completed = 0
                val progressLock = Mutex()
                for (i in 0 until batches.length()) {
                    val batch = batches.getJSONObject(i)
                    val batchResults = withContext(Dispatchers.IO) {
                        val onResult: suspend (String, JSONObject) -> Unit = { _, result ->
                            val count = progressLock.withLock { ++completed }
                            notifyListeners("testProgress", JSObject().put("batchId", batchId)
                                .put("kind", kind).put("completed", count).put("total", total).put("result", result))
                        }
                        if (pools != null) {
                            NodeProbes.runPool(context, batch, checkNotNull(url), timeout, speed, concurrency, onResult)
                        } else {
                            NodeProbes.runBatch(context, batch, checkNotNull(url), timeout, speed, concurrency, onResult)
                        }
                    }
                    batchResults.forEach { results.put(it) }
                }
                return@coroutineScope JSObject().put("results", results)
            }
        }
        val rows = checkNotNull(call.getArray(if (tcping) "nodes" else "probes"))
        var completed = 0
        (0 until rows.length()).chunked(concurrency).forEach { chunk ->
            chunk.map { index ->
                async {
                    val row = rows.getJSONObject(index)
                    val result = try {
                        withContext(Dispatchers.IO) {
                            if (tcping) NodeProbes.tcping(row, timeout)
                            else NodeProbes.request(context, row, checkNotNull(url), timeout, speed)
                        }
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Throwable) {
                        JSONObject().put("error", "Probe failed").put(
                            if (speed) "bytesPerSecond" else "latencyMs", if (speed) 0 else -1)
                    }
                    result.put("kind", kind).put("nodeId", row.getString(if (tcping) "id" else "nodeId"))
                    notifyListeners("testProgress", JSObject().put("batchId", batchId)
                        .put("kind", kind).put("completed", ++completed).put("total", rows.length()).put("result", result))
                    result
                }
            }.awaitAll().forEach { results.put(it) }
        }
        JSObject().put("results", results)
    }
}
