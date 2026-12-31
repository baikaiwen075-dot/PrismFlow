import { createInitialState, parseProxyUris, proxyOutboundTag, type CoreStatus, type PersistedState, type PrismBridge } from '@prismflow/core'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { getPrismBridge } from '../bridge'
import { emptyTraffic } from '../model'
import { runProbeBatch } from '../probeBatch'
import { PrismContext, sameCoreStatus, usePrismController } from '../usePrism'
import { NodesView } from '../views/NodesView'

vi.mock('../bridge', () => ({ getPrismBridge: vi.fn() }))
vi.mock('react', async (importOriginal) => ({ ...await importOriginal<typeof React>() }))
afterEach(() => { vi.restoreAllMocks() })

async function setup(count = 2, platform: 'browser' | 'android' = 'browser') {
  const state = createInitialState()
  const example = parseProxyUris('socks://example.com:1080#Example', state.groups[0].id).nodes[0]
  state.nodes = Array.from({ length: count }, (_, i) => ({ ...example, id: 'n' + i, port: 1080 + i }))
  state.settings.routingMode = 'rule'
  state.settings.systemProxyMode = 'clear'
  const status: CoreStatus = platform === 'android'
    ? { running: false }
    : { running: true, nodeId: 'n0', startedAt: 1, coreVersion: '1.14.0' }
  const bridge = {
    loadState: async () => state,
    getCoreStatus: async () => ({ ...status }),
    getPlatformInfo: async () => ({ platform }),
    getCoreVersion: vi.fn(async () => '1.14.12'),
    startProxy: vi.fn<PrismBridge['startProxy']>(async () => {}),
    saveState: vi.fn(async (_state: PersistedState) => {}),
    selectNode: vi.fn(async (id: string) => { status.nodeId = id; return true }),
    setRoutingMode: vi.fn(async () => true),
    setSystemProxy: vi.fn(async () => {}),
    stopProxy: vi.fn(async () => { status.running = false }),
    restartProxy: vi.fn<PrismBridge['restartProxy']>(async () => {}),
    testRealDelay: vi.fn<PrismBridge['testRealDelay']>(),
    testDownloadSpeed: vi.fn<PrismBridge['testDownloadSpeed']>(),
  } satisfies Partial<PrismBridge>
  vi.mocked(getPrismBridge).mockReturnValue(bridge as unknown as PrismBridge)
  if (platform === 'android') {
    // Static rendering cannot re-render after initialize() sets the native platform.
    const useState = React.useState
    const info = await bridge.getPlatformInfo()
    vi.spyOn(React, 'useState').mockImplementation((initial?: unknown) =>
      useState(initial && typeof initial === 'object' && 'platform' in initial ? info : initial))
  }
  let controller!: ReturnType<typeof usePrismController>
  function Capture() {
    controller = usePrismController()
    return <PrismContext.Provider value={{ ...controller, state }}><NodesView isActiveView={false} /></PrismContext.Provider>
  }
  expect(renderToStaticMarkup(<Capture />)).toBe('')
  await controller.initialize()
  return { controller, state, bridge }
}

it('queries the Android core when status omits its version and starts a modern TUN session', async () => {
  const { controller, state, bridge } = await setup(1, 'android')
  expect(controller.platform).toBe('android')
  expect(await controller.connect(state.nodes[0])).toBe(true)
  expect(bridge.getCoreVersion).toHaveBeenCalledTimes(1)
  expect(bridge.startProxy).toHaveBeenCalledTimes(1)
  const config = JSON.parse(bridge.startProxy.mock.calls[0][1])
  expect(config.route.default_domain_resolver).toMatchObject({ server: 'dns-direct' })
  expect(config.dns.servers).toContainEqual({ type: 'local', tag: 'dns-local' })
  expect(config.inbounds).toContainEqual(expect.objectContaining({ type: 'tun', auto_route: true }))
})

it('persists sixty instant progress events and the repeated result array exactly once', async () => {
  const { controller, state, bridge } = await setup(60)
  bridge.testRealDelay.mockImplementation(async (nodes, _settings, onProgress) => nodes.map(({ id }, i) => {
    const result = { nodeId: id, kind: 'realDelay' as const, latencyMs: i }
    onProgress?.({ result, kind: result.kind, completed: i + 1, total: nodes.length })
    return { ...result }
  }))
  await runProbeBatch(controller, 'realDelay', state.nodes, state.settings, () => true, vi.fn())
  expect(bridge.saveState).toHaveBeenCalledTimes(1)
  expect(bridge.saveState.mock.calls[0][0].nodes.map((node) => node.metrics?.realDelayMs))
    .toEqual(Array.from({ length: 60 }, (_, i) => i))
})

