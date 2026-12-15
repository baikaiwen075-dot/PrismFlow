package org.prismflow.app

import org.junit.Assert.assertEquals
import org.junit.Test

class PerAppPackagesTest {
    private val self = "org.prismflow.app"
    private val play = "com.android.vending"
    private val downloads = "com.android.providers.downloads"
    private val services = "com.google.android.gms"
    private val framework = "com.google.android.gsf"
    private val other = "com.example.other"
    private val missing = "com.example.missing"
    private val installed = setOf(self, play, downloads, services, framework, other)

    @Test fun playAddsInstalledCompanionsAfterSelectionsWithoutCountingOrDuplicatingThem() {
        val selected = listOf(" $play ", services, play, other, self, "", missing)
        val resolved = resolvePerAppPackages("include", selected, self, installed::contains)
        assertEquals(ResolvedPerAppPackages(3, listOf(play, services, other, downloads, framework)), resolved)
    }

    @Test fun onlyInstalledCompanionsAreAddedAndSelfIsNeverAdded() {
        val available = setOf(play, services, framework)
        val resolved = resolvePerAppPackages("include", listOf(play), services, available::contains)
        assertEquals(ResolvedPerAppPackages(1, listOf(play, framework)), resolved)
    }

    @Test fun includeWithoutPlayUsesOnlyDistinctInstalledSelections() {
        val selected = listOf(missing, " $other ", " ", other, " $self ")
        val resolved = resolvePerAppPackages("include", selected, self, installed::contains)
        assertEquals(ResolvedPerAppPackages(1, listOf(other)), resolved)
    }

    @Test fun missingPlayCannotActivateCompanionsOrSatisfyTheAllowlist() {
        val available = installed - play
        val resolved = resolvePerAppPackages("include", listOf(play, self, missing), self, available::contains)
        assertEquals(ResolvedPerAppPackages(0, emptyList()), resolved)
    }

    @Test fun excludeDoesNotExpandPlayAndLeavesSelfExclusionToTheVpnBuilder() {
        val selected = listOf(" $play ", missing, self, play, other)
        val resolved = resolvePerAppPackages("exclude", selected, self, installed::contains)
        assertEquals(ResolvedPerAppPackages(2, listOf(play, other)), resolved)
    }

    @Test fun allIgnoresSavedSelections() {
        val resolved = resolvePerAppPackages("all", listOf(play, other), self, installed::contains)
        assertEquals(ResolvedPerAppPackages(0, emptyList()), resolved)
    }
}
