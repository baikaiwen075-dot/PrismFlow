package org.prismflow.app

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
import android.os.SystemClock
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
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
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.util.UUID

@CapacitorPlugin(name = "ProxyBridge")
class ProxyBridgePlugin : Plugin() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val lifecycle = Mutex()
    private val disk = Mutex()
    private var tests: Job? = null
    private var consentPending = false
    private var receiving = false
    private val clash by lazy { ClashApi(context) }
    private val logs = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            notifyListeners("log", JSObject().put("message", intent.getStringExtra("message").orEmpty())
                .put("level", intent.getStringExtra("level") ?: "info").put("timestamp", System.currentTimeMillis()))
        }
    }

    override fun load() {
        ContextCompat.registerReceiver(context, logs, IntentFilter(ProxyVpnService.LOG), ContextCompat.RECEIVER_NOT_EXPORTED)
        receiving = true
        scope.launch {
            var previous: Triple<Long, Long, Long>? = null
            while (isActive) {
                val totals = withContext(Dispatchers.IO) {
                    runCatching { clash.request("/connections") }.getOrNull()
                }
                if (totals == null) {
                    if (previous != null) traffic(0, 0, 0, 0)
                    previous = null
                } else {
                    val current = Triple(totals.optLong("uploadTotal"), totals.optLong("downloadTotal"), SystemClock.elapsedRealtime())
                    val old = previous
                    val elapsed = (current.third - (old?.third ?: current.third)).coerceAtLeast(1)
                    val up = if (old == null) 0 else (current.first - old.first).coerceAtLeast(0) * 1000 / elapsed
                    val down = if (old == null) 0 else (current.second - old.second).coerceAtLeast(0) * 1000 / elapsed
                    traffic(up, down, current.first, current.second)
                    previous = current
                }
                delay(1000)
            }
        }
    }

    private fun traffic(up: Long, down: Long, uploaded: Long, downloaded: Long) =
        notifyListeners("traffic", JSObject().put("upBps", up).put("downBps", down)
            .put("upTotal", uploaded).put("downTotal", downloaded))

    override fun handleOnDestroy() {
        if (receiving) context.unregisterReceiver(logs)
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
        JSObject.fromJSONObject(ProxyVpnService.status(context)).apply {
            remove("request")
            remove("pid")
            LibboxAdapter.version()?.let { put("coreVersion", it) }
        }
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

    @PluginMethod fun checkAppUpdate(call: PluginCall) = io(call) {
        val repo = checkNotNull(call.getString("repo"))
        require(Regex("[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+").matches(repo))
        require(repo.split('/').none { it == "." || it == ".." })
        val version = appVersion()
        val url = URL("https://api.github.com/repos/$repo/releases/latest")
        (url.openConnection(Proxy.NO_PROXY) as HttpURLConnection).useConnection {
            it.instanceFollowRedirects = false
            it.connectTimeout = 15_000
            it.readTimeout = 15_000
            it.setRequestProperty("User-Agent", "PrismFlow/$version")
            it.setRequestProperty("Accept", "application/vnd.github+json")
            check(it.responseCode in 200..299)
            JSObject().put("currentVersion", version).put("release", JSONObject(readResponse(it)))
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

    @PluginMethod fun startProxy(call: PluginCall) {
        activity.runOnUiThread {
            if (consentPending) {
                call.reject("VPN consent is already pending")
                return@runOnUiThread
            }
            val consent = VpnService.prepare(context)
            if (consent == null) start(call) else {
                consentPending = true
                startActivityForResult(call, consent, "vpnConsent")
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

    private fun start(call: PluginCall) = run(call) {
        lifecycle.withLock {
            val config = checkNotNull(call.getString("configJson"))
            val perApp = normalizePerApp(checkNotNull(call.getObject("settings")).getJSONObject("perAppProxy"))
            val session = JSONObject().put("nodeId", checkNotNull(call.getString("nodeId")))
                .put("configJson", config).put("perApp", perApp)
            withContext(Dispatchers.IO) {
                disk.withLock { context.writeJson(ProxyVpnService.SESSION, session) }
            }
            sendCommand(ProxyVpnService.START)
            (activity as? MainActivity)?.requestNotifications()
            null
        }
    }

    @PluginMethod fun stopProxy(call: PluginCall) = run(call) {
        lifecycle.withLock {
            if (withContext(Dispatchers.IO) { ProxyVpnService.status(context).optBoolean("running") }) {
                sendCommand(ProxyVpnService.STOP)
            }
            null
        }
    }

    private suspend fun sendCommand(action: String) {
        val request = UUID.randomUUID().toString()
        val intent = ProxyVpnService.command(context, action, request)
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

    @PluginMethod fun loadState(call: PluginCall) = io(call) {
        JSObject().put("state", context.readJson("state.json") ?: JSONObject.NULL)
    }

    @PluginMethod fun saveState(call: PluginCall) = run(call) {
        withContext(Dispatchers.IO) {
            disk.withLock { context.writeJson("state.json", checkNotNull(call.getObject("state"))) }
        }
        null
    }

    @PluginMethod fun fetchSubscription(call: PluginCall) = io(call) {
        val url = httpUrl(checkNotNull(call.getString("url")))
        (url.openConnection(Proxy.NO_PROXY) as HttpURLConnection).useConnection {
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
        val clip = context.getSystemService(ClipboardManager::class.java).primaryClip
        JSObject().put("text", clip?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty())
    }

    @PluginMethod fun writeClipboard(call: PluginCall) = run(call) {
        val value = checkNotNull(call.getString("text"))
        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("PrismFlow", value))
        null
    }

    @PluginMethod fun testTcping(call: PluginCall) = batch(call, "tcping")
    @PluginMethod fun testRealDelay(call: PluginCall) = batch(call, "realDelay")
    @PluginMethod fun testDownloadSpeed(call: PluginCall) = batch(call, "speed")
    @PluginMethod fun cancelTests(call: PluginCall) = run(call) { tests?.cancel(); null }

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
                } catch (_: Exception) {
                    call.reject("Invalid test parameters")
                }
            }
        }
    }

    private suspend fun runBatch(call: PluginCall, kind: String): JSObject = coroutineScope {
        val tcping = kind == "tcping"
        val speed = kind == "speed"
        val prefix = if (speed) "speedTest" else "delayTest"
        val settings = call.getObject("settings")
        val rows = checkNotNull(call.getArray(if (tcping) "nodes" else "probes"))
        val timeout = (if (tcping) call.getInt("timeoutMs") ?: 5_000
            else checkNotNull(settings).getInt(prefix + "TimeoutMs")).coerceIn(250, 60_000)
        val concurrency = (if (tcping) call.getInt("concurrency") ?: 8
            else checkNotNull(settings).getInt(prefix + "Concurrency")).coerceIn(1, if (tcping) 16 else 4)
        val url = if (tcping) null else httpUrl(checkNotNull(settings?.getString(prefix + "Url")))
        val results = JSONArray()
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
                    notifyListeners("testProgress", JSObject().put("batchId", call.getString("batchId"))
                        .put("kind", kind).put("completed", ++completed).put("total", rows.length()).put("result", result))
                    result
                }
            }.awaitAll().forEach { results.put(it) }
        }
        JSObject().put("results", results)
    }
}
