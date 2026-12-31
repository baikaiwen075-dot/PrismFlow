package org.prismflow.app

import android.app.PendingIntent
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import org.json.JSONObject

internal fun isModernSessionConfig(configJson: String): Boolean = runCatching {
    val route = JSONObject(configJson).optJSONObject("route") ?: return false
    if (!route.has("default_domain_resolver") || route.isNull("default_domain_resolver")) return false
    when (val resolver = route.get("default_domain_resolver")) {
        is String -> resolver.isNotBlank()
        is JSONObject -> resolver.optString("server").isNotBlank()
        else -> false
    }
}.getOrDefault(false)

class ProxyTileService : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        refresh()
    }

    override fun onClick() {
        super.onClick()
        if (isLocked) unlockAndRun { toggle() } else toggle()
    }

    private fun toggle() {
        val sent = runCatching {
            when {
                ProxyVpnService.status(this).optBoolean("running") ->
                    startService(ProxyVpnService.command(this, ProxyVpnService.STOP))
                VpnService.prepare(this) == null && hasSavedSession() ->
                    startForegroundService(ProxyVpnService.command(this, ProxyVpnService.START))
                else -> null
            }
        }.getOrNull()
        if (sent == null) {
            val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (Build.VERSION.SDK_INT >= 34) {
                startActivityAndCollapse(PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE))
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(intent)
            }
        }
    }

    private fun hasSavedSession(): Boolean {
        val session = readJson(ProxyVpnService.SESSION) ?: return false
        if (session.optBoolean("stale", false)) return false
        if (!isModernSessionConfig(session.optString("configJson"))) return false
        val state = readJson("state.json") ?: return false
        val nodeId = session.optString("nodeId")
        if (nodeId.isBlank()) return false
        val nodes = state.optJSONArray("nodes") ?: return false
        return state.optString("activeNodeId") == nodeId &&
            (0 until nodes.length()).any { nodes.optJSONObject(it)?.optString("id") == nodeId }
    }

    private fun refresh() {
        qsTile?.apply {
            state = runCatching {
                if (ProxyVpnService.status(this@ProxyTileService).optBoolean("running")) Tile.STATE_ACTIVE
                else Tile.STATE_INACTIVE
            }.getOrDefault(Tile.STATE_UNAVAILABLE)
            updateTile()
        }
    }
}
