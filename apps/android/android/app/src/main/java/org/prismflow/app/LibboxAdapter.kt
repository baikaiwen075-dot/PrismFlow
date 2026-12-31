package org.prismflow.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.DnsResolver
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.CancellationSignal
import android.os.Process
import android.system.ErrnoException
import androidx.annotation.RequiresApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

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

/** Keep the generated gomobile classes confined to this adapter. */
internal object LibboxAdapter {
    private const val namespace = "io.nekohasekai.libbox"
    internal const val EXPECTED_VERSION = "1.14.12"
    private var initialized = false

    internal val handledPlatformMethods: Set<String> = setOf(
        "localdnstransport", "useplatformautodetectinterfacecontrol", "autodetectinterfacecontrol",
        "opentun", "findconnectionowner", "startdefaultinterfacemonitor", "closedefaultinterfacemonitor",
        "getinterfaces", "undernetworkextension", "underappstore", "includeallnetworks", "readwifistate",
        "cleardnscache", "sendnotification", "cancelnotification", "startneighbormonitor", "closeneighbormonitor",
        "registermyinterface", "useplatformshell", "checkplatformshell", "openshellsession", "lookupuser",
        "lookupsftpserver", "readsystemsshhostkey", "tailscalehostname", "useplatformbridge", "createbridge",
    )
    internal val handledCommandServerHandlerMethods: Set<String> = setOf(
        "servicestop", "servicereload", "getsystemproxystatus", "setsystemproxyenabled",
        "triggernativecrash", "writedebugmessage", "connectsshagent",
    )
    internal val handledLocalDnsTransportMethods: Set<String> = setOf("raw", "exchange", "lookup")
    internal val handledFuncMethods: Set<String> = setOf("invoke")
    internal val handledStringIteratorMethods: Set<String> = setOf("hasnext", "next", "len")
    internal val handledNetworkInterfaceIteratorMethods: Set<String> = setOf("hasnext", "next")

    fun version(): String? = try {
        type("Libbox").getMethod("version").invoke(null) as String
    } catch (_: ReflectiveOperationException) {
        null
    } catch (_: LinkageError) {
        null
    }

    @Synchronized
    private fun setup(context: Context, directory: String, debugLogs: Boolean) {
        if (initialized) return
        val base = File(context.filesDir, directory).apply { mkdirs() }
        val work = File(base, "work").apply { mkdirs() }
        val temp = File(context.cacheDir, directory).apply { mkdirs() }
        check(base.isDirectory && work.isDirectory && temp.isDirectory) { "Cannot create libbox directories" }
        val options = type("SetupOptions").getConstructor().newInstance()
        options.call("setBasePath", base.path)
        options.call("setWorkingPath", work.path)
        options.call("setTempPath", temp.path)
        options.call("setFixAndroidStack", true)
        options.call("setCrashReportSource", directory)
        options.call("setLogMaxLines", 300L)
        options.call("setDebug", debugLogs)
        val api = type("Libbox")
        api.getMethod("setup", options.javaClass).invoke(null, options)
        initialized = true
    }

