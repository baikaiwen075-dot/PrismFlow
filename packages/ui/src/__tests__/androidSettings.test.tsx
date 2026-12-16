import { createInitialState, type AppSettings } from '@prismflow/core'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { exportBackup, mergeRestoredState, parseBackup } from '../backup'
import * as ui from '../components/ui'
import { translate } from '../i18n'
import { PrismContext, usePrismController } from '../usePrism'
import { RulesView } from '../views/RulesView'
import { SettingsView } from '../views/SettingsView'

vi.mock('../bridge', () => ({ getPrismBridge: () => ({}) }))
afterEach(() => { vi.restoreAllMocks() })

function renderAndroid(view: ReactNode, settings: Partial<AppSettings>, busy = false) {
  const changeSettings = vi.fn(async () => true)
  function Wrapper() {
    const prism = usePrismController()
    const state = { ...prism.state, settings: { ...prism.state.settings, ...settings } }
    return <PrismContext.Provider value={{ ...prism, state, platform: 'android', busy, changeSettings,
      t: translate(state.settings.language) }}>{view}</PrismContext.Provider>
  }
  return { html: renderToStaticMarkup(<Wrapper />), changeSettings }
}

describe('Android network controls', () => {
  it.each([
    ['zh-CN', '阻断代理 QUIC (HTTP/3)', undefined, false],
    ['en-US', 'Block proxied QUIC (HTTP/3)', false, true],
  ] as const)('renders the proxied QUIC switch in %s', (language, label, blockQuic, busy) => {
    const switches = vi.spyOn(ui, 'Switch')
    const { html, changeSettings } = renderAndroid(<RulesView />, { language, blockQuic }, busy)
    expect(html).toContain(label)
    const toggle = switches.mock.calls.find(([props]) => props.label === label)?.[0]
    expect(toggle).toMatchObject({ checked: blockQuic !== false, disabled: busy })
    if (!busy) {
      toggle?.onChange(false)
      expect(changeSettings).toHaveBeenCalledWith({ blockQuic: false })
    }
  })

  it.each([[undefined, 1400], [1500, 1500], [9000, 9000]] as const)(
    'renders the Android MTU when configured as %s', (androidTunMtu, expected) => {
      const { html } = renderAndroid(<SettingsView />, { androidTunMtu, language: 'en-US' })
      expect(html).toMatch(new RegExp('Android TUN MTU</span><input[^>]*value="' + expected + '"'))
      expect(html).toContain('1400 is recommended on 5G cellular')
    },
  )
})

describe('per-app proxy restore', () => {
  function withPolicy(mode: AppSettings['perAppProxy']['mode'], packages: string[]) {
    const state = createInitialState()
    state.settings.perAppProxy = { mode, packages }
    return state
  }

  it.each(['exclude', 'include', 'all'] as const)('keeps a local Android %s list when restoring defaults', (mode) => {
    const current = withPolicy(mode, ['com.example.local'])
    const incoming = createInitialState()
    incoming.settings.mixedPort = 12345
    const merged = mergeRestoredState(current, incoming, 'android')
    expect(merged.settings.mixedPort).toBe(12345)
    expect(merged.settings.perAppProxy).toEqual(current.settings.perAppProxy)
    expect(merged.settings.perAppProxy.packages).not.toBe(current.settings.perAppProxy.packages)
    expect(incoming.settings.perAppProxy).toEqual({ mode: 'all', packages: [] })
  })

  it.each(['exclude', 'include'] as const)('respects %s mode even with an empty list on Android', (mode) => {
    const configured = withPolicy(mode, [])
    const defaults = createInitialState()
    expect(mergeRestoredState(configured, defaults, 'android').settings.perAppProxy).toEqual(configured.settings.perAppProxy)
    expect(mergeRestoredState(withPolicy('all', ['com.example.local']), configured, 'android')).toBe(configured)
  })

  it.each(['exclude', 'include', 'all'] as const)('applies an explicit incoming %s list on Android', (mode) => {
    const current = withPolicy('exclude', ['com.example.local'])
    const incoming = withPolicy(mode, ['com.example.remote'])
    expect(mergeRestoredState(current, incoming, 'android')).toBe(incoming)
  })

  it('leaves matching defaults untouched on Android', () => {
    const incoming = createInitialState()
    expect(mergeRestoredState(createInitialState(), incoming, 'android')).toBe(incoming)
  })

  it.each(['windows', 'browser', undefined] as const)('keeps incoming defaults on %s', (platform) => {
    const current = withPolicy('exclude', ['com.example.local'])
    const incoming = createInitialState()
    expect(mergeRestoredState(current, incoming, platform)).toBe(incoming)
  })

  it('round-trips Android apps through a full Windows backup', () => {
    const android = withPolicy('include', ['com.example.app'])
    const windows = mergeRestoredState(createInitialState(), android, 'windows')
    expect(windows).toBe(android)
    const incoming = parseBackup(JSON.stringify(exportBackup(windows, false)))
    expect(mergeRestoredState(createInitialState(), incoming, 'android').settings.perAppProxy)
      .toEqual(android.settings.perAppProxy)
  })
})

describe('network settings backups', () => {
  it.each([true, false])('retains QUIC opt-out and explicit MTU with sanitized=%s', (sanitized) => {
    const state = createInitialState()
    state.settings.blockQuic = false
    state.settings.androidTunMtu = 1500
    const restored = parseBackup(JSON.stringify(exportBackup(state, sanitized)))
    expect(restored.settings).toMatchObject({ blockQuic: false, androidTunMtu: 1500 })
  })

  it('accepts legacy settings without blockQuic and migrates the old Android MTU', () => {
    const state = createInitialState()
    state.routingPresetVersion = 1
    state.settings.androidTunMtu = 1500
    delete state.settings.blockQuic
    const restored = parseBackup(JSON.stringify(state))
    expect(restored.settings).toMatchObject({ blockQuic: true, androidTunMtu: 1400 })
    expect(exportBackup(state, true).settings.blockQuic).toBe(true)
  })
})
