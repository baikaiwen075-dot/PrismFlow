package org.prismflow.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import java.io.Closeable
import java.io.File
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import java.lang.reflect.Proxy
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.util.concurrent.ConcurrentHashMap

private fun NetworkCapabilities.physicalProfile(): PhysicalProfile? {
    if (hasTransport(NetworkCapabilities.TRANSPORT_VPN) ||
        !hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) ||
        !hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return null
    val transport = when {
        hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> PhysicalTransport.ETHERNET
        hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> PhysicalTransport.WIFI
        hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> PhysicalTransport.CELLULAR
        else -> PhysicalTransport.OTHER
    }
    return PhysicalProfile(
        hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED), transport,
        !hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
    )
}

/** Snapshot only at startup. Inside NetworkCallback use the ordered arguments from Android. */
@Suppress("DEPRECATION")
internal fun ConnectivityManager.physicalNetworks(): PhysicalNetworks<Network> {
    val result = PhysicalNetworks<Network> { it.networkHandle }
    for (network in allNetworks) {
        val profile = getNetworkCapabilities(network)?.physicalProfile() ?: continue
        result.capabilities(network, profile)
        result.linkProperties(network, getLinkProperties(network)?.interfaceName)
    }
    return result
}

/** SagerNet 1.11.15 gomobile ABI. Keep generated classes confined to this adapter. */
internal object LibboxAdapter {
    private const val namespace = "io.nekohasekai.libbox"
    private const val version = "1.11.15"
    private var initialized = false

    fun version(): String? = try {
        type("Libbox").getMethod("version").invoke(null) as String
    } catch (_: ReflectiveOperationException) {
        null
    } catch (_: LinkageError) {
        null
    }

    @Synchronized
    private fun setup(context: Context, directory: String) {
        if (initialized) return
        val paths = File(context.filesDir, directory)
        val options = type("SetupOptions").getConstructor().newInstance()
        options.call("setBasePath", paths.path)
        options.call("setWorkingPath", File(paths, "work").path)
        options.call("setTempPath", File(context.cacheDir, directory).path)
        options.call("setFixAndroidStack", true)
        val api = type("Libbox")
        api.getMethod("setup", options.javaClass).invoke(null, options)
        initialized = true
    }

    fun start(context: Context, config: String, vpn: ProxyVpnService? = null): Closeable {
        check(version() == version) { "libbox $version is required" }
        val platform = Platform(context, vpn)
        try {
            setup(context, if (vpn == null) "probe-core" else "vpn-core")
            val api = type("Libbox")
            val service = api.getMethod("newService", String::class.java, type("PlatformInterface"))
                .invoke(null, config, platform.binding)
            try {
                service.call("start")
                return Closeable { try { service.call("close") } finally { platform.close() } }
            } catch (error: Throwable) {
                runCatching { service.call("close") }
                throw error
            }
        } catch (error: Throwable) {
            platform.close()
            throw (if (error is InvocationTargetException) error.targetException else error)
        }
    }

    private val methodCache = ConcurrentHashMap<String, Method>()

    internal fun Any.call(name: String, vararg args: Any): Any? {
        val key = "${javaClass.name}#${name.lowercase()}#${args.size}"
        val method = methodCache.computeIfAbsent(key) {
            javaClass.methods.first { it.name.equals(name, ignoreCase = true) && it.parameterCount == args.size }
        }
        return method.invoke(this, *args)
    }

    private fun type(name: String): Class<*> = Class.forName("$namespace.$name")

    private fun iterator(name: String, values: List<Any>): Any {
        val cursor = values.iterator()
        return binding(name) { method, _ ->
            when (method) {
                "hasNext" -> cursor.hasNext()
                "next" -> cursor.next()
                "len" -> values.size
                else -> error("Unsupported iterator method $method")
            }
        }
    }

    private fun binding(name: String, dispatch: (String, Array<out Any>) -> Any?): Any {
        val type = type(name)
        return Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { proxy, method, args ->
            when (method.name) {
                "toString" -> name
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.firstOrNull()
                else -> dispatch(method.name, args ?: emptyArray())
            }
        }
    }

    private class Platform(private val context: Context, private val vpn: ProxyVpnService?) : Closeable {
        private val connectivity = checkNotNull(context.getSystemService(ConnectivityManager::class.java))
        private var monitor: ConnectivityManager.NetworkCallback? = null
        private var networks = PhysicalNetworks<Network> { it.networkHandle }
        @Volatile private var closed = false

