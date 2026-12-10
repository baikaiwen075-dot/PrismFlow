package org.prismflow.app

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.PermissionRequest
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebChromeClient

class MainActivity : BridgeActivity() {
    private val cameraPermissionCode = 2
    private var pendingCameraRequest: PermissionRequest? = null
    private val videoCapture = arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE)

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(ProxyBridgePlugin::class.java)
        super.onCreate(savedInstanceState)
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
        pendingCameraRequest?.deny()
        pendingCameraRequest = null
        super.onDestroy()
    }

    internal fun requestNotifications() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }
}
