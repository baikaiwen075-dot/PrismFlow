package org.prismflow.app

internal val PLAY_STORE_COMPANION_PACKAGES = setOf(
    "com.android.providers.downloads",
    "com.google.android.gms",
    "com.google.android.gsf",
)

internal data class ResolvedPerAppPackages(
    val selectedInstalledCount: Int,
    val effectivePackages: List<String>,
)

internal fun resolvePerAppPackages(
    mode: String,
    packages: Collection<String>,
    selfPackage: String,
    isInstalled: (String) -> Boolean,
): ResolvedPerAppPackages {
    if (mode != "include" && mode != "exclude") return ResolvedPerAppPackages(0, emptyList())
    val selected = packages.map { it.trim() }.filter { it.isNotEmpty() && it != selfPackage }.toSet()
    val selectedInstalled = selected.filter(isInstalled)
    // Play delegates downloads to other UIDs. Only extend an explicit Play allowlist.
    val effective = if (mode == "include" && "com.android.vending" in selectedInstalled) {
        selectedInstalled + (PLAY_STORE_COMPANION_PACKAGES - selfPackage - selected).filter(isInstalled)
    } else {
        selectedInstalled
    }
    return ResolvedPerAppPackages(selectedInstalled.size, effective)
}
