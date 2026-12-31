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

interface ProbePool {
  config: {
    inbounds: Array<{ listen_port: number }>
    experimental: { clash_api: { external_controller: string; secret: string } }
    route: { final?: string; default_domain_resolver?: string }
    dns?: { servers: Array<{ type: string; tag: string }> }
  }
  nodeIds: string[]
  nodeTags: string[]
  selectorTags: string[]
}

describe('createCapacitorBridge probe pools', () => {
  const base = parseProxyUris('socks5://example.com:1080', 'manual').nodes[0]
  const valid = Array.from({ length: 66 }, (_, index) => ({ ...base, id: 'n-' + (index + 1) }))
  const invalid = { ...base, id: 'invalid', port: 0 } satisfies ProxyNode

  function expectModern(config: ProbePool['config']) {
    expect(config.route.default_domain_resolver).toBe('dns-local')
    expect(config.dns?.servers).toContainEqual({ type: 'local', tag: 'dns-local' })
    expect(config.route).not.toHaveProperty('final')
  }

  function captureProbes(getCoreVersion: () => Promise<{ version: string | null }>) {
    const configs: ProbePool['config'][] = []
    const probe = async ({ pools }: { pools: ProbePool[] }) => {
      configs.push(...pools.map((pool) => pool.config))
      return { results: [] }
    }
    const bridge = createCapacitorBridge({ getCoreVersion, testRealDelay: probe, testDownloadSpeed: probe } as never)
    return { bridge, configs }
  }

  it.each([
    ['1.14.12', 'modern'], ['sing-box version v1.13.0', 'modern'], ['v2.0', 'modern'],
    ['1.12.0', '1.11'], ['1.11.15', '1.11'],
  ])('uses %s to select %s and caches it across delay and speed tests', async (version, schema) => {
    const getCoreVersion = vi.fn(async () => ({ version }))
    const { bridge, configs } = captureProbes(getCoreVersion)
    await bridge.testRealDelay([base], createDefaultSettings())
    await bridge.testDownloadSpeed([base], createDefaultSettings())
    expect(getCoreVersion).toHaveBeenCalledTimes(1)
    expect(configs).toHaveLength(2)
    for (const config of configs) {
      if (schema === 'modern') expectModern(config)
      else {
        expect(config.route.final).toBe('probe-block')
        expect(config.route).not.toHaveProperty('default_domain_resolver')
      }
    }
  })

  it.each([null, '', 'unknown', new Error('unavailable')])('retries after a temporary version result of %s', async (first) => {
    const getCoreVersion = vi.fn<() => Promise<{ version: string | null }>>().mockResolvedValue({ version: '1.11.15' })
    if (first instanceof Error) getCoreVersion.mockRejectedValueOnce(first)
    else getCoreVersion.mockResolvedValueOnce({ version: first })
    const { bridge, configs } = captureProbes(getCoreVersion)
    await bridge.testRealDelay(valid, createDefaultSettings())
    expect(getCoreVersion).toHaveBeenCalledTimes(1)
    expect(configs).toHaveLength(2)
    configs.forEach(expectModern)
    await bridge.testDownloadSpeed([base], createDefaultSettings())
    expect(getCoreVersion).toHaveBeenCalledTimes(2)
    expect(configs[2].route.final).toBe('probe-block')
  })

  it('chunks at 64, aligns skipped tags and combines immediate and native progress', async () => {
    const nodes = [invalid, ...valid]
    const progressEvents: TestBatchProgress[] = []
    let emit!: (event: TestBatchProgress & { batchId: string }) => void
    const testRealDelay = vi.fn(async ({ pools, batchId }: { pools: ProbePool[]; batchId: string }) => {
      expect(progressEvents).toHaveLength(1)
      expect(pools).toHaveLength(2)
      const [first, second] = pools
      expect(first.nodeIds).toEqual(valid.slice(0, 63).map(({ id }) => id))
      expect(first.nodeTags).toEqual(Array.from({ length: 63 }, (_, i) => 'probe-node-' + (i + 2)))
      expect(first.selectorTags).toEqual(['probe-sel-0', 'probe-sel-1', 'probe-sel-2', 'probe-sel-3'])
      expect(first.config.inbounds.map(({ listen_port }) => listen_port)).toEqual([1, 2, 3, 4])
      expectModern(first.config)
      expectModern(second.config)
      const api = first.config.experimental.clash_api
      expect(api.external_controller).toBe('127.0.0.1:5')
      expect(api.secret).toBeTruthy()
      expect(second.config.experimental.clash_api.secret).not.toEqual(api.secret)
      expect(second.nodeIds).toEqual(['n-64', 'n-65', 'n-66'])
      expect(second.config.inbounds).toHaveLength(3)
      expect(second.config.experimental.clash_api.external_controller).toBe('127.0.0.1:4')
      const results = pools.flatMap((pool) => pool.nodeIds.map((nodeId, idx) => ({
        nodeId, kind: 'realDelay' as const, latencyMs: 120 + idx,
      })))
      emit({ batchId, kind: 'realDelay', completed: 66, total: 66, result: results[65] })
      return { results: results.reverse() }
    })
    const bridge = createCapacitorBridge({
      addListener: (_: string, listener: typeof emit) => { emit = listener; return { remove: async () => {} } },
      testRealDelay,
    } as never)
    const results = await bridge.testRealDelay(nodes, createDefaultSettings(), (event) => progressEvents.push(event))
    expect(testRealDelay).toHaveBeenCalledTimes(1)
    expect(results).toHaveLength(67)
    expect(results[0]).toMatchObject({ nodeId: 'invalid', kind: 'realDelay', latencyMs: -1 })
    expect(results[1]).toMatchObject({ nodeId: 'n-1', kind: 'realDelay', latencyMs: 120 })
    expect(results[66]).toMatchObject({ nodeId: 'n-66', kind: 'realDelay', latencyMs: 122 })
    expect(progressEvents.map(({ completed, total }) => [completed, total])).toEqual([[1, 67], [67, 67]])
  })

  it.each([[0, 1], [1, 1], [1.9, 1], [9, 2]])('limits speed concurrency %s to %s', async (speedTestConcurrency, workers) => {
    const testDownloadSpeed = vi.fn(async ({ pools }: { pools: ProbePool[] }) => {
      expect(pools[0].selectorTags).toHaveLength(workers)
      expect(pools[0].config.inbounds).toHaveLength(workers)
      return { results: pools[0].nodeIds.map((nodeId) => ({ kind: 'speed', nodeId, bytesPerSecond: 10 })) }
    })
    const bridge = createCapacitorBridge({ testDownloadSpeed } as never)
    const results = await bridge.testDownloadSpeed(valid.slice(0, 5), { ...createDefaultSettings(), speedTestConcurrency })
    expect(testDownloadSpeed).toHaveBeenCalledTimes(1)
    expect(results[4]).toMatchObject({ kind: 'speed', nodeId: 'n-5', bytesPerSecond: 10 })
  })

  it('does not start native probing when all nodes are invalid', async () => {
    const testRealDelay = vi.fn()
    const bridge = createCapacitorBridge({ testRealDelay } as never)
    const results = await bridge.testRealDelay([invalid], createDefaultSettings())
    expect(results[0]).toMatchObject({ latencyMs: -1, error: expect.any(String) })
    expect(testRealDelay).not.toHaveBeenCalled()
  })
})
