package org.prismflow.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PhysicalNetworksTest {
    private val networks = PhysicalNetworks<Long> { it }
    private val cell = PhysicalProfile(true, PhysicalTransport.CELLULAR, true)
    private val wifi = PhysicalProfile(true, PhysicalTransport.WIFI, false)
    private val bindings = mutableListOf<Long?>()
    private val updates = mutableListOf<DefaultInterface?>()

    private fun publish(index: Int? = 5) {
        networks.publish({ index }, { bindings.add(it) }, { updates.add(it) })
    }

    @Test fun prefersValidationThenTransportThenStableHandle() {
        networks.capabilities(1, wifi.copy(validated = false))
        networks.capabilities(2, cell)
        networks.capabilities(3, cell.copy(transport = PhysicalTransport.OTHER))
        assertEquals(2L, networks.best())
        networks.capabilities(5, wifi)
        networks.capabilities(4, wifi)
        assertEquals(4L, networks.best())
        networks.capabilities(6, wifi.copy(transport = PhysicalTransport.ETHERNET))
        assertEquals(6L, networks.best())
        networks.capabilities(6, null)
        networks.lost(4)
        assertEquals(5L, networks.best())
        networks.lost(5)
        networks.lost(2)
        assertEquals(3L, networks.best())
        networks.lost(3)
        assertEquals(1L, networks.best())
    }

    @Test fun rebindsNewNetworkWithoutResettingTheSameRadioInterface() {
        networks.capabilities(1, cell)
        networks.linkProperties(1, "rmnet0")
        publish()
        repeat(10) {
            networks.available(1)
            networks.capabilities(1, cell.copy(validated = it % 2 == 0))
            networks.linkProperties(1, "rmnet0")
            publish()
        }
        networks.capabilities(2, cell)
        networks.linkProperties(2, "rmnet0")
        networks.lost(1)
        publish()
        assertEquals(listOf(1L, 2L), bindings)
        assertEquals(listOf(DefaultInterface("rmnet0", 5, true)), updates)
        networks.capabilities(2, cell.copy(expensive = false))
        publish()
        publish(7)
        networks.linkProperties(2, "rmnet1")
        publish(7)
        assertEquals(listOf(
            DefaultInterface("rmnet0", 5, false),
            DefaultInterface("rmnet0", 7, false),
            DefaultInterface("rmnet1", 7, false),
        ), updates.drop(1))
    }

    @Test fun suppressesFalseLossDuringHandoverAndFallsBackWhenWifiDrops() {
        networks.capabilities(1, cell)
        networks.linkProperties(1, "rmnet0")
        publish()
        networks.available(2)
        networks.lost(1)
        publish()
        networks.capabilities(2, wifi)
        publish()
        networks.linkProperties(2, "wlan0")
        publish(null)
        publish(6)
        networks.capabilities(3, cell)
        networks.linkProperties(3, "rmnet1")
        publish(6)
        networks.lost(2)
        publish(7)
        networks.lost(3)
        publish()
        publish()
        assertEquals(listOf("rmnet0", "wlan0", "rmnet1", null), updates.map { it?.name })
        assertNull(bindings.last())
    }

    @Test fun clearsSelectionAndReplaysInitialStateForNewListener() {
        publish()
        publish()
        networks.capabilities(1, wifi)
        networks.linkProperties(1, "wlan0")
        publish()
        networks.clear()
        assertNull(networks.best())
        networks.capabilities(1, wifi)
        networks.linkProperties(1, "wlan0")
        publish()
        assertEquals(listOf(null, 1L, 1L), bindings)
        assertEquals(listOf(null, "wlan0", "wlan0"), updates.map { it?.name })
    }
}
