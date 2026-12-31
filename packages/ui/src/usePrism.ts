import { createInitialState, filterNodes, MANUAL_GROUP_ID, normalizePersistedState,
  serializeProxyUri, type AppSettings, type CoreStatus, type PersistedState,
  type PlatformInfo, type ProxyNode, type RoutingRule, type ScenarioRule, type SubscriptionGroup, type UpdateProgressEvent } from '@prismflow/core'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { mergeRestoredState } from './backup'
import { getPrismBridge } from './bridge'
import { type Message, translate } from './i18n'
import { id } from './model'
import { createTelemetryStore } from './telemetryStore'

export class UiError extends Error {
  constructor(readonly key: Message) { super(key) }
}

const coreSettingKeys = [
  'mixedPort', 'clashApiPort', 'allowLan', 'routingMode', 'bypassLan', 'bypassChina', 'blockAds',
  'blockWebRtcStun', 'blockQuic', 'ruleSetSource', 'ruleSetUpdateInterval', 'ruleSetMirrorPrefix', 'ruleSetUrlTestInterval',
  'chinaRuleSetUrls', 'adRuleSetUrls', 'tunEnabled', 'tunStack', 'tunMtu', 'androidTunMtu', 'ipv6Enabled',
  'hysteria2DefaultUpMbps', 'hysteria2DefaultDownMbps', 'dnsRemote', 'dnsDirect', 'fakeIpEnabled', 'perAppProxy',
] as const satisfies readonly (keyof AppSettings)[]

function clearRemovedTargets(state: PersistedState, nodeIds: ReadonlySet<string>, groupId?: string): PersistedState {
  const removedNode = (targetId?: string) => targetId !== undefined && nodeIds.has(targetId)
  const removedGroup = (targetId?: string) => groupId !== undefined && targetId === groupId
  return {
    ...state,
    scenarios: state.scenarios?.map((scenario) => {
      const { target } = scenario
      return (target.type === 'node' && removedNode(target.nodeId)) || (target.type === 'group' && removedGroup(target.groupId))
        ? { ...scenario, target: { type: 'proxy' } } : scenario
    }),
    rules: state.rules.map((rule) => (removedNode(rule.targetNodeId) || removedGroup(rule.targetGroupId))
      ? { ...rule, targetNodeId: undefined, targetGroupId: undefined } : rule),
  }
}

function usesTargets(state: PersistedState, nodeIds: ReadonlySet<string>, groupIds: ReadonlySet<string>): boolean {
  if (state.settings.routingMode !== 'rule') return false
  if (state.scenarios?.some(({ enabled, target }) => enabled && (
    (target.type === 'node' && nodeIds.has(target.nodeId))
    || (target.type === 'group' && groupIds.has(target.groupId))
  ))) return true
  return state.rules.some(({ enabled, action, targetNodeId, targetGroupId }) => enabled && action === 'proxy' && (
    (targetNodeId !== undefined && nodeIds.has(targetNodeId))
    || (targetGroupId !== undefined && groupIds.has(targetGroupId))
  ))
}

export function sameCoreStatus(a: CoreStatus, b: CoreStatus): boolean {
  return a.running === b.running && a.connecting === b.connecting && a.nodeId === b.nodeId
    && a.coreVersion === b.coreVersion && a.startedAt === b.startedAt && a.error === b.error
}

