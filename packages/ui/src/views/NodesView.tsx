import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  ArrowDownUp, Camera, ChevronDown, ClipboardPaste, Copy, Ellipsis, FolderInput, Gauge, ImageUp,
  ListFilter, Monitor, Pencil, Plus, QrCode, Search, Zap,
} from 'lucide-react'
import {
  deduplicateNodes, filterNodes, MANUAL_GROUP_ID, parseProxyUris,
  removeInvalidNodes, serializeProxyUri, sortNodes,
  type NodeSortKey, type ProxyNode, type ProxyProtocol,
  type SortDirection, type TestBatchProgress,
} from '@prismflow/core'
import { createDemoNodes } from '../bridge/mockBridge'
import { Button, Confirm, Empty, Modal, PageTitle, Progress } from '../components/ui'
import type { Translate } from '../i18n'
import { groupName, id, protocols } from '../model'
import { runProbeBatch } from '../probeBatch'
import { captureAndDecodeScreenQr, decodeQrFromDataUrl, decodeQrFromImageBlob, type ScreenScanResult } from '../qr/decoder'
import { usePrism } from '../usePrism'

const GroupManagerDialog = lazy(() => import('../components/GroupManagerDialog').then((m) => ({ default: m.GroupManagerDialog })))
const NodeEditor = lazy(() => import('../components/NodeEditor').then((m) => ({ default: m.NodeEditor })))
const QrScannerDialog = lazy(() => import('../components/QrScannerDialog').then((m) => ({ default: m.QrScannerDialog })))
const ShareDialog = lazy(() => import('../components/ShareDialog').then((m) => ({ default: m.ShareDialog })))

const sorts = ['name', 'protocol', 'realDelay', 'speed'] as const satisfies readonly NodeSortKey[]
type Sort = (typeof sorts)[number]
const testNames = { realDelay: 'testDelay', speed: 'testSpeed' } as const
type TestKind = keyof typeof testNames

function Latency({ value, t }: { value?: number | null; t: Translate }) {
  if (value == null) return <span className="subtle" title={t('untested')}>—</span>
  if (value < 0) return <span className="pill metric neutral">{t('timeout')}</span>
  return <span className={'pill metric ' + (value < 1000 ? 'good' : 'warning')}>{Math.round(value)} ms</span>
}

function Speed({ value, t }: { value?: number | null; t: Translate }) {
  if (value == null) return <span className="subtle" title={t('untested')}>—</span>
  if (value < 0) return <span className="pill metric neutral">{t('unavailable')}</span>
  return <span className="speed-value"><strong>{(value / 8).toFixed(2)} MB/s</strong><small>{value.toFixed(1)} Mbps</small></span>
}

const NodeRow = memo(function NodeRow({ node, selected, active, busy, t, select, connect, copy, actions }: {
  node: ProxyNode
  selected: boolean
  active: boolean
  busy: boolean
  t: Translate
  select: (id: string, enabled: boolean) => void
  connect: (node: ProxyNode) => void
  copy: (node: ProxyNode) => void
  actions: (node: ProxyNode) => void
}) {
  return <tr className={selected ? 'selected-row' : ''}>
    <td className="checkbox-cell">
      <input type="checkbox" checked={selected} aria-label={t('selected') + ' · ' + node.name}
        onChange={(event) => select(node.id, event.target.checked)} />
    </td>
    <td className="node-name"><strong>{node.name}</strong><small>{node.server}:{node.port}</small></td>
    <td className="node-protocol"><span className="protocol">{node.protocol}</span></td>
    <td className="node-metric" data-label={t('realDelay')}><Latency t={t} value={node.metrics?.realDelayMs} /></td>
    <td className="node-metric" data-label={t('speed')}><Speed t={t} value={node.metrics?.speedMbps} /></td>
    <td className="node-row-actions"><div className="toolbar">
      {active
        ? <span className="pill good">{t('active')}</span>
        : <Button className="pill-btn" disabled={busy} onClick={() => connect(node)}>{t('connect')}</Button>}
      <Button className="icon-button" title={t('copy')} aria-label={t('copy')} onClick={() => copy(node)}><Copy /></Button>
      <Button className="icon-button" title={t('actions')} aria-label={t('actions') + ' · ' + node.name}
        onClick={() => actions(node)}><Ellipsis /></Button>
    </div></td>
  </tr>
})

