import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { emptyTraffic } from '../model'
import { createTelemetryStore, PrismTelemetryContext, usePrismLogs, usePrismTraffic } from '../telemetryStore'

const tick = (n: number) => ({ ...emptyTraffic, downBps: n })
const log = (n: number) => ({ timestamp: n, level: 'warn' as const, message: 'example' })

it('keeps independent bounded snapshots, stable reads and removable subscriptions', () => {
  const store = createTelemetryStore()
  const traffic = vi.fn()
  const logs = vi.fn()
  const stopTraffic = store.subscribeTraffic(traffic)
  const stopLogs = store.subscribeLogs(logs)
  const initial = store.getTraffic()
  for (let i = 0; i <= 500; i++) store.pushLog(log(i))
  expect(store.getTraffic()).toBe(initial)
  expect(traffic).not.toHaveBeenCalled()
  expect(store.getLogs()).toHaveLength(500)
  expect(store.getLogs()[0]).toEqual(log(1))
  const previousLogs = store.getLogs()
  for (let i = 0; i <= 60; i++) store.pushTraffic(tick(i))
  expect(store.getLogs()).toBe(previousLogs)
  expect(logs).toHaveBeenCalledTimes(501)
  expect(store.getTraffic().history).toHaveLength(60)
  expect(store.getTraffic().history[0]).toEqual(tick(1))
  expect(store.getTraffic().traffic).toEqual(tick(60))
  expect(initial.history).toHaveLength(0)
  stopTraffic()
  stopLogs()
  store.clearLogs()
  store.resetTraffic()
  expect(store.getTraffic()).toEqual(initial)
  expect(store.getLogs()).toEqual([])
  expect(traffic).toHaveBeenCalledTimes(61)
  expect(logs).toHaveBeenCalledTimes(501)
})

it('hydrates bounded snapshots, including SSR consumers with and without a provider', () => {
  function Reader() {
    const { history, traffic } = usePrismTraffic()
    const { logs } = usePrismLogs()
    return <span>{[history.length, traffic.downBps, logs.length].join('/')}</span>
  }
  const store = createTelemetryStore()
  store.hydrate({ history: Array.from({ length: 70 }, (_, i) => tick(i)), logs: Array.from({ length: 600 }, (_, i) => log(i)) })
  expect(renderToStaticMarkup(<PrismTelemetryContext.Provider value={store}><Reader /></PrismTelemetryContext.Provider>))
    .toContain('60/69/500')
  expect(renderToStaticMarkup(<Reader />)).toContain('0/0/0')
  store.hydrate({ history: [], logs: [] })
  expect(store.getTraffic().traffic).toBe(emptyTraffic)
  expect(store.getLogs()).toEqual([])
})