export function usePrismController() {
  const [bridge] = useState(getPrismBridge)
  const [state, setState] = useState(createInitialState)
  const stateRef = useRef(state)
  const [platform, setPlatform] = useState<PlatformInfo>({ platform: 'browser' })
  const statusRef = useRef<CoreStatus>({ running: false })
  const [status, setStatus] = useState(statusRef.current)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [telemetryStore] = useState(() => createTelemetryStore())
  const [notice, setNotice] = useState<{ key: Message; detail?: string; error?: boolean }>()
  const pendingSaves = useRef<Promise<void>>(Promise.resolve())
  const operationQueue = useRef<Promise<void>>(Promise.resolve())
  const operation = useRef(false)
  const [updating, setUpdating] = useState<string[]>([])
  const [updateWorking, setUpdateWorking] = useState(false)
  const [appUpdateProgress, setAppUpdateProgress] = useState<UpdateProgressEvent>()
  const [coreUpdateProgress, setCoreUpdateProgress] = useState<UpdateProgressEvent>()
  const subscriptions = useRef(new Set<string>())
  const autoAttempts = useRef(new Map<string, number>())
  const t = useMemo(() => translate(state.settings.language), [state.settings.language])

  const report = useCallback((error: unknown) => {
    if (error instanceof UiError) {
      setNotice({ key: error.key, error: true })
      return
    }
    const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    const clean = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim()
    const portMatch = /PORT_IN_USE:(\d+)/.exec(clean)
    if (portMatch) {
      setNotice({ key: 'portInUse', detail: portMatch[1], error: true })
      return
    }
    if (/Only one usage of each socket address|address already in use|EADDRINUSE/i.test(clean)) {
      setNotice({ key: 'portInUse', detail: String(stateRef.current.settings.mixedPort), error: true })
      return
    }
    if (clean.includes('CORE_MISSING') || /\bENOENT\b/.test(clean)) {
      setNotice({ key: 'coreMissing', error: true })
      return
    }
    if (/administrator/i.test(clean)) {
      setNotice({ key: 'adminRequired', error: true })
      return
    }
    setNotice({ key: 'failed', detail: clean ? clean.slice(0, 120) : undefined, error: true })
  }, [])

  const receiveStatus = useCallback((next: CoreStatus) => {
    const previous = statusRef.current
    if (sameCoreStatus(previous, next)) return
    if (previous.running && (!next.running || next.startedAt !== previous.startedAt)) telemetryStore.resetTraffic()
    statusRef.current = next
    setStatus(next)
  }, [telemetryStore])

  const refreshStatus = useCallback(async () => {
    const previous = statusRef.current
    const next = await bridge.getCoreStatus()
    // A newer push can arrive while the request is in flight.
    if (statusRef.current === previous) receiveStatus(next)
  }, [bridge, receiveStatus])

  const initialize = useCallback(async () => {
    setLoadError(false)
    try {
      const [persisted, info] = await Promise.all([bridge.loadState(), bridge.getPlatformInfo(), refreshStatus()])
      const normalized = normalizePersistedState(persisted)
      stateRef.current = normalized
      setState(normalized)
      setPlatform(info)
      setReady(true)
    } catch { setLoadError(true) }
  }, [bridge, refreshStatus])

  useEffect(() => { void initialize() }, [initialize])
  useEffect(() => {
    if (!ready || !bridge.getTelemetrySnapshot) return
    let active = true
    void bridge.getTelemetrySnapshot().then((snapshot) => {
      if (active) telemetryStore.hydrate(snapshot)
    }).catch(() => {})
    return () => { active = false }
  }, [bridge, ready, telemetryStore])

  useEffect(() => {
    const offTraffic = bridge.onTraffic(telemetryStore.pushTraffic)
    const offLogs = bridge.onLog(telemetryStore.pushLog)
    const offStatus = bridge.onStatusChange?.(receiveStatus)
    const offState = bridge.onStateChange?.((next) => {
      stateRef.current = normalizePersistedState(next)
      setState(stateRef.current)
    })
    const offUpdate = bridge.onUpdateProgress?.((event) => {
      if (event.target === 'app') setAppUpdateProgress(event)
      else if (event.target === 'core') setCoreUpdateProgress(event)
    })
    const poll = bridge.onStatusChange ? undefined : window.setInterval(() => {
      if (!operation.current) void refreshStatus().catch(() => {})
    }, 2500)
    return () => {
      offTraffic()
      offLogs()
      offUpdate?.()
      offStatus?.()
      offState?.()
      if (poll !== undefined) window.clearInterval(poll)
    }
  }, [bridge, receiveStatus, refreshStatus, telemetryStore])

  useEffect(() => {
    const { theme } = state.settings
    document.documentElement.dataset.theme = theme
    const darkScheme = theme === 'system' ? window.matchMedia('(prefers-color-scheme: dark)') : undefined
    const meta = document.querySelector('meta[name="theme-color"]')
    const updateThemeColor = () => {
      meta?.setAttribute('content', theme === 'dark' || darkScheme?.matches ? '#141519' : '#FFFFFF')
    }
    updateThemeColor()
    darkScheme?.addEventListener('change', updateThemeColor)
    if (ready) void bridge.syncNativeTheme?.(theme).catch(() => {})
    return () => darkScheme?.removeEventListener('change', updateThemeColor)
  }, [bridge, ready, state.settings.theme])

  useEffect(() => {
    document.documentElement.lang = state.settings.language
  }, [state.settings.language])

  useEffect(() => {
    if (!notice || notice.error) return
    const timeout = window.setTimeout(() => setNotice(undefined), 4000)
    return () => window.clearTimeout(timeout)
  }, [notice])

  const commitLocal = useCallback((change: (current: PersistedState) => PersistedState) => {
    const next = change(stateRef.current)
    if (next === stateRef.current) return false
    stateRef.current = next
    setState(next)
    return true
  }, [])

  const persistState = useCallback(() => {
    const next = stateRef.current
    pendingSaves.current = pendingSaves.current.then(() => bridge.saveState(next)).catch(() => {
      setNotice({ key: 'saveFailed', error: true })
    })
    return pendingSaves.current
  }, [bridge])

  const commit = useCallback((change: (current: PersistedState) => PersistedState) => {
    if (commitLocal(change)) void persistState()
  }, [commitLocal, persistState])

  const run = useCallback(async (work: () => Promise<void>): Promise<boolean> => {
    if (operation.current) return false
    operation.current = true
    setBusy(true)
    let release!: () => void
    const previous = operationQueue.current
    const currentOp = new Promise<void>((resolve) => { release = resolve })
    operationQueue.current = previous.then(() => currentOp)
    try { await previous; await work(); return true }
    catch (error) { report(error); return false }
    finally {
      await refreshStatus().catch(() => {})
      operation.current = false
      setBusy(false)
      release()
    }
  }, [refreshStatus, report])

  const runSerialized = useCallback((work: () => Promise<void>): Promise<boolean> => {
    const task = operationQueue.current.then(async () => {
      operation.current = true
      setBusy(true)
      try { await work(); return true }
      catch (error) { report(error); return false }
      finally {
        await refreshStatus().catch(() => {})
        operation.current = false
        setBusy(false)
      }
    })
    operationQueue.current = task.then(() => undefined, () => undefined)
    return task
  }, [refreshStatus, report])

  const configure = useCallback(async (node: ProxyNode, current: PersistedState) => {
    const { settings, rules, nodes, groups, scenarios } = current
    const native = platform.platform === 'browser' ? undefined : platform.platform
    const detectedVersion = (native === 'windows' || native === 'android') && !statusRef.current.coreVersion
      ? await bridge.getCoreVersion().catch(() => statusRef.current.coreVersion ?? null)
      : statusRef.current.coreVersion
    const version = /\b(?:v)?(\d+)\.(\d+)/.exec(detectedVersion ?? statusRef.current.coreVersion ?? '')
    const modern = version && (Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 13))
    const runtimeSettings = native === 'android' ? { ...settings, tunEnabled: true } : settings
    const { buildSingBoxConfig } = await import('@prismflow/core/singbox')
    const config = JSON.stringify(buildSingBoxConfig({ node, settings: runtimeSettings, rules, nodes, groups, scenarios, platform: native,
      schema: modern ? 'modern' : '1.11', hotSwitch: true, clashApiSecret: id() + id() }))
    if (statusRef.current.running) await bridge.restartProxy(node.id, config, settings)
    else await bridge.startProxy(node.id, config, settings)
  }, [bridge, platform.platform])

  const connect = useCallback((node: ProxyNode) => run(async () => {
    const current = stateRef.current
    if (!current.nodes.some(({ id }) => id === node.id)) return
    let switched = false
    if (statusRef.current.running && bridge.selectNode) {
      try {
        const { proxyOutboundTag } = await import('@prismflow/core/singbox')
        switched = await bridge.selectNode(node.id, proxyOutboundTag(node.id))
      } catch { /* An older bridge may reject the method. Restart below. */ }
    }
    if (switched) {
      receiveStatus({ ...statusRef.current, connecting: false, nodeId: node.id })
    } else {
      receiveStatus({ ...statusRef.current, connecting: true, nodeId: node.id })
      telemetryStore.resetTraffic()
      await configure(node, current)
    }
    if (!stateRef.current.nodes.some(({ id }) => id === node.id)) {
      await bridge.stopProxy()
      return
    }
    commit((latest) => latest.nodes.some(({ id }) => id === node.id) ? { ...latest, activeNodeId: node.id } : latest)
  }), [bridge, commit, configure, receiveStatus, run, telemetryStore])

  const changeSettings = async (patch: Partial<AppSettings>) => {
    const current = stateRef.current
    const settings = { ...current.settings, ...patch }
    const changed = (key: keyof AppSettings) => JSON.stringify(settings[key]) !== JSON.stringify(current.settings[key])
    const changedKeys = (Object.keys(patch) as (keyof AppSettings)[]).filter(changed)
    if (!changedKeys.length) return true
    const coreChanges = coreSettingKeys.filter((key) => changedKeys.includes(key))
    const supportsSystemProxy = ['browser', 'windows'].includes(platform.platform)
    const proxyChanged = supportsSystemProxy && changedKeys.includes('systemProxyMode')
    const applyProxy = () => bridge.setSystemProxy(settings.systemProxyMode, '127.0.0.1', settings.mixedPort)
    if (!coreChanges.length && !proxyChanged) {
      commit((latest) => ({ ...latest, settings: { ...latest.settings, ...patch } }))
      return true
    }
    return run(async () => {
      if (coreChanges.length && platform.platform === 'windows' && !bridge.onStatusChange) await refreshStatus()
      const node = current.nodes.find(({ id }) => id === statusRef.current.nodeId)
      if (coreChanges.includes('perAppProxy') && ['browser', 'android'].includes(platform.platform)) {
        await bridge.setPerAppProxy(settings.perAppProxy)
      }
      let switched = false
      if (statusRef.current.running && coreChanges.length === 1 && coreChanges[0] === 'routingMode' && bridge.setRoutingMode) {
        try { switched = await bridge.setRoutingMode(settings.routingMode) }
        catch { /* Fall back to a complete configuration. */ }
      }
      if (node && statusRef.current.running && coreChanges.length && !switched) {
        const { mode, packages } = settings.perAppProxy
        if (platform.platform === 'android' && mode === 'include' && packages.length === 0) await bridge.stopProxy()
        else await configure(node, { ...current, settings })
        // Windows startCore applies the proxy with the new port.
        if (platform.platform === 'browser' && (proxyChanged || coreChanges.includes('mixedPort'))) await applyProxy()
      } else if (proxyChanged || (supportsSystemProxy && coreChanges.includes('mixedPort'))) {
        await applyProxy()
      }
      commit((latest) => {
        const applied = Object.fromEntries(changedKeys.filter((key) => latest.settings[key] === current.settings[key])
          .map((key) => [key, settings[key]]))
        return { ...latest, settings: { ...latest.settings, ...applied } }
      })
    })
  }

  const changeRules = (edit: (rules: RoutingRule[]) => RoutingRule[]) => run(async () => {
    const current = stateRef.current
    const rules = edit([...current.rules].sort((left, right) => left.priority - right.priority))
      .map((rule, priority) => ({ ...rule, priority }))
    const node = current.nodes.find(({ id }) => id === statusRef.current.nodeId)
    if (node && statusRef.current.running && current.settings.routingMode === 'rule') await configure(node, { ...current, rules })
    commit((latest) => ({ ...latest, rules }))
  })

  const changeScenarios = (edit: (scenarios: ScenarioRule[]) => ScenarioRule[]) => run(async () => {
    const current = stateRef.current
    const scenarios = edit([...(current.scenarios ?? [])].sort((left, right) => left.priority - right.priority))
      .map((scenario, priority) => ({ ...scenario, priority }))
    const node = current.nodes.find(({ id }) => id === statusRef.current.nodeId)
    if (node && statusRef.current.running && current.settings.routingMode === 'rule') await configure(node, { ...current, scenarios })
    commit((latest) => ({ ...latest, scenarios }))
  })

  const replaceState = (next: PersistedState) => run(async () => {
    const merged = mergeRestoredState(stateRef.current, next, platform.platform)
    if (statusRef.current.running) await bridge.stopProxy()
    if (platform.platform === 'android') await bridge.setPerAppProxy(merged.settings.perAppProxy).catch(() => {})
    telemetryStore.resetTraffic()
    commit(() => merged)
  })

  const saveNode = (node: ProxyNode) => run(async () => {
    const current = stateRef.current
    if (!current.groups.some(({ id }) => id === node.groupId)) throw new UiError('invalidNode')
    const previous = current.nodes.find(({ id }) => id === node.id)
    const nextNodes = previous
      ? current.nodes.map((item) => item.id === node.id ? node : item)
      : [...current.nodes, node]
    const nextState: PersistedState = { ...current, nodes: nextNodes }
    if (statusRef.current.running) {
      const runningNodeId = statusRef.current.nodeId
      if (runningNodeId === node.id) {
        await configure(node, nextState)
      } else {
        const affectedGroups = new Set([node.groupId, ...(previous ? [previous.groupId] : [])])
        if (usesTargets(nextState, new Set([node.id]), affectedGroups)) {
          const runningNode = nextNodes.find(({ id }) => id === runningNodeId)
          if (runningNode) await configure(runningNode, nextState)
        }
      }
    }
    commit((latest) => ({
      ...latest, nodes: latest.nodes.some(({ id }) => id === node.id)
        ? latest.nodes.map((item) => item.id === node.id ? node : item)
        : [...latest.nodes, node],
    }))
  })

  async function applyRemoval(edit: (state: PersistedState) => PersistedState) {
    const current = stateRef.current
    const next = edit(current)
    const { running, nodeId } = statusRef.current
    const node = next.nodes.find(({ id }) => id === nodeId)
    const hasExtraTargets = current.scenarios?.some(({ enabled, target }) => enabled && (target.type === 'node' || target.type === 'group'))
      || current.rules.some(({ enabled, action, targetNodeId, targetGroupId }) => enabled && action === 'proxy' && (targetNodeId || targetGroupId))
    if (running && !node && current.nodes.some(({ id }) => id === nodeId)) await bridge.stopProxy()
    if (running && node && current.settings.routingMode === 'rule' && hasExtraTargets) await configure(node, next)
    commit(edit)
  }

  const removeNodes = (keep: (nodes: ProxyNode[]) => ProxyNode[], groupId?: string) => run(() => {
    const original = stateRef.current.nodes
    const kept = new Set(keep(original).map(({ id }) => id))
    const removed = (node: ProxyNode) => !kept.has(node.id) || node.groupId === groupId
    const removing = new Set(original.filter(removed).map(({ id }) => id))
    return applyRemoval((current) => ({
      ...clearRemovedTargets(current, removing, groupId), nodes: current.nodes.filter((node) => !removed(node)),
      groups: current.groups.filter(({ id }) => id !== groupId),
      activeNodeId: current.nodes.some((node) => node.id === current.activeNodeId && removed(node)) ? null : current.activeNodeId,
    }))
  })

  const fetchSubscription = useCallback(async (group: SubscriptionGroup) => {
    if (!group.url) throw new UiError('invalidUrl')
    const regex = (value?: string) => {
      try { return value ? new RegExp(value) : undefined }
      catch { throw new UiError('invalidRegex') }
    }
    const includeRegex = regex(group.filterRegex)
    const excludeRegex = regex(group.excludeRegex)
    const response = await bridge.fetchSubscription(group.url, group.userAgent)
    const { parseSubscriptionContentAsync, parseSubscriptionUserInfo } = await import('@prismflow/core/subscription-async')
    const parsed = await parseSubscriptionContentAsync(response.body, group.id)
    if (!parsed.nodes.length) throw new UiError('noSubscriptionNodes')
    return { nodes: filterNodes(parsed.nodes, { includeRegex, excludeRegex }),
      usage: parseSubscriptionUserInfo(response.userInfoHeader), skipped: parsed.errors.length }
  }, [bridge])

  const updateSubscriptions = useCallback(async (groups: SubscriptionGroup[]) => {
    await Promise.all(groups.map(async (group) => {
      if (subscriptions.current.has(group.id)) return
      subscriptions.current.add(group.id)
      autoAttempts.current.set(group.id, Date.now())
      setUpdating([...subscriptions.current])
      try {
        const { nodes, usage, skipped } = await fetchSubscription(group)
        const applied = await runSerialized(async () => {
          const current = stateRef.current
          const liveGroup = current.groups.find((item) => item.id === group.id)
          if (!liveGroup) return
          const existing = new Map<string, ProxyNode[]>()
          for (const node of current.nodes) {
            if (node.groupId !== group.id) continue
            const key = serializeProxyUri(node)
            const matches = existing.get(key)
            if (matches) matches.push(node)
            else existing.set(key, [node])
          }
          const next = nodes.map((node) => existing.get(serializeProxyUri(node))?.shift() ?? node)
          const ids = new Set(next.map(({ id }) => id))
          const removedIds = new Set(current.nodes
            .filter((node) => node.groupId === group.id && !ids.has(node.id))
            .map(({ id }) => id))
          const nextNodes = [...current.nodes.filter(({ groupId }) => groupId !== group.id), ...next]
          const nextState: PersistedState = {
            ...clearRemovedTargets(current, removedIds),
            nodes: nextNodes,
            activeNodeId: current.activeNodeId && removedIds.has(current.activeNodeId) ? null : current.activeNodeId,
            groups: current.groups.map((item) => item.id === group.id ? { ...liveGroup, usage, lastUpdatedAt: Date.now() } : item),
          }
          if (statusRef.current.running) {
            const runningNodeId = statusRef.current.nodeId
            if (runningNodeId && removedIds.has(runningNodeId)) {
              await bridge.stopProxy()
            } else if (runningNodeId && usesTargets(current, removedIds, new Set([group.id]))) {
              const runningNode = nextNodes.find(({ id }) => id === runningNodeId)
              if (runningNode) await configure(runningNode, nextState)
            }
          }
          commit((latest) => {
            const targetGroup = latest.groups.find((item) => item.id === group.id)
            if (!targetGroup) return latest
            const mergedNodes = [...latest.nodes.filter(({ groupId }) => groupId !== group.id), ...next]
            const mergedNodeIds = new Set(mergedNodes.map(({ id }) => id))
            return {
              ...clearRemovedTargets(latest, removedIds),
              nodes: mergedNodes,
              activeNodeId: latest.activeNodeId && mergedNodeIds.has(latest.activeNodeId) ? latest.activeNodeId : null,
              groups: latest.groups.map((item) => item.id === group.id ? { ...targetGroup, usage, lastUpdatedAt: Date.now() } : item),
            }
          })
        })
        if (applied && skipped) setNotice({ key: 'skipped', detail: String(skipped) })
      } catch (error) { report(error) }
      finally {
        subscriptions.current.delete(group.id)
        setUpdating([...subscriptions.current])
      }
    }))
  }, [bridge, commit, configure, fetchSubscription, report, runSerialized])

  useEffect(() => {
    if (!ready) return
    const updateDue = () => {
      const now = Date.now()
      const due = stateRef.current.groups.filter((group) => group.enabled && group.url && group.autoUpdateIntervalHours > 0
        && now - Math.max(group.lastUpdatedAt ?? 0, autoAttempts.current.get(group.id) ?? 0) >= group.autoUpdateIntervalHours * 3600000)
      if (due.length) void updateSubscriptions(due)
    }
    const timer = window.setInterval(updateDue, 60000)
    return () => window.clearInterval(timer)
  }, [ready, updateSubscriptions])

  const saveGroups = useCallback((edit: (groups: SubscriptionGroup[]) => SubscriptionGroup[]) => {
    commit((current) => ({ ...current, groups: edit(current.groups) }))
  }, [commit])

  const moveNodesToGroup = useCallback((nodeIds: Set<string>, targetGroupId: string) => {
    if (!nodeIds.size) return
    const current = stateRef.current
    if (!current.groups.some((item) => item.id === targetGroupId)) return
    const affectedGroups = new Set<string>([targetGroupId])
    for (const node of current.nodes) {
      if (nodeIds.has(node.id)) affectedGroups.add(node.groupId)
    }
    const applyMove = (base: PersistedState): PersistedState => {
      if (!base.groups.some((item) => item.id === targetGroupId)) return base
      return {
        ...base,
        nodes: base.nodes.map((node) => nodeIds.has(node.id) ? { ...node, groupId: targetGroupId, updatedAt: Date.now() } : node),
      }
    }
    if (statusRef.current.running && usesTargets(current, nodeIds, affectedGroups)) {
      void run(async () => {
        const nextState = applyMove(stateRef.current)
        const runningNode = nextState.nodes.find(({ id }) => id === statusRef.current.nodeId)
        if (runningNode) await configure(runningNode, nextState)
        commit(applyMove)
      })
      return
    }
    commit(applyMove)
  }, [commit, configure, run])

  const deleteGroup = (groupId: string, deleteContainedNodes: boolean) => {
    if (groupId === MANUAL_GROUP_ID) return Promise.resolve(false)
    if (deleteContainedNodes) return removeNodes((nodes) => nodes.filter((node) => node.groupId !== groupId), groupId)
    return run(() =>
      applyRemoval((current) => {
        const hasManual = current.groups.some((item) => item.id === MANUAL_GROUP_ID)
        const fallbackGroups = hasManual
          ? current.groups.filter((item) => item.id !== groupId)
          : [{ id: MANUAL_GROUP_ID, name: 'Manual', enabled: true, autoUpdateIntervalHours: 0, lastUpdatedAt: null }, ...current.groups.filter((item) => item.id !== groupId)]
        return {
          ...clearRemovedTargets(current, new Set(), groupId),
          groups: fallbackGroups,
          nodes: current.nodes.map((node) => node.groupId === groupId ? { ...node, groupId: MANUAL_GROUP_ID } : node),
        }
      })
    )
  }

  const active = state.nodes.find(({ id }) => id === (status.running || status.connecting ? status.nodeId : state.activeNodeId))
  return {
    bridge, state, platform: platform.platform, status, ready, loadError, initialize, t, busy, active,
    telemetry: telemetryStore, notice, setNotice, report, commitLocal, persistState,
    commit, run, connect, changeRules, changeScenarios, changeSettings, replaceState, saveNode, removeNodes, saveGroups, moveNodesToGroup, deleteGroup,
    updating, fetchSubscription, updateSubscriptions,
    updateWorking, setUpdateWorking, appUpdateProgress, coreUpdateProgress,
    toggle: async () => {
      if (statusRef.current.running || statusRef.current.connecting) return run(async () => {
        await bridge.stopProxy()
        telemetryStore.resetTraffic()
      })
      const node = active ?? state.nodes[0]
      return node ? connect(node) : false
    },
  }
}

export const PrismContext = createContext<ReturnType<typeof usePrismController> | null>(null)

export function usePrism() {
  const prism = useContext(PrismContext)
  if (!prism) throw new Error('PrismContext is missing')
  return prism
}
