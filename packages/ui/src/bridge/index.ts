import type { PrismBridge } from '@prismflow/core'
import { createBrowserMockBridge } from './mockBridge'
import { createCapacitorBridge } from './capacitorBridge'

declare global {
  interface Window {
    prismBridge?: PrismBridge
  }
}

let mock: PrismBridge | undefined
let capacitor: PrismBridge | undefined

export function getPrismBridge(): PrismBridge {
  if (window.prismBridge) return window.prismBridge
  const plugin = window.Capacitor?.Plugins?.ProxyBridge
  return plugin ? (capacitor ??= createCapacitorBridge(plugin)) : (mock ??= createBrowserMockBridge())
}
