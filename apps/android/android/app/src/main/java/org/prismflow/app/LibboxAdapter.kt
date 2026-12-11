package org.prismflow.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import java.io.Closeable
import java.io.File
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.net.InetSocketAddress
import java.net.NetworkInterface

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

    internal fun Any.call(name: String, vararg args: Any): Any? =
        javaClass.methods.first { it.name.equals(name, ignoreCase = true) && it.parameterCount == args.size }
            .invoke(this, *args)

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
                "startdefaultinterfacemonitor" -> { startMonitor(args[0]); null }
                "closedefaultinterfacemonitor" -> { close(); null }
                "getinterfaces" -> interfaces()
                else -> error("Unsupported libbox platform method $method")
            }
        }

        private fun startMonitor(listener: Any) {
            close()
            fun update(network: Network?) {
                val name = connectivity.getLinkProperties(network ?: return)?.interfaceName ?: return
                val index = NetworkInterface.getByName(name)?.index ?: return
                val capabilities = connectivity.getNetworkCapabilities(network) ?: return
                listener.call("updateDefaultInterface", name, index,
                    !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED), false)
            }
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) { runCatching { update(network) } }
                override fun onLinkPropertiesChanged(network: Network, properties: android.net.LinkProperties) {
                    runCatching { update(network) }
                }
                override fun onLost(network: Network) {
                    if (connectivity.activeNetwork == null) {
                        runCatching { listener.call("updateDefaultInterface", "", -1, false, false) }
                    }
                }
            }
            connectivity.registerDefaultNetworkCallback(callback)
            monitor = callback
            runCatching { update(connectivity.activeNetwork) }
        }

        private fun interfaces(): Any = iterator("NetworkInterfaceIterator",
            connectivity.allNetworks.mapNotNull { network ->
                val links = connectivity.getLinkProperties(network) ?: return@mapNotNull null
                val name = links.interfaceName ?: return@mapNotNull null
                val iface = NetworkInterface.getByName(name) ?: return@mapNotNull null
                val caps = connectivity.getNetworkCapabilities(network) ?: return@mapNotNull null
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return@mapNotNull null
                val kind = when {
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> 0
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> 1
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> 2
                    else -> 3
                }
                type("NetworkInterface").getConstructor().newInstance().apply {
                    call("setName", name)
                    call("setIndex", iface.index)
                    call("setMTU", iface.mtu)
                    // Linux interface flags consumed by libbox's linkFlags.
                    call("setFlags", (if (iface.isUp) 65 else 0) or (if (iface.supportsMulticast()) 4096 else 0))
                    call("setType", kind)
                    call("setMetered", !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
                    call("setAddresses", iterator("StringIterator", links.linkAddresses.map { it.toString() }))
                    call("setDNSServer", iterator("StringIterator", links.dnsServers.mapNotNull { it.hostAddress }))
                }
            })

        override fun close() {
            monitor?.let { connectivity.unregisterNetworkCallback(it) }
            monitor = null
        }
    }
}
