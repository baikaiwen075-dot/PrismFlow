import type { AppSettings, NodeMetrics, NodeTestResult, ProxyNode, TestBatchProgress } from '@prismflow/core'
import { testedMetrics } from './model'
import type { usePrismController } from './usePrism'

type BatchController = Pick<ReturnType<typeof usePrismController>, 'bridge' | 'commitLocal' | 'persistState'>

export async function runProbeBatch(
  { bridge, commitLocal, persistState }: BatchController,
  kind: 'realDelay' | 'speed',
  targets: ProxyNode[],
  settings: AppSettings,
  active: () => boolean,
  report: (event: TestBatchProgress) => void,
) {
  const tested = new Map(targets.map(({ id, updatedAt }) => [id, updatedAt]))
  const received = new Map<string, NodeMetrics>()
  const metric = kind === 'speed' ? 'speedMbps' : 'realDelayMs'
  let dirty = false
  let lastFlushAt = Date.now()

  function record(result: NodeTestResult) {
    const previous = received.get(result.nodeId)
    const next: NodeMetrics = testedMetrics(result)
    // A repeated final result should retain the timestamp of its progress event.
    if (!previous || previous[metric] !== next[metric]) received.set(result.nodeId, next)
  }

  function apply(nodeId?: string) {
    if (!received.size) return
    const changed = commitLocal((current) => {
      let updated = false
      const nodes = current.nodes.map((node) => {
        if (nodeId !== undefined && node.id !== nodeId) return node
        const next = received.get(node.id)
        if (!next || tested.get(node.id) !== node.updatedAt) return node
        if (node.metrics && node.metrics.lastTestedAt === next.lastTestedAt && node.metrics[metric] === next[metric]) return node
        updated = true
        return { ...node, metrics: { ...node.metrics, ...next } }
      })
      return updated ? { ...current, nodes } : current
    })
    if (changed) dirty = true
  }

  function onProgress(event: TestBatchProgress) {
    if (!active()) return
    report(event)
    if (event.result) {
      record(event.result)
      apply(event.result.nodeId)
    }
    const now = Date.now()
    if (dirty && now - lastFlushAt >= 5000) {
      lastFlushAt = now
      dirty = false
      void persistState()
    }
  }

  try {
    const results = await (kind === 'realDelay'
      ? bridge.testRealDelay(targets, settings, onProgress)
      : bridge.testDownloadSpeed(targets, settings, onProgress))
    results.forEach(record)
  } finally {
    // A tray state push may have replaced locally measured rows since the last progress event.
    apply()
    if (dirty) await persistState()
  }
}