        val binding = binding("PlatformInterface") { method, args ->
            when (method.lowercase()) {
                "useplatformautodetectinterfacecontrol" -> vpn != null
                "autodetectinterfacecontrol" -> {
                    check(vpn?.protect(args[0] as Int) == true) { "Cannot protect VPN socket" }
                    null
                }
                "opentun" -> checkNotNull(vpn).openTun(args[0])
                "writelog" -> { vpn?.emitLog(args[0] as String); null }
                "useprocfs" -> Build.VERSION.SDK_INT < 29
                "undernetworkextension", "includeallnetworks" -> false
                "readwifistate", "cleardnscache", "sendnotification" -> null
                "findconnectionowner" -> {
                    check(Build.VERSION.SDK_INT >= 29 && vpn != null)
                    connectivity.getConnectionOwnerUid(args[0] as Int,
                        InetSocketAddress(args[1] as String, args[2] as Int),
                        InetSocketAddress(args[3] as String, args[4] as Int))
                }
                "packagenamebyuid" -> context.packageManager.getPackagesForUid(args[0] as Int)?.firstOrNull().orEmpty()
                "uidbypackagename" -> context.packageManager.getApplicationInfo(args[0] as String, 0).uid
                "startdefaultinterfacemonitor" -> { if (!closed) startMonitor(args[0]); null }
                "closedefaultinterfacemonitor" -> { close(); null }
                "getinterfaces" -> interfaces()
                else -> error("Unsupported libbox platform method $method")
            }
        }

        @Synchronized
        private fun startMonitor(listener: Any) {
            if (closed) return
            stopMonitor()
            val request = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .build()
            fun publish() {
                if (closed) return
                networks.publish(
                    indexOf = { name -> runCatching { NetworkInterface.getByName(name)?.index }.getOrNull() },
                    bind = { vpn?.updateUnderlyingNetwork(it) },
                    notify = { link ->
                        if (closed) return@publish
                        if (link == null) listener.call("updateDefaultInterface", "", -1, false, false)
                        else listener.call("updateDefaultInterface", link.name, link.index, link.expensive, false)
                    },
                )
            }
            val callback = object : ConnectivityManager.NetworkCallback() {
                private fun update(change: PhysicalNetworks<Network>.() -> Unit) {
                    synchronized(this@Platform) {
                        // A callback already queued at unregister must not touch a later listener.
                        if (closed || monitor !== this) return
                        networks.change()
                        runCatching { publish() }.onFailure {
                            vpn?.emitLog("Could not update the physical network interface", "warn")
                        }
                    }
                }

                override fun onAvailable(network: Network) = update { available(network) }

                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) =
                    update { capabilities(network, caps.physicalProfile()) }

                override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) =
                    update { linkProperties(network, properties.interfaceName) }

                override fun onLost(network: Network) = update { lost(network) }
            }
            connectivity.registerNetworkCallback(request, callback)
            monitor = callback
            networks = connectivity.physicalNetworks()
            publish()
        }

        @Synchronized
        private fun stopMonitor() {
            val previous = monitor
            monitor = null
            networks.clear()
            if (previous != null) runCatching { connectivity.unregisterNetworkCallback(previous) }
        }

        @Synchronized
        override fun close() {
            closed = true
            stopMonitor()
        }

        @Suppress("DEPRECATION")
        private fun interfaces(): Any = iterator("NetworkInterfaceIterator",
            connectivity.allNetworks.mapNotNull { network ->
                val links = connectivity.getLinkProperties(network) ?: return@mapNotNull null
                val name = links.interfaceName ?: return@mapNotNull null
                val iface = runCatching { NetworkInterface.getByName(name) }.getOrNull() ?: return@mapNotNull null
                val caps = connectivity.getNetworkCapabilities(network) ?: return@mapNotNull null
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ||
                    !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) return@mapNotNull null
                val kind = when {
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> 0
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> 1
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> 2
                    else -> 3
                }
                // The physical interface can disappear between enumeration and querying its flags.
                val mtu = runCatching { iface.mtu }.getOrNull() ?: return@mapNotNull null
                val flags = runCatching {
                    (if (iface.isUp) 65 else 0) or (if (iface.supportsMulticast()) 4096 else 0)
                }.getOrNull() ?: return@mapNotNull null
                type("NetworkInterface").getConstructor().newInstance().apply {
                    call("setName", name)
                    call("setIndex", iface.index)
                    call("setMTU", mtu)
                    // Linux interface flags consumed by libbox's linkFlags.
                    call("setFlags", flags)
                    call("setType", kind)
                    call("setMetered", !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
                    call("setAddresses", iterator("StringIterator", links.linkAddresses.map { it.toString() }))
                    call("setDNSServer", iterator("StringIterator", links.dnsServers.mapNotNull { it.hostAddress }))
                }
            })
    }
}