    fun start(context: Context, config: String, vpn: ProxyVpnService? = null): Closeable {
        check(version() == EXPECTED_VERSION) { "libbox $EXPECTED_VERSION is required" }
        val platform = Platform(context, vpn)
        try {
            setup(context, if (vpn == null) "probe-core" else "vpn-core", debugLogs = vpn != null)
            val handler = binding("CommandServerHandler") { method, args ->
                when (method.lowercase()) {
                    "servicestop", "servicereload", "setsystemproxyenabled", "triggernativecrash" -> null
                    "getsystemproxystatus" -> type("SystemProxyStatus").getConstructor().newInstance()
                    "writedebugmessage" -> { vpn?.emitLog(args[0] as String); null }
                    "connectsshagent" -> -1
                    else -> error("Unsupported command server method $method")
                }
            }
            val api = type("Libbox")
            val server = api.getMethod("newCommandServer", type("CommandServerHandler"), type("PlatformInterface"))
                .invoke(null, handler, platform.binding)
            try {
                // Only the in-process service is needed. Do not open a command listener.
                val overrideOptions = type("OverrideOptions").getConstructor().newInstance()
                server.call("startOrReloadService", config, overrideOptions)
            } catch (error: Throwable) {
                runCatching { server.call("closeService") }
                runCatching { server.call("close") }
                throw error
            }
            return Closeable {
                try {
                    try { server.call("closeService") } finally { server.call("close") }
                } finally {
                    platform.close()
                }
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
            // gomobile hides its implementations of TunOptions and iterators in private proxy classes.
            val methods = if (Modifier.isPublic(javaClass.modifiers)) javaClass.methods.asSequence()
                else javaClass.interfaces.asSequence().flatMap { it.methods.asSequence() }
            methods.single { it.name.equals(name, ignoreCase = true) && it.parameterCount == args.size }
        }
        return method.invoke(this, *args)
    }

    private fun type(name: String): Class<*> = Class.forName("$namespace.$name")

    private fun iterator(name: String, values: List<Any>): Any {
        val cursor = values.iterator()
        return binding(name) { method, _ ->
            when (method.lowercase()) {
                "hasnext" -> cursor.hasNext()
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
        private val pendingDns = ConcurrentHashMap.newKeySet<() -> Unit>()
        private var monitor: ConnectivityManager.NetworkCallback? = null
        private var networks = PhysicalNetworks<Network> { it.networkHandle }
        @Volatile private var defaultNetwork: Network? = null
        @Volatile private var closed = false

        val binding = binding("PlatformInterface") { method, args ->
            when (method.lowercase()) {
                "localdnstransport" -> localDnsTransport()
                "useplatformautodetectinterfacecontrol" -> vpn != null
                "autodetectinterfacecontrol" -> {
                    check(vpn?.protect(args[0] as Int) == true) { "Cannot protect VPN socket" }
                    null
                }
                "opentun" -> checkNotNull(vpn).openTun(args[0])
                "findconnectionowner" -> findConnectionOwner(
                    args[0] as Int, args[1] as String, args[2] as Int, args[3] as String, args[4] as Int,
                )
                "startdefaultinterfacemonitor" -> { startMonitor(args[0]); null }
                "closedefaultinterfacemonitor" -> { stopMonitor(); null }
                "getinterfaces" -> interfaces()
                "undernetworkextension", "underappstore", "includeallnetworks",
                "useplatformshell", "useplatformbridge" -> false
                "readwifistate", "cleardnscache", "sendnotification", "cancelnotification",
                "startneighbormonitor", "closeneighbormonitor", "registermyinterface" -> null
                "tailscalehostname", "lookupsftpserver", "readsystemsshhostkey" -> ""
                "checkplatformshell", "openshellsession", "lookupuser", "createbridge" ->
                    throw UnsupportedOperationException("Unsupported platform method $method")
                else -> error("Unsupported libbox platform method $method")
            }
        }

        private fun findConnectionOwner(
            ipProtocol: Int, srcAddr: String, srcPort: Int, dstAddr: String, dstPort: Int,
        ): Any {
            val uid: Int
            val owner: Any
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                uid = connectivity.getConnectionOwnerUid(
                    ipProtocol, InetSocketAddress(srcAddr, srcPort), InetSocketAddress(dstAddr, dstPort),
                )
                check(uid != Process.INVALID_UID) { "Connection owner not found" }
                owner = type("ConnectionOwner").getConstructor().newInstance()
                owner.call("setUserId", uid)
                owner.call("setProcessPath", "")
            } else {
                val api = type("Libbox")
                owner = api.getMethod(
                    "findConnectionOwner", Int::class.javaPrimitiveType, String::class.java,
                    Int::class.javaPrimitiveType, String::class.java, Int::class.javaPrimitiveType,
                ).invoke(null, ipProtocol, srcAddr, srcPort, dstAddr, dstPort)
                uid = owner.call("getUserId") as Int
            }
            val pkgs = context.packageManager.getPackagesForUid(uid)?.toList().orEmpty()
            owner.call("setUserName", pkgs.firstOrNull().orEmpty())
            owner.call("setAndroidPackageNames", iterator("StringIterator", pkgs))
            return owner
        }

        private fun activePhysicalNetwork(): Network? = defaultNetwork ?: connectivity.physicalNetworks().best()

        private fun localDnsTransport(): Any = binding("LocalDNSTransport") { method, args ->
            when (method.lowercase()) {
                "raw" -> Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                "exchange" -> {
                    check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
                    exchange(args[0], args[1] as ByteArray)
                    null
                }
                "lookup" -> {
                    lookup(args[0], args[1] as String, args[2] as String)
                    null
                }
                else -> error("Unsupported DNS transport method $method")
            }
        }

        @RequiresApi(Build.VERSION_CODES.Q)
        private fun exchange(ctx: Any, message: ByteArray) {
            val network = activePhysicalNetwork() ?: error("missing default interface")
            queryDns<ByteArray>(ctx, { ctx.call("rawSuccess", it) }) { signal, callback ->
                DnsResolver.getInstance().rawQuery(
                    network, message, DnsResolver.FLAG_NO_RETRY, Dispatchers.IO.asExecutor(), signal, callback,
                )
            }
        }

        private fun lookup(ctx: Any, networkType: String, domain: String) {
            val network = activePhysicalNetwork() ?: error("missing default interface")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                queryDns<List<InetAddress>>(ctx, { answer ->
                    ctx.call("success", answer.mapNotNull { it.hostAddress }.joinToString("\n"))
                }) { signal, callback ->
                    val resolver = DnsResolver.getInstance()
                    val executor = Dispatchers.IO.asExecutor()
                    val queryType = when {
                        networkType.endsWith("4") -> DnsResolver.TYPE_A
                        networkType.endsWith("6") -> DnsResolver.TYPE_AAAA
                        else -> null
                    }
                    if (queryType == null) {
                        resolver.query(network, domain, DnsResolver.FLAG_NO_RETRY, executor, signal, callback)
                    } else {
                        resolver.query(network, domain, queryType, DnsResolver.FLAG_NO_RETRY, executor, signal, callback)
                    }
                }
                return
            }

            val addresses = try {
                network.getAllByName(domain)
            } catch (_: UnknownHostException) {
                ctx.call("errorCode", 3) // NXDOMAIN
                return
            }
            val ips = addresses.filter {
                when {
                    networkType.endsWith("4") -> it is Inet4Address
                    networkType.endsWith("6") -> it is Inet6Address
                    else -> true
                }
            }.mapNotNull { it.hostAddress }
            ctx.call("success", ips.joinToString("\n"))
        }

        @RequiresApi(Build.VERSION_CODES.Q)
        private fun <T : Any> queryDns(
            ctx: Any, success: (T) -> Unit,
            query: (CancellationSignal, DnsResolver.Callback<T>) -> Unit,
        ) {
            val latch = CountDownLatch(1)
            val signal = CancellationSignal()
            val failure = AtomicReference<Throwable?>(null)
            val finished = AtomicBoolean(false)

            // A null delivery requests cancellation. Ignore it if an answer already won the race.
            fun finish(deliver: (() -> Unit)?) {
                if (!finished.compareAndSet(false, true)) return
                try {
                    if (closed || deliver == null) {
                        failure.compareAndSet(null, IOException("DNS query cancelled"))
                        signal.cancel()
                    } else {
                        deliver()
                    }
                } catch (error: Throwable) {
                    failure.compareAndSet(null, error)
                } finally {
                    latch.countDown()
                }
            }

            val cancel = { finish(null) }
            val callback = object : DnsResolver.Callback<T> {
                override fun onAnswer(answer: T, rcode: Int) = finish {
                    if (rcode == 0) success(answer) else ctx.call("errorCode", rcode)
                }

                override fun onError(error: DnsResolver.DnsException) = finish {
                    val cause = error.cause
                    if (cause is ErrnoException) ctx.call("errnoCode", cause.errno)
                    else failure.compareAndSet(null, error)
                }
            }

            pendingDns.add(cancel)
            try {
                if (closed) cancel()
                else {
                    ctx.call("onCancel", binding("Func") { method, _ ->
                        when (method.lowercase()) {
                            "invoke" -> { cancel(); null }
                            else -> error("Unsupported DNS cancellation method $method")
                        }
                    })
                    if (!finished.get()) query(signal, callback)
                }
                latch.await()
                failure.get()?.let { throw it }
            } finally {
                pendingDns.remove(cancel)
                if (!finished.get()) cancel()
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
                    bind = {
                        defaultNetwork = it
                        vpn?.updateUnderlyingNetwork(it)
                    },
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
            defaultNetwork = null
            networks.clear()
            if (previous != null) runCatching { connectivity.unregisterNetworkCallback(previous) }
        }

        @Synchronized
        override fun close() {
            closed = true
            stopMonitor()
            pendingDns.forEach { it() }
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
                val gateways = links.routes.mapNotNull { route ->
                    route.gateway?.takeUnless { it.isAnyLocalAddress }?.hostAddress
                }.filter { it.isNotBlank() }.distinct()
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
                    call("setGateway", iterator("StringIterator", gateways))
                }
            })
    }
}
