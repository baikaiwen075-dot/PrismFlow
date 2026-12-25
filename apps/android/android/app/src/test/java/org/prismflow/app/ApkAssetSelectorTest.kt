package org.prismflow.app

import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class ApkAssetSelectorTest {
    private fun apk(name: String) = ApkAssetCandidate(name, "https://example.com/$name", 42L)

    private val universal = apk("PrismFlow-android.apk")
    private val arm32 = apk("PrismFlow-android-armeabi-v7a.apk")
    private val arm64 = apk("PrismFlow-android-ARM64-v8a.APK")
    private val abis = listOf("arm64-v8a", "armeabi-v7a")

    @Test fun prefersDeviceOrderAndMatchesCaseInsensitively() {
        val assets = listOf(universal, arm32, arm64)
        assertSame(arm64, selectApkAsset(assets, abis))
        assertSame(arm32, selectApkAsset(assets, abis.reversed()))
        assertSame(arm32, selectApkAsset(listOf(universal, arm32), abis))
    }

    @Test fun fallsBackToCanonicalThenGenericUniversalThenFirstRelease() {
        val generic = apk("app-universal.apk")
        val splits = listOf(apk("app-x86_64.apk"), apk("app-x86.apk"), arm64, arm32)
        assertSame(universal, selectApkAsset(splits + generic + universal, emptyList()))
        assertSame(generic, selectApkAsset(splits + generic, listOf("unknown")))
        assertSame(splits[0], selectApkAsset(splits, emptyList()))
    }

    @Test fun ignoresDebugUnsignedAndNonApkFilesEvenWithMatchingAbi() {
        val invalid = listOf(apk("app-Debug-arm64-v8a.apk"), apk("app-UNSIGNED-arm64-v8a.apk"), apk("app.apk.zip"))
        assertSame(universal, selectApkAsset(invalid + universal, abis))
        assertNull(selectApkAsset(invalid, abis))
        assertNull(selectApkAsset(emptyList(), emptyList()))
    }
}
