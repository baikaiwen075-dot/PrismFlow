package org.prismflow.app

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class CancellableProbeTest {
    @Test fun cancellationInterruptsBlockedIoBeforeCompletion() = runBlocking {
        val started = CountDownLatch(1)
        val closed = CountDownLatch(1)
        val probe = launch(Dispatchers.IO) {
            withCancellationHook({ closed.countDown() }) {
                started.countDown()
                closed.await(5, TimeUnit.SECONDS)
            }
        }
        assertTrue(started.await(3, TimeUnit.SECONDS))
        probe.cancel()
        assertTrue(closed.await(2, TimeUnit.SECONDS))
        probe.cancelAndJoin()
    }

    @Test fun completedIoDoesNotRetainCancellationHooks() = runBlocking {
        var cancelled = false
        val parent = launch {
            val value = withCancellationHook({ cancelled = true }) { 42 }
            assertEquals(42, value)
            kotlinx.coroutines.awaitCancellation()
        }
        kotlinx.coroutines.yield()
        parent.cancelAndJoin()
        assertEquals(false, cancelled)
    }
}
