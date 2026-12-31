package org.prismflow.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Test
import java.io.File
import java.lang.reflect.Modifier

class LibboxAdapterContractTest {
    @Test fun pinsAndroidCoreVersion() {
        assertEquals("1.14.12", LibboxAdapter.EXPECTED_VERSION)
    }

    @Test fun acceptsNamedAndStructuredDefaultResolvers() {
        assertTrue(isModernSessionConfig("""{"route":{"default_domain_resolver":"dns-local"}}"""))
        assertTrue(isModernSessionConfig("""{"route":{"default_domain_resolver":{"server":"dns-direct"}}}"""))
    }

    @Test fun rejectsLegacyIncompleteAndCorruptSessions() {
        for (config in listOf(
            "", "invalid JSON", "{}", """{"route":{}}""",
            """{"route":{"final":"proxy"},"dns":{"servers":[{"address":"local","tag":"dns-local"}]}}""",
            """{"route":{"default_domain_resolver":null}}""",
            """{"route":{"default_domain_resolver":""}}""",
            """{"route":{"default_domain_resolver":"  "}}""",
            """{"route":{"default_domain_resolver":{}}}""",
            """{"route":{"default_domain_resolver":{"server":" "}}}""",
            """{"route":{"default_domain_resolver":false}}""",
        )) assertFalse(config, isModernSessionConfig(config))
    }

    // Inspect the Java signatures without running gomobile's Android JNI initializer on the host JVM.
    private fun type(name: String): Class<*> =
        Class.forName("io.nekohasekai.libbox.$name", false, javaClass.classLoader)

    private fun requireLibbox(): Class<*> {
        val api = try {
            type("Libbox")
        } catch (missing: ClassNotFoundException) {
            if (File("libs/libbox.aar").isFile || System.getenv("GITHUB_ACTIONS") == "true") throw missing
            null
        }
        assumeNotNull(api)
        return checkNotNull(api)
    }

    private val string = String::class.java
    private val int = Integer.TYPE
    private val bool = java.lang.Boolean.TYPE
    private val void = Void.TYPE

    private fun Class<*>.signature(name: String, returns: Class<*>, vararg params: Class<*>) {
        val method = getMethod(name, *params)
        assertEquals("$simpleName.$name return type", returns, method.returnType)
        assertEquals("$simpleName.$name static", simpleName == "Libbox", Modifier.isStatic(method.modifiers))
    }

    @Test fun setupAndServiceSignaturesMatchGomobile() {
        val api = requireLibbox()
        val setup = type("SetupOptions")
        val server = type("CommandServer")
        val handler = type("CommandServerHandler")
        val options = type("OverrideOptions")
        val status = type("SystemProxyStatus")
        api.signature("version", string)
        api.signature("setup", void, setup)
        api.signature("newCommandServer", server, handler, type("PlatformInterface"))
        api.signature("findConnectionOwner", type("ConnectionOwner"), int, string, int, string, int)
        setup.getConstructor()
        for (name in listOf("setBasePath", "setWorkingPath", "setTempPath", "setCrashReportSource")) {
            setup.signature(name, void, string)
        }
        setup.signature("setFixAndroidStack", void, bool)
        setup.signature("setLogMaxLines", void, java.lang.Long.TYPE)
        setup.signature("setDebug", void, bool)
        options.getConstructor()
        status.getConstructor()
        handler.signature("getSystemProxyStatus", status)
        handler.signature("writeDebugMessage", void, string)
        handler.signature("connectSSHAgent", int)
        server.signature("startOrReloadService", void, string, options)
        server.signature("closeService", void)
        server.signature("close", void)
    }

    @Test fun allCallbackMethodsAreHandled() {
        requireLibbox()
        val callbacks = mapOf(
            "PlatformInterface" to LibboxAdapter.handledPlatformMethods,
            "CommandServerHandler" to LibboxAdapter.handledCommandServerHandlerMethods,
            "LocalDNSTransport" to LibboxAdapter.handledLocalDnsTransportMethods,
            "Func" to LibboxAdapter.handledFuncMethods,
            "StringIterator" to LibboxAdapter.handledStringIteratorMethods,
            "NetworkInterfaceIterator" to LibboxAdapter.handledNetworkInterfaceIteratorMethods,
        )
        for ((name, handled) in callbacks) {
            val contract = type(name)
            assertTrue(name, contract.isInterface)
            val declared = contract.declaredMethods
                .filterNot { it.declaringClass == Any::class.java || it.isSynthetic || Modifier.isStatic(it.modifiers) }
                .map { it.name.lowercase() }.toSet()
            assertEquals(name, declared, handled)
        }
    }

    @Test fun connectionAndInterfaceSignaturesMatchGomobile() {
        requireLibbox()
        val strings = type("StringIterator")
        strings.signature("hasNext", bool)
        strings.signature("next", string)
        strings.signature("len", int)
        val owner = type("ConnectionOwner")
        owner.getConstructor()
        owner.signature("getUserId", int)
        owner.signature("setUserId", void, int)
        owner.signature("setUserName", void, string)
        owner.signature("setProcessPath", void, string)
        owner.signature("setAndroidPackageNames", void, strings)
        type("PlatformInterface").signature("findConnectionOwner", owner, int, string, int, string, int)
        type("InterfaceUpdateListener").signature("updateDefaultInterface", void, string, int, bool, bool)
        val iface = type("NetworkInterface")
        iface.getConstructor()
        iface.signature("setName", void, string)
        for (name in listOf("setIndex", "setMTU", "setFlags", "setType")) iface.signature(name, void, int)
        iface.signature("setMetered", void, bool)
        for (name in listOf("setAddresses", "setDNSServer", "setGateway")) iface.signature(name, void, strings)
        type("NetworkInterfaceIterator").signature("hasNext", bool)
        type("NetworkInterfaceIterator").signature("next", iface)
    }

    @Test fun localDnsSignaturesMatchGomobile() {
        requireLibbox()
        val transport = type("LocalDNSTransport")
        val ctx = type("ExchangeContext")
        val func = type("Func")
        type("PlatformInterface").signature("localDNSTransport", transport)
        transport.signature("raw", bool)
        transport.signature("exchange", void, ctx, ByteArray::class.java)
        transport.signature("lookup", void, ctx, string, string)
        ctx.signature("onCancel", void, func)
        func.signature("invoke", void)
        ctx.signature("rawSuccess", void, ByteArray::class.java)
        ctx.signature("success", void, string)
        ctx.signature("errorCode", void, int)
        ctx.signature("errnoCode", void, int)
    }

    @Test fun tunAndRouteSignaturesMatchGomobile() {
        requireLibbox()
        val tun = type("TunOptions")
        val box = type("StringBox")
        val prefixes = type("RoutePrefixIterator")
        val prefix = type("RoutePrefix")
        tun.signature("getDNSMode", box)
        box.signature("getValue", string)
        tun.signature("getDNSServerAddress", type("StringIterator"))
        tun.signature("getMTU", int)
        tun.signature("getAutoRoute", bool)
        for (name in listOf("getInet4Address", "getInet6Address", "getInet4RouteRange", "getInet6RouteRange")) {
            tun.signature(name, prefixes)
        }
        prefixes.signature("hasNext", bool)
        prefixes.signature("next", prefix)
        prefix.signature("address", string)
        prefix.signature("prefix", int)
    }
}
