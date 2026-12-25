package org.prismflow.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class ProbePoolTest {
    private val inbound = ProbeInbound("mixed", "127.0.0.1", 1)
    private val nodes = listOf("mock-a", "mock-b", "mock-c")
    private val tags = listOf("probe-node-1", "probe-node-3", "probe-node-4")
    private val selectors = listOf("probe-sel-0", "probe-sel-1")

    private fun patch(
        nodeIds: List<String> = nodes,
        nodeTags: List<String> = tags,
        selectorTags: List<String> = selectors,
        inbounds: List<ProbeInbound> = listOf(inbound, inbound.copy(port = 2)),
        controller: String = "127.0.0.1:3",
        secret: String = "mock",
        allocate: (Int) -> List<Int> = { count -> List(count) { 23000 + it } },
    ) = patchProbePoolPorts(nodeIds, nodeTags, selectorTags, inbounds, controller, secret, allocate)

    @Test fun assignsOnePortPerWorkerAndOneControllerDespiteSkippedNodes() {
        val ports = patch()
        assertEquals(listOf(23000, 23001), ports.workerPorts)
        assertEquals(23002, ports.clashApiPort)
        assertEquals("127.0.0.1:23002", ports.controller)
        val serial = patch(selectorTags = selectors.take(1), inbounds = listOf(inbound))
        assertEquals(listOf(23000), serial.workerPorts)
        assertEquals(23001, serial.clashApiPort)
    }

    private fun invalid(block: () -> Unit) {
        assertThrows(IllegalArgumentException::class.java) { block() }
    }

    @Test fun rejectsMalformedOrMisalignedWorkerMetadata() {
        invalid { patch(nodeIds = emptyList()) }
        invalid { patch(nodeIds = listOf(" ", "mock", "id")) }
        invalid { patch(nodeTags = tags.take(2)) }
        invalid { patch(nodeTags = List(3) { tags.first() }) }
        invalid { patch(selectorTags = emptyList()) }
        invalid { patch(selectorTags = selectors.reversed()) }
        invalid { patch(selectorTags = listOf("probe-sel-0", "../other")) }
        invalid { patch(nodeIds = nodes.take(1), nodeTags = tags.take(1)) }
        invalid { patch(inbounds = listOf(inbound)) }
    }

    @Test fun rejectsNonLoopbackAddressesAndInvalidPortsOrSecretsBeforeAllocation() {
        for (bad in listOf(inbound.copy(listen = "192.0.2.1"), inbound.copy(type = "http"),
            inbound.copy(port = 0), inbound.copy(port = 65536))) {
            invalid { patch(inbounds = listOf(inbound, bad)) { error("unexpected allocation") } }
        }
        for (bad in listOf("192.0.2.1:3", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:3/path", "3")) {
            invalid { patch(controller = bad) { error("unexpected allocation") } }
        }
        invalid { patch(secret = "  ") }
        invalid { patch(secret = "mock\nheader") }
        invalid { patch { listOf(1000, 2000) } }
        invalid { patch { listOf(1000, 2000, 1000) } }
        invalid { patch { listOf(1000, 2000, 65536) } }
    }
}
