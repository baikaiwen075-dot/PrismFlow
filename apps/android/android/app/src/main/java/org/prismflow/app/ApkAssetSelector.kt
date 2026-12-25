package org.prismflow.app

internal data class ApkAssetCandidate(val name: String, val url: String, val size: Long)

private val androidAbi = Regex("arm64-v8a|armeabi-v7a|x86", RegexOption.IGNORE_CASE)

internal fun selectApkAsset(
    candidates: List<ApkAssetCandidate>,
    supportedAbis: List<String>,
): ApkAssetCandidate? {
    val apks = candidates.filter {
        val name = it.name.lowercase()
        name.endsWith(".apk") && "debug" !in name && "unsigned" !in name
    }
    for (abi in supportedAbis) {
        if (abi.isBlank()) continue
        apks.firstOrNull { it.name.endsWith("-${abi.trim()}.apk", ignoreCase = true) }?.let { return it }
    }
    return apks.firstOrNull { it.name.equals("PrismFlow-android.apk", ignoreCase = true) }
        ?: apks.firstOrNull { !androidAbi.containsMatchIn(it.name) }
        ?: apks.firstOrNull()
}