it('flushes after five seconds and preserves unsaved progress when testing fails', async () => {
  const { controller, state, bridge } = await setup(4)
  let now = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  bridge.testDownloadSpeed.mockImplementation(async (nodes, _settings, onProgress) => {
    nodes.forEach(({ id }, i) => {
      now = [100, 4999, 5000, 5999][i]
      const result = { nodeId: id, kind: 'speed' as const, bytesPerSecond: 1_000_000 }
      onProgress?.({ result, kind: result.kind, completed: i + 1, total: nodes.length })
    })
    throw new Error('test interrupted')
  })
  await expect(runProbeBatch(controller, 'speed', state.nodes, state.settings, () => true, vi.fn())).rejects.toThrow('interrupted')
  expect(bridge.saveState).toHaveBeenCalledTimes(2)
  const [first, last] = bridge.saveState.mock.calls.map(([saved]) => saved.nodes)
  expect(first[3].metrics?.speedMbps).toBeUndefined()
  expect(last[3].metrics?.speedMbps).toBe(8)
  expect(last[0]).toBe(first[0])
})

it('keeps unflushed progress when a tray push replaces state during the batch', async () => {
  const { controller, state, bridge } = await setup()
  bridge.testRealDelay.mockImplementation(async (_nodes, _settings, onProgress) => {
    const result = { nodeId: 'n0', kind: 'realDelay' as const, latencyMs: 10 }
    onProgress?.({ result, kind: result.kind, completed: 1, total: 2 })
    controller.commitLocal(() => ({ ...state, settings: { ...state.settings, routingMode: 'global' } }))
    return [result]
  })
  await runProbeBatch(controller, 'realDelay', state.nodes, state.settings, () => true, vi.fn())
  expect(bridge.saveState).toHaveBeenCalledTimes(1)
  const [saved] = bridge.saveState.mock.calls[0]
  expect(saved.nodes[0].metrics?.realDelayMs).toBe(10)
  expect(saved.settings.routingMode).toBe('global')
})

it('handles a final-only result without replacing edited nodes', async () => {
  const { controller, state, bridge } = await setup()
  bridge.testRealDelay.mockImplementation(async (nodes) => {
    controller.commitLocal((s) => ({ ...s, nodes: s.nodes.map((n) => n.id === 'n1' ? { ...n, updatedAt: n.updatedAt + 1 } : n) }))
    return nodes.map((n) => ({ nodeId: n.id, kind: 'realDelay', latencyMs: 42 }))
  })
  await runProbeBatch(controller, 'realDelay', state.nodes, state.settings, () => true, vi.fn())
  const [tested, edited] = bridge.saveState.mock.calls[0][0].nodes
  expect(tested.metrics?.realDelayMs).toBe(42)
  expect(edited.metrics?.realDelayMs).toBeUndefined()
})

it('switches nodes and mode without losing traffic or restarting for a proxy-only change', async () => {
  const { controller, state, bridge } = await setup()
  controller.telemetry.pushTraffic({ ...emptyTraffic, downBps: 50 })
  expect(await controller.connect(state.nodes[1])).toBe(true)
  expect(bridge.selectNode).toHaveBeenCalledWith('n1', proxyOutboundTag('n1'))
  expect(bridge.saveState.mock.calls[0][0].activeNodeId).toBe('n1')
  expect(await controller.changeSettings({ systemProxyMode: 'set' })).toBe(true)
  expect(bridge.setSystemProxy).toHaveBeenCalledWith('set', '127.0.0.1', state.settings.mixedPort)
  expect(await controller.changeSettings({ routingMode: 'global', systemProxyMode: 'clear' })).toBe(true)
  expect(bridge.setRoutingMode).toHaveBeenCalledWith('global')
  expect(bridge.setSystemProxy).toHaveBeenLastCalledWith('clear', '127.0.0.1', state.settings.mixedPort)
  expect(bridge.restartProxy).not.toHaveBeenCalled()
  expect(controller.telemetry.getTraffic().traffic.downBps).toBe(50)
  await controller.toggle()
  expect(controller.telemetry.getTraffic().history).toEqual([])
})

it('falls back to a full selector config after rejection, unsupported mode or a port change', async () => {
  const { controller, state, bridge } = await setup()
  controller.telemetry.pushTraffic({ ...emptyTraffic, downBps: 50 })
  bridge.selectNode.mockRejectedValueOnce(new Error('unsupported'))
  expect(await controller.connect(state.nodes[1])).toBe(true)
  expect(controller.telemetry.getTraffic().history).toEqual([])
  expect(JSON.parse(bridge.restartProxy.mock.calls[0][1]).outbounds[0]).toMatchObject({ type: 'selector', tag: 'proxy' })
  bridge.setRoutingMode.mockResolvedValueOnce(false)
  expect(await controller.changeSettings({ routingMode: 'global' })).toBe(true)
  expect(await controller.changeSettings({ routingMode: 'direct', mixedPort: state.settings.mixedPort + 1 })).toBe(true)
  expect(bridge.setRoutingMode).toHaveBeenCalledTimes(1)
  expect(bridge.restartProxy).toHaveBeenCalledTimes(3)
})

it('distinguishes changes to each status field while ignoring new object identities', () => {
  const status = { running: true }
  expect(sameCoreStatus(status, { ...status })).toBe(true)
  for (const change of [{ running: false }, { connecting: true }, { nodeId: 'n0' }, { coreVersion: '1.14' },
    { startedAt: 2 }, { error: 'example' }]) {
    expect(sameCoreStatus(status, { ...status, ...change })).toBe(false)
  }
})
