import { createContext, useContext, useSyncExternalStore } from 'react'
import type { LogEntry, TrafficTick } from '@prismflow/core'
import { emptyTraffic } from './model'

function channel<T>(initial: T) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    publish(next: T) {
      snapshot = next
      listeners.forEach((notify) => notify())
    },
  }
}

export function createTelemetryStore() {
  const traffic = channel({ history: [] as TrafficTick[], traffic: emptyTraffic })
  const logs = channel<LogEntry[]>([])
  return {
    subscribeTraffic: traffic.subscribe,
    getTraffic: traffic.getSnapshot,
    subscribeLogs: logs.subscribe,
    getLogs: logs.getSnapshot,
    pushTraffic(tick: TrafficTick) {
      traffic.publish({ history: [...traffic.getSnapshot().history.slice(-59), tick], traffic: tick })
    },
    resetTraffic() {
      if (traffic.getSnapshot().history.length) traffic.publish({ history: [], traffic: emptyTraffic })
    },
    pushLog(entry: LogEntry) {
      logs.publish([...logs.getSnapshot().slice(-499), entry])
    },
    clearLogs() {
      if (logs.getSnapshot().length) logs.publish([])
    },
    hydrate(snapshot: { history: TrafficTick[]; logs: LogEntry[] }) {
      const history = snapshot.history.slice(-60)
      traffic.publish({ history, traffic: history[history.length - 1] ?? emptyTraffic })
      logs.publish(snapshot.logs.slice(-500))
    },
  }
}

export const PrismTelemetryContext = createContext(createTelemetryStore())

export function usePrismTraffic() {
  const store = useContext(PrismTelemetryContext)
  return useSyncExternalStore(store.subscribeTraffic, store.getTraffic, store.getTraffic)
}

export function usePrismLogs() {
  const store = useContext(PrismTelemetryContext)
  const logs = useSyncExternalStore(store.subscribeLogs, store.getLogs, store.getLogs)
  return { logs, clearLogs: store.clearLogs }
}
