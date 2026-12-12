package org.prismflow.app

internal enum class PhysicalTransport { ETHERNET, WIFI, CELLULAR, OTHER }

internal data class PhysicalProfile(
    val validated: Boolean,
    val transport: PhysicalTransport,
    val expensive: Boolean,
)

internal data class DefaultInterface(val name: String, val index: Int, val expensive: Boolean)

/** One instance per listener. Its owner serializes snapshots, callbacks and shutdown. */
internal class PhysicalNetworks<N : Any>(private val handle: (N) -> Long) {
    private data class Link<N>(val network: N, var profile: PhysicalProfile, var name: String? = null)

    private val links = mutableMapOf<N, Link<N>?>()
    private val priority = compareByDescending<Link<N>> { it.profile.validated }
        .thenBy { it.profile.transport }
        .thenBy { handle(it.network) }
    private var bound: N? = null
    private var lastInterface: DefaultInterface? = null
    private var notified = false

    fun available(network: N) {
        if (network !in links) links[network] = null
    }

    fun capabilities(network: N, profile: PhysicalProfile?) {
        if (profile == null) return lost(network)
        val link = links[network]
        if (link == null) links[network] = Link(network, profile) else link.profile = profile
    }

    fun linkProperties(network: N, name: String?) {
        links[network]?.name = name
    }

    fun lost(network: N) {
        links.remove(network)
    }

    fun best(): N? = links.values.asSequence().filterNotNull().minWithOrNull(priority)?.network

    fun publish(indexOf: (String) -> Int?, bind: (N?) -> Unit, notify: (DefaultInterface?) -> Unit) {
        val network = best()
        // Android 8+ delivers capabilities and link properties separately after onAvailable.
        // A pending handover or a transient interface lookup failure is not a disconnect.
        if (network == null && links.isNotEmpty()) return
        val link = network?.let { links.getValue(it) }
        val current = link?.name?.takeIf { it.isNotBlank() }?.let { name ->
            indexOf(name)?.takeIf { it > 0 }?.let { DefaultInterface(name, it, link.profile.expensive) }
        }
        val ready = network == null || current != null
        val changed = ready && (!notified || current != lastInterface)
        if (network != bound || changed) {
            bind(network)
            bound = network
        }
        // A new Android Network handle can still refer to the same libbox interface.
        if (changed) {
            notify(current)
            lastInterface = current
            notified = true
        }
    }

    fun clear() {
        links.clear()
        bound = null
        lastInterface = null
        notified = false
    }
}
