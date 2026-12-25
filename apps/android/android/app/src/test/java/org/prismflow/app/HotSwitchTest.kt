package org.prismflow.app

import org.junit.Assert.assertEquals
import org.junit.Test

class HotSwitchTest {
    private val rules = setOf("Direct", "Global")
    private val candidates = listOf("rule", "global", "direct", "invalid", "")

    private fun supported(compiledMode: String, modes: Set<String> = rules) =
        candidates.filter { supportsRoutingMode(compiledMode, modes, it) }

    @Test fun supportedTargetsDependOnCompiledRules() {
        assertEquals(listOf("rule", "global", "direct"), supported("Rule"))
        assertEquals(listOf("global", "direct"), supported("Global"))
        assertEquals(listOf("direct"), supported("Direct"))
        assertEquals(listOf("direct"), supported("Direct", emptySet()))
        assertEquals(emptyList<String>(), supported("unknown"))
    }

    @Test fun incompleteModeRulesFallBackToReconfiguration() {
        for (compiled in listOf("Rule", "Global")) {
            for (modes in listOf(emptySet(), setOf("Direct"), setOf("Global"))) {
                assertEquals(emptyList<String>(), supported(compiled, modes))
            }
        }
    }

    @Test fun clashModeNamesAreCaseSensitive() {
        assertEquals(listOf("Rule", "Global", "Direct"), supported("Rule").map(::clashModeName))
    }

    @Test(expected = IllegalArgumentException::class)
    fun invalidModeIsNeverSent() {
        clashModeName("unknown")
    }
}
