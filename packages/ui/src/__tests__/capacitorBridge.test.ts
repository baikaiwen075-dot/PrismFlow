import { createDefaultSettings, parseProxyUris, type CoreStatus, type ProxyNode, type TestBatchProgress } from '@prismflow/core'
import { describe, expect, it, vi } from 'vitest'
import { createCapacitorBridge } from '../bridge/capacitorBridge'

it('forwards hot switches, boolean fallbacks and removable status pushes', async () => {
  let emit!: (status: CoreStatus) => void
  const remove = vi.fn(async () => {})
  const selectNode = vi.fn(async () => ({ switched: true }))
  const setRoutingMode = vi.fn(async () => ({ switched: false }))
  const bridge = createCapacitorBridge({
    addListener: (event: string, callback: typeof emit) => {
      expect(event).toBe('statusChange')
      emit = callback
      return Promise.resolve({ remove })
    },
    selectNode, setRoutingMode,
  } as never)
  const listener = vi.fn()
  const off = bridge.onStatusChange!(listener)
  expect(await bridge.selectNode!('example', 'node-123')).toBe(true)
  expect(selectNode).toHaveBeenCalledWith({ nodeId: 'example', outboundTag: 'node-123' })
  expect(await bridge.setRoutingMode!('direct')).toBe(false)
  expect(setRoutingMode).toHaveBeenCalledWith({ mode: 'direct' })
  emit({ running: true, nodeId: 'example' })
  expect(listener).toHaveBeenCalledWith({ running: true, nodeId: 'example' })
  off()
  emit({ running: false })
  await Promise.resolve()
  expect(listener).toHaveBeenCalledTimes(1)
  expect(remove).toHaveBeenCalledTimes(1)
})

describe('createCapacitorBridge probe batching', () => {
  it('groups valid nodes into single-libbox batches and reports skipped nodes cleanly', async () => {
    const valid = Array.from({ length: 18 }, (_, index) => {
      const node = parseProxyUris(`vless://11111111-1111-1111-1111-111111111111@example.com:${443 + index}?security=tls#N${index + 1}`, 'manual').nodes[0]
      return { ...node, id: `n-${index + 1}` }
    })
    const invalid = {
      ...valid[0],
      id: 'bad-1',
      protocol: 'vless',
      uuid: '11111111-1111-1111-1111-111111111111',
      flow: 'unsupported-flow',
    } satisfies ProxyNode
    const nodes = [invalid, ...valid]
    const progressEvents: TestBatchProgress[] = []

    const testRealDelay = vi.fn(async (options: {
      batchId: string
      batches: Array<{ config: { inbounds: unknown[] }; nodeIds: string[] }>
    }) => {
      expect(options.batches).toHaveLength(2)
      expect(options.batches[0].nodeIds).toHaveLength(15)
      expect(options.batches[0].config.inbounds).toHaveLength(15)
      expect(options.batches[1].nodeIds).toHaveLength(3)
      expect(options.batches[1].config.inbounds).toHaveLength(3)
      return {
        results: options.batches.flatMap((batch) =>
          batch.nodeIds.map((nodeId, idx) => ({
            nodeId,
            kind: 'realDelay' as const,
            latencyMs: 120 + idx,
          })),
        ),
      }
    })

    const bridge = createCapacitorBridge({
      addListener: () => ({ remove: async () => {} }),
      testRealDelay,
    } as never)

    const results = await bridge.testRealDelay(nodes, createDefaultSettings(), (event) => progressEvents.push(event))
    expect(testRealDelay).toHaveBeenCalledTimes(1)
    expect(results).toHaveLength(19)
    expect(results[0]).toMatchObject({ nodeId: 'bad-1', kind: 'realDelay', latencyMs: -1 })
    expect(results[1]).toMatchObject({ nodeId: 'n-1', kind: 'realDelay', latencyMs: 120 })
    expect(results[18]).toMatchObject({ nodeId: 'n-18', kind: 'realDelay', latencyMs: 122 })
    expect(progressEvents[0]).toMatchObject({ kind: 'realDelay', completed: 1, total: 19 })
  })
})
