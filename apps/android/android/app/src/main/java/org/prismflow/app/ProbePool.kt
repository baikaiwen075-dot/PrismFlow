package org.prismflow.app

internal data class ProbeInbound(val type: String, val listen: String, val port: Int)

internal data class ProbePoolPorts(val workerPorts: List<Int>, val clashApiPort: Int) {
    val controller get() = "127.0.0.1:$clashApiPort"
}

/** Keep the bridge contract testable without JSONObject, sockets or Android. */
internal fun patchProbePoolPorts(
    nodeIds: List<String>,
    nodeTags: List<String>,
    selectorTags: List<String>,
    inbounds: List<ProbeInbound>,
    controller: String,
    secret: String,
    allocate: (Int) -> List<Int>,
): ProbePoolPorts {
    require(nodeIds.size in 1..64 && nodeIds.none { it.isBlank() })
    require(nodeTags.size == nodeIds.size && nodeTags.distinct().size == nodeTags.size)
    val nodePattern = Regex("probe-node-[1-9][0-9]*")
    require(nodeTags.all { nodePattern.matches(it) })
    val workers = selectorTags.size
    require(workers in 1..minOf(4, nodeIds.size) && inbounds.size == workers)
    require(selectorTags.indices.all { selectorTags[it] == "probe-sel-$it" })
    require(inbounds.all { it.type == "mixed" && it.listen == "127.0.0.1" && it.port in 1..65535 })
    val apiPort = controller.substringAfter(':').toIntOrNull()
    require(apiPort != null && apiPort in 1..65535 && controller == "127.0.0.1:$apiPort")
    require(secret.isNotBlank() && secret.all { it in '!'..'~' })

    val ports = allocate(workers + 1)
    require(ports.size == workers + 1 && ports.all { it in 1..65535 } && ports.distinct().size == ports.size)
    return ProbePoolPorts(ports.take(workers), ports.last())
}
