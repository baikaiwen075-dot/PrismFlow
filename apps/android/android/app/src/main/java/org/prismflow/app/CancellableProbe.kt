package org.prismflow.app

import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.suspendCancellableCoroutine

/** Run on the caller's IO thread. Cancellation must unblock the call before its job can complete. */
internal suspend fun <T> withCancellationHook(onCancel: () -> Unit, block: (Job) -> T): T =
    suspendCancellableCoroutine { continuation ->
        continuation.invokeOnCancellation { runCatching { onCancel() } }
        if (continuation.isActive) {
            continuation.resumeWith(runCatching { block(continuation.context.job) })
        }
    }
