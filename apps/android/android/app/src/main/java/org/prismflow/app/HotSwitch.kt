package org.prismflow.app

internal fun clashModeName(mode: String): String = when (mode) {
    "rule" -> "Rule"
    "global" -> "Global"
    "direct" -> "Direct"
    else -> throw IllegalArgumentException("Invalid routing mode")
}

// Match extractHotSwitchMeta against the mode for which the route rules were compiled.
internal fun supportsRoutingMode(compiledMode: String, rules: Set<String>, mode: String): Boolean {
    if (compiledMode == "Direct") return mode == "direct"
    if ("Direct" !in rules || "Global" !in rules) return false
    return when (compiledMode) {
        "Rule" -> mode == "rule" || mode == "global" || mode == "direct"
        "Global" -> mode == "global" || mode == "direct"
        else -> false
    }
}
