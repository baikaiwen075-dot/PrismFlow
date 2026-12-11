package org.prismflow.app

import android.Manifest
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.PermissionRequest
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.view.WindowCompat
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebChromeClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : BridgeActivity() {
    private val notificationPermissionCode = 1
    private val cameraPermissionCode = 2
    private val uiScope = CoroutineScope(Dispatchers.Main)
    private var notificationsPending = false
    private var pendingCameraRequest: PermissionRequest? = null
    private val videoCapture = arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE)

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(ProxyBridgePlugin::class.java)
        super.onCreate(savedInstanceState)
        applySystemBarsTheme()
        val localBridge = bridge ?: return
        val localOrigin = Uri.parse(localBridge.localUrl)
        localBridge.webView.webChromeClient = object : BridgeWebChromeClient(localBridge) {
            override fun onPermissionRequest(request: PermissionRequest) {
                val origin = request.origin
                if (origin.scheme != localOrigin.scheme || origin.host != localOrigin.host ||
                    origin.port != localOrigin.port) {
                    request.deny()
                    return
                }
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE !in request.resources) {
                    super.onPermissionRequest(request)
                    return
                }
                when {
                    checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED ->
                        request.grant(videoCapture)
                    pendingCameraRequest != null -> request.deny()
                    else -> {
                        pendingCameraRequest = request
                        requestPermissions(arrayOf(Manifest.permission.CAMERA), cameraPermissionCode)
                    }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (pendingCameraRequest === request) pendingCameraRequest = null
                super.onPermissionRequestCanceled(request)
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        if (requestCode == notificationPermissionCode) {
            notificationsPending = false
            if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
                uiScope.launch {
                    val running = withContext(Dispatchers.IO) {
                        runCatching { ProxyVpnService.status(applicationContext).optBoolean("running") }.getOrDefault(false)
                    }
                    if (running && !isFinishing) {
                        runCatching { startService(ProxyVpnService.command(this@MainActivity, ProxyVpnService.REFRESH_NOTIFICATION)) }
                    }
                }
            }
            return
        }
        if (requestCode != cameraPermissionCode) {
            super.onRequestPermissionsResult(requestCode, permissions, grantResults)
            return
        }
        val request = pendingCameraRequest
        pendingCameraRequest = null
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) request?.grant(videoCapture)
        else request?.deny()
    }

    override fun onDestroy() {
        uiScope.cancel()
        pendingCameraRequest?.deny()
        pendingCameraRequest = null
        super.onDestroy()
    }

    internal fun requestNotifications() {
        if (Build.VERSION.SDK_INT >= 33 && !notificationsPending &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notificationsPending = true
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), notificationPermissionCode)
        }
    }

    internal fun syncTheme(theme: String) {
        delegate.localNightMode = when (theme) {
            "light" -> AppCompatDelegate.MODE_NIGHT_NO
            "dark" -> AppCompatDelegate.MODE_NIGHT_YES
            "system" -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
            else -> error("Invalid theme")
        }
        applySystemBarsTheme()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applySystemBarsTheme()
    }

    @Suppress("DEPRECATION")
    private fun applySystemBarsTheme() {
        val dark = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        val surface = if (dark) Color.rgb(20, 21, 25) else Color.WHITE
        window.setBackgroundDrawable(ColorDrawable(surface))
        if (Build.VERSION.SDK_INT < 35) {
            window.statusBarColor = surface
            window.navigationBarColor = surface
        }
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }
}