export function NodesView({ isActiveView = true }: { isActiveView?: boolean }) {
  const prism = usePrism()
  const { state, active, status, platform, bridge, t, busy, commit, report, setNotice, moveNodesToGroup } = prism
  const isAndroid = platform === 'android'

  const [group, setGroup] = useState('')
  const [query, setQuery] = useState('')
  const [protocol, setProtocol] = useState<ProxyProtocol | ''>('')
  const [sort, setSort] = useState<Sort>('name')
  const [direction, setDirection] = useState<SortDirection>('asc')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [editor, setEditor] = useState<{ node?: ProxyNode }>()
  const [actions, setActions] = useState<ProxyNode>()
  const [share, setShare] = useState<string>()
  const [paste, setPaste] = useState<string>()
  const [pasteError, setPasteError] = useState(false)
  const [confirm, setConfirm] = useState<{ action: () => Promise<unknown> }>()
  const [progress, setProgress] = useState<Omit<TestBatchProgress, 'kind'> & { kind: TestKind }>()
  const [stopping, setStopping] = useState(false)
  const [testing, setTesting] = useState(false)

  // QR menu & scanner state (v2rayN Image 1)
  const [qrMenuOpen, setQrMenuOpen] = useState(false)
  const [qrDialog, setQrDialog] = useState<{ hint?: string } | null>(null)
  const [qrBusy, setQrBusy] = useState(false)
  const qrMenuRef = useRef<HTMLDivElement>(null)
  const qrImageInputRef = useRef<HTMLInputElement>(null)
  const hasNativeQr = Boolean(bridge.scanNativeQr)

  // Group Manager modal state (v2rayN Image 2)
  const [groupManagerOpen, setGroupManagerOpen] = useState(false)
  const groupTabsRef = useRef<HTMLDivElement>(null)

  const batch = useRef<{ cancelled: boolean } | null>(null)
  const atomicGroup = isActiveView && state.groups.some(({ id }) => id === group) ? group : ''
  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>()
    if (isActiveView) {
      for (const { groupId } of state.nodes) counts.set(groupId, (counts.get(groupId) ?? 0) + 1)
    }
    return counts
  }, [isActiveView, state.nodes])
  const visible = useMemo(() => isActiveView ? sortNodes(filterNodes(state.nodes, {
    groupId: atomicGroup || undefined, query, protocol: protocol || undefined,
  }), sort, direction) : [], [isActiveView, state.nodes, atomicGroup, query, protocol, sort, direction])
  const chosen = useMemo(() => isActiveView && selected.size ? state.nodes.filter(({ id }) => selected.has(id)) : [],
    [isActiveView, state.nodes, selected])
  const targets = chosen.length ? chosen : visible

  useEffect(() => {
    const activeTab = groupTabsRef.current?.querySelector('.group-tab[aria-pressed="true"]')
    activeTab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [atomicGroup, isActiveView])

  function saveNode(node: ProxyNode) {
    return prism.saveNode(node)
  }

  const importText = useCallback(async (input: string) => {
    const targetGroupId = atomicGroup || state.groups[0]?.id || MANUAL_GROUP_ID
    const { parseSubscriptionContentAsync } = await import('@prismflow/core/subscription-async')
    const parsed = await parseSubscriptionContentAsync(input, targetGroupId)
    const result = parsed.format === 'unknown' ? parseProxyUris(input, targetGroupId) : parsed
    if (!result.nodes.length) return false
    commit((current) => ({ ...current, nodes: [...current.nodes, ...result.nodes] }))
    setNotice({ key: result.errors.length ? 'skipped' : 'importCount', detail: String(result.errors.length || result.nodes.length) })
    return true
  }, [atomicGroup, commit, setNotice, state.groups])

  const captureScreenQr = useCallback(async (): Promise<ScreenScanResult> => {
    if (!bridge.captureScreenQrImages) return captureAndDecodeScreenQr()
    const frames = await bridge.captureScreenQrImages()
    for (const frame of frames) {
      const data = await decodeQrFromDataUrl(frame).catch(() => null)
      if (data) return { status: 'decoded', data }
    }
    return { status: 'not_found' }
  }, [bridge])

  const scanScreenQr = useCallback(async () => {
    if (qrBusy) return
    setQrMenuOpen(false)
    setQrBusy(true)
    try {
      const result = await captureScreenQr()
      if (result.status === 'decoded') {
        if (!(await importText(result.data))) {
          setQrDialog({ hint: t('qrNoValidNodes') })
        }
        return
      }
      if (result.status === 'cancelled') return
      setQrDialog({ hint: t(result.status === 'unsupported' ? 'qrScreenUnsupported' : 'qrNotFound') })
    } catch {
      setQrDialog({ hint: t('qrNotFound') })
    } finally {
      setQrBusy(false)
    }
  }, [captureScreenQr, importText, qrBusy, t])

  async function openQrScanner() {
    if (qrBusy) return
    if (!bridge.scanNativeQr) {
      setQrMenuOpen((open) => !open)
      return
    }
    setQrBusy(true)
    try {
      const data = await bridge.scanNativeQr('camera')
      if (data?.trim() && !(await importText(data))) setNotice({ key: 'qrNoValidNodes', error: true })
    } catch {
      setNotice({ key: 'qrCameraUnsupported', error: true })
    } finally {
      setQrBusy(false)
    }
  }

  async function scanImageFile(file?: File) {
    if (!file || qrBusy) return
    const notFound = t(isAndroid ? 'qrImageNotFound' : 'qrNotFound')
    setQrMenuOpen(false)
    setQrBusy(true)
    try {
      const data = await decodeQrFromImageBlob(file)
      if (!data) {
        setQrDialog({ hint: notFound })
        return
      }
      if (!(await importText(data))) {
        setQrDialog({ hint: t('qrNoValidNodes') })
      }
    } catch {
      setQrDialog({ hint: notFound })
    } finally {
      setQrBusy(false)
    }
  }

  // Global Ctrl+S shortcut for "扫描屏幕上的二维码" while on Nodes page
  useEffect(() => {
    if (!isActiveView || isAndroid) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 's') return
      const target = event.target as HTMLElement | null
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return
      if (document.querySelector('dialog[open]')) return
      event.preventDefault()
      void scanScreenQr()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isActiveView, isAndroid, scanScreenQr])

  // Close QR popover on outside click / Escape
  useEffect(() => {
    if (!isActiveView || !qrMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (qrMenuRef.current && !qrMenuRef.current.contains(event.target as Node)) setQrMenuOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setQrMenuOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [isActiveView, qrMenuOpen])

  const select = useCallback((nodeId: string, enabled: boolean) => {
    setSelected((current) => {
      const next = new Set(current)
      if (enabled) next.add(nodeId)
      else next.delete(nodeId)
      return next
    })
  }, [])

  const copy = useCallback((node: ProxyNode) => {
    const uri = serializeProxyUri(node)
    void bridge.writeClipboard(uri).then(() => setNotice({ key: 'copied' }), () => {
      setActions(undefined)
      setShare(uri)
    })
  }, [bridge, setNotice])

  if (!isActiveView) return null

  async function importClipboard() {
    try {
      const value = await bridge.readClipboard()
      if (await importText(value)) return
      setPaste(value)
    } catch { setPaste('') }
    setPasteError(false)
  }

  async function submitPaste(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (paste && await importText(paste).catch(() => false)) setPaste(undefined)
    else setPasteError(true)
  }

  async function test(kind: TestKind) {
    if (!targets.length || batch.current) return
    const operation = { cancelled: false }
    batch.current = operation
    setTesting(true)
    setProgress({ kind, completed: 0, total: targets.length })
    try {
      await runProbeBatch(prism, kind, targets, state.settings,
        () => batch.current === operation && !operation.cancelled,
        (event) => setProgress({ ...event, kind }))
      if (!operation.cancelled) setProgress({ kind, completed: targets.length, total: targets.length })
      setNotice({ key: operation.cancelled ? 'cancelled' : 'complete' })
    } catch (error) {
      if (operation.cancelled) setNotice({ key: 'cancelled' })
      else report(error)
    } finally {
      batch.current = null
      setTesting(false)
      setStopping(false)
    }
  }

  async function stop() {
    if (!batch.current) return
    const operation = batch.current
    operation.cancelled = true
    setStopping(true)
    try { await bridge.cancelTests() }
    catch (error) { operation.cancelled = false; setStopping(false); report(error) }
  }

  function deleteNodes(keep: (nodes: ProxyNode[]) => ProxyNode[]) {
    setActions(undefined)
    setConfirm({ action: async () => {
      if (await prism.removeNodes(keep)) setSelected(new Set())
    } })
  }

  function duplicate(node: ProxyNode) {
    const now = Date.now()
    void saveNode({
      ...node, id: id(), name: node.name + ' · ' + t('copySuffix'),
      rawUri: undefined, createdAt: now, updatedAt: now,
    })
    setActions(undefined)
  }

  function handleBatchMove(targetGroupId: string) {
    if (!targetGroupId || !selected.size) return
    moveNodesToGroup(selected, targetGroupId)
    const target = state.groups.find((item) => item.id === targetGroupId)
    setSelected(new Set())
    setNotice({ key: 'movedToGroup', detail: target ? groupName(target, t('manual')) : '' })
  }

  function demo() {
    commit((current) => ({ ...current, nodes: deduplicateNodes([...current.nodes, ...createDemoNodes()]) }))
  }

  function groupTab(groupId: string, label: string, count: number) {
    return (
      <button key={groupId} type="button" className="group-tab" title={`${label} (${count})`}
        aria-pressed={atomicGroup === groupId} onClick={() => setGroup(groupId)}>
        <span className="group-tab-label">{label}</span>
        <span className="group-tab-count">{count}</span>
      </button>
    )
  }

  return <>
    <PageTitle title={t('nodes')}>
      <div className="qr-menu-wrap" ref={qrMenuRef}>
        <Button disabled={qrBusy} aria-expanded={hasNativeQr ? undefined : qrMenuOpen} aria-haspopup={hasNativeQr ? undefined : 'menu'}
          onClick={() => void openQrScanner()}>
          <QrCode size={16} />{t('scanQr')}{!hasNativeQr && <ChevronDown size={14} />}
        </Button>
        {qrMenuOpen && (
          <div className="qr-menu-popover" role="menu" aria-label={t('scanQr')}>
            {!isAndroid && <button type="button" role="menuitem" className="qr-menu-item" onClick={() => void scanScreenQr()}>
              <span className="qr-menu-item-main"><Monitor size={15} />{t('scanScreenQr')}</span>
              <span className="qr-menu-shortcut">Ctrl+S</span>
            </button>}
            <button type="button" role="menuitem" className="qr-menu-item" onClick={() => { setQrMenuOpen(false); qrImageInputRef.current?.click() }}>
              <span className="qr-menu-item-main"><ImageUp size={15} />{t('scanImageQr')}</span>
            </button>
            <button type="button" role="menuitem" className="qr-menu-item" onClick={() => { setQrMenuOpen(false); setQrDialog({}) }}>
              <span className="qr-menu-item-main"><Camera size={15} />{t('scanCameraQr')}</span>
            </button>
          </div>
        )}
      </div>
      <input
        ref={qrImageInputRef}
        type="file"
        hidden
        accept="image/*"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          void scanImageFile(file)
        }}
      />
      <Button onClick={() => void importClipboard()}><ClipboardPaste size={16} />{t('clipboard')}</Button>
      <Button className="primary" onClick={() => setEditor({})}><Plus size={16} />{t('addNode')}</Button>
    </PageTitle>

    {/* v2rayN-style editable group tab strip (Image 2) */}
    <div className="group-bar-wrap">
      <div className="group-tabs" ref={groupTabsRef} role="group" aria-label={t('group')}>
        {groupTab('', t('all'), state.nodes.length)}
        {state.groups.map((item) => {
          const count = groupCounts.get(item.id) ?? 0
          return groupTab(item.id, groupName(item, t('manual')), count)
        })}
      </div>
      <button
        type="button"
        className="group-edit-btn"
        title={t('manageGroups')}
        aria-label={t('manageGroups')}
        onClick={() => setGroupManagerOpen(true)}
      >
        <Pencil size={15} strokeWidth={2} />
      </button>
    </div>

    <div className="node-panel">
      <div className="node-top">
        <div className="toolbar node-filters">
          <label className="search">
            <Search size={15} />
            <input value={query} placeholder={t('searchNodes')} aria-label={t('searchNodes')}
              onChange={(event) => setQuery(event.target.value)} />
          </label>
          <label className="select-wrap">
            <ListFilter size={15} />
            <select value={protocol} aria-label={t('protocol')}
              onChange={(event) => setProtocol(event.target.value as ProxyProtocol | '')}>
              <option value="">{t('all')} · {t('protocol')}</option>
              {protocols.map((item) => <option key={item}>{item}</option>)}
            </select>
          </label>
          <label className="select-wrap">
            <ArrowDownUp size={15} />
            <select value={sort} aria-label={t('sort')}
              onChange={(event) => {
                const key = event.target.value as Sort
                setSort(key)
                setDirection(key === 'speed' ? 'desc' : 'asc')
              }}>
              {sorts.map((item) => <option key={item} value={item}>{t(item)}</option>)}
            </select>
          </label>
          <Button className="icon-button" aria-label={t(direction)} title={t(direction)}
            onClick={() => setDirection(direction === 'asc' ? 'desc' : 'asc')}>
            <ArrowDownUp />
          </Button>
        </div>

        <div className="toolbar node-actions">
          <Button onClick={() => setSelected(new Set(visible.map(({ id }) => id)))} disabled={!visible.length}>{t('selectVisible')}</Button>
          {chosen.length > 0 && <>
            <Button onClick={() => setSelected(new Set())}>{t('clearSelection')}</Button>
            <span className="pill">{t('selected')} {chosen.length}</span>
            <label className="select-wrap">
              <FolderInput size={15} />
              <select aria-label={t('moveToGroup')} value="" onChange={(event) => handleBatchMove(event.target.value)}>
                <option value="" disabled>{t('moveToGroup')}…</option>
                {state.groups.map((item) => (
                  <option key={item.id} value={item.id}>{groupName(item, t('manual'))}</option>
                ))}
              </select>
            </label>
          </>}
          <span className="toolbar-divider" />
          {(['realDelay', 'speed'] as const).map((kind) => (
            <Button key={kind} disabled={testing || !targets.length} onClick={() => void test(kind)}>
              {kind === 'speed' ? <Zap size={14} /> : <Gauge size={14} />}
              {t(testNames[kind])}
            </Button>
          ))}
          <Button onClick={() => deleteNodes(deduplicateNodes)} disabled={busy || !state.nodes.length}>{t('dedup')}</Button>
          <Button onClick={() => deleteNodes(removeInvalidNodes)} disabled={busy || !state.nodes.length}>{t('cleanup')}</Button>
        </div>

        {progress && <div className="test-progress" aria-live="polite">
          <span>{t(testNames[progress.kind])} · {progress.completed}/{progress.total}</span>
          <Progress value={100 * progress.completed / progress.total} label={t(testNames[progress.kind])} />
          {testing && <Button className="danger" disabled={stopping} onClick={() => void stop()}>{t(stopping ? 'stopping' : 'stop')}</Button>}
        </div>}
      </div>

      {visible.length ? <div className="table-scroll"><table className="data-table node-table">
        <thead><tr>
          <th className="checkbox-cell">
            <input type="checkbox" aria-label={t('selectVisible')}
              checked={visible.every(({ id }) => selected.has(id))}
              onChange={(event) => {
                const enabled = event.target.checked
                setSelected((current) => {
                  const next = new Set(current)
                  visible.forEach(({ id }) => enabled ? next.add(id) : next.delete(id))
                  return next
                })
              }} />
          </th>
          <th>{t('name')}</th>
          <th>{t('protocol')}</th>
          <th>{t('realDelay')}</th>
          <th>{t('speed')}</th>
          <th>{t('actions')}</th>
        </tr></thead>
        <tbody>{visible.map((node) => <NodeRow key={node.id} node={node} t={t}
          selected={selected.has(node.id)} active={status.running && active?.id === node.id} busy={busy}
          select={select} connect={prism.connect} copy={copy} actions={setActions} />)}</tbody>
      </table></div> : <Empty title={t('noNodes')}>
        {!state.nodes.length && <p className="muted">{t('emptyNodes')}</p>}
        {!state.nodes.length && platform === 'browser' && <Button className="primary pill-btn" onClick={demo}>{t('demoNodes')}</Button>}
      </Empty>}
    </div>

    <Suspense fallback={null}>
      {editor && <NodeEditor node={editor.node} groupId={atomicGroup || undefined} onSave={saveNode} onClose={() => setEditor(undefined)} />}
      {groupManagerOpen && <GroupManagerDialog onClose={() => setGroupManagerOpen(false)} />}
      {qrDialog && <QrScannerDialog initialHint={qrDialog.hint} captureScreenQr={captureScreenQr} onDecoded={importText} onClose={() => setQrDialog(null)} />}
    </Suspense>

    {actions && <Modal title={actions.name} onClose={() => setActions(undefined)}>
      <div className="action-list">
        <label className="field">
          <span>{t('moveToGroup')}</span>
          <select value={actions.groupId} onChange={(event) => {
            const targetId = event.target.value
            moveNodesToGroup(new Set([actions.id]), targetId)
            const target = state.groups.find((item) => item.id === targetId)
            setNotice({ key: 'movedToGroup', detail: target ? groupName(target, t('manual')) : '' })
            setActions(undefined)
          }}>
            {state.groups.map((item) => <option key={item.id} value={item.id}>{groupName(item, t('manual'))}</option>)}
          </select>
        </label>
        <Button onClick={() => { setShare(serializeProxyUri(actions)); setActions(undefined) }}>{t('share')}</Button>
        <Button onClick={() => { setEditor({ node: actions }); setActions(undefined) }}>{t('edit')}</Button>
        <Button onClick={() => duplicate(actions)}>{t('duplicate')}</Button>
        <Button className="danger" disabled={busy} onClick={() => deleteNodes((nodes) => nodes.filter(({ id }) => id !== actions.id))}>{t('delete')}</Button>
      </div>
    </Modal>}

    <Suspense fallback={null}>
      {share !== undefined && <ShareDialog uri={share} onClose={() => setShare(undefined)} />}
    </Suspense>

    {paste !== undefined && <Modal title={t('paste')} onClose={() => setPaste(undefined)}>
      <form onSubmit={submitPaste}>
        <label className="field"><span>{t('importHint')}</span><textarea value={paste} rows={6} spellCheck={false}
          onChange={(event) => setPaste(event.target.value)} /></label>
        {pasteError && <p className="danger-text" role="alert">{t('invalidNode')}</p>}
        <div className="form-actions"><Button onClick={() => setPaste(undefined)}>{t('cancel')}</Button><Button type="submit" className="primary">{t('import')}</Button></div>
      </form>
    </Modal>}

    {confirm && <Confirm message={t('confirmDelete')} onClose={() => setConfirm(undefined)} onConfirm={confirm.action} />}
  </>
}
