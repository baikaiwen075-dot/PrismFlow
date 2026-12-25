import { lazy, Suspense, useState } from 'react'
import { Activity, Box, CircleAlert, Gauge, GitFork, Layers, PanelLeftClose, PanelLeftOpen, Radio, Settings, X } from 'lucide-react'
import { PrismContext, usePrism, usePrismController } from './usePrism'
import { PrismTelemetryContext } from './telemetryStore'
import { Button, Empty } from './components/ui'
import { ConnectButton, ModeSwitch, PlatformSwitches } from './components/ProxyControls'
import { DashboardView } from './views/DashboardView'

const NodesView = lazy(() => import('./views/NodesView').then((m) => ({ default: m.NodesView })))
const SubscriptionsView = lazy(() => import('./views/SubscriptionsView').then((m) => ({ default: m.SubscriptionsView })))
const RulesView = lazy(() => import('./views/RulesView').then((m) => ({ default: m.RulesView })))
const MonitorView = lazy(() => import('./views/MonitorView').then((m) => ({ default: m.MonitorView })))
const SettingsView = lazy(() => import('./views/SettingsView').then((m) => ({ default: m.SettingsView })))

const navigation = [
  { key: 'dashboard', shortKey: 'dashboard', icon: Gauge },
  { key: 'nodes', shortKey: 'nodes', icon: Layers },
  { key: 'subscriptions', shortKey: 'navSubscriptions', icon: Radio },
  { key: 'rules', shortKey: 'navRules', icon: GitFork },
  { key: 'monitor', shortKey: 'navMonitor', icon: Activity },
  { key: 'settings', shortKey: 'settings', icon: Settings },
] as const

function Navigation({ page, go, collapsed = false, compact = false }: {
  page: Page; go: (page: Page) => void; collapsed?: boolean; compact?: boolean
}) {
  const { t } = usePrism()
  return <>{navigation.map(({ key, shortKey, icon: Icon }) => (
    <button
      key={key}
      type="button"
      className="nav-item"
      title={t(key)}
      aria-label={t(key)}
      aria-current={page === key ? 'page' : undefined}
      onClick={() => go(key)}
    >
      <Icon size={compact ? 19 : 18} strokeWidth={1.85} />
      {!collapsed && <span>{t(compact ? shortKey : key)}</span>}
    </button>
  ))}</>
}

type Page = (typeof navigation)[number]['key']

function Shell() {
  const { platform, status, active, ready, loadError, initialize, notice, setNotice, t, bridge, busy, run } = usePrism()
  const [page, setPage] = useState<Page>('dashboard')
  // Keep filters and in-flight probes alive after the first visit.
  const [nodesMounted, setNodesMounted] = useState(false)
  function go(next: Page) {
    if (next === 'nodes') setNodesMounted(true)
    setPage(next)
  }
  const [collapsed, setCollapsed] = useState(false)
  const showAdminAction = notice?.key === 'adminRequired' && platform === 'windows' && bridge.relaunchAsAdmin

  if (!ready) return <div className="loading">
    <Empty title={t(loadError ? 'failed' : 'loading')}>
      {loadError && <Button className="primary" onClick={() => void initialize()}>{t('retry')}</Button>}
    </Empty>
  </div>

  return <div className={'app-shell ' + (collapsed ? 'collapsed' : '')}>
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-icon"><Box size={18} strokeWidth={2} /></span>
        {!collapsed && <strong>PrismFlow</strong>}
      </div>
      <nav aria-label="PrismFlow"><Navigation page={page} go={go} collapsed={collapsed} /></nav>
      <div className="sidebar-footer">
        {!collapsed && <span className="platform-label"><span className={'status-dot ' + (status.running ? 'online' : '')} />{t(platform)}</span>}
        <Button className="icon-button collapse-button" aria-label={t(collapsed ? 'expand' : 'collapse')}
          title={t(collapsed ? 'expand' : 'collapse')} onClick={() => setCollapsed(!collapsed)}>
          {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
        </Button>
      </div>
    </aside>
    <div className="workspace">
      <header className="status-bar">
        <div className="mobile-brand">
          <span className="brand-icon"><Box size={16} strokeWidth={2} /></span>
          <strong>PrismFlow</strong>
        </div>
        <div className="status-left">
          <ConnectButton />
          <span className="active-pill" title={active?.name || t('noNode')}>
            <span className={'status-dot ' + (status.running ? 'online' : '')} />
            <span>{active?.name || t('noNode')}</span>
          </span>
        </div>
        <div className="status-controls">
          <ModeSwitch />
          <PlatformSwitches />
        </div>
      </header>
      <main className="content">
        {page === 'dashboard' && <DashboardView openNodes={() => go('nodes')} />}
        <Suspense fallback={null}>
          {nodesMounted && <NodesView isActiveView={page === 'nodes'} />}
        </Suspense>
        <Suspense fallback={null}>
          {page === 'subscriptions' && <SubscriptionsView />}
          {page === 'rules' && <RulesView />}
          {page === 'monitor' && <MonitorView />}
          {page === 'settings' && <SettingsView />}
        </Suspense>
      </main>
    </div>
    <nav className="mobile-nav" aria-label="PrismFlow"><Navigation page={page} go={go} compact /></nav>
    {notice && <div className={'toast' + (notice.error ? ' toast-error' : '') + (showAdminAction ? ' toast-with-action' : '')}
      role={notice.error ? 'alert' : 'status'}>
      {notice.error && <CircleAlert size={16} />}
      <div className="toolbar toast-content">
        <span>{t(notice.key)}{notice.detail ? ` · ${notice.detail}` : ''}</span>
        {showAdminAction && <Button className="toast-action" disabled={busy}
          onClick={() => void run(async () => { await bridge.relaunchAsAdmin?.() })}>{t('relaunchAsAdmin')}</Button>}
      </div>
      <Button className="icon-button" title={t('close')} aria-label={t('close')} onClick={() => setNotice(undefined)}><X /></Button>
    </div>}
  </div>
}

export function App() {
  const controller = usePrismController()
  return <PrismContext.Provider value={controller}>
    <PrismTelemetryContext.Provider value={controller.telemetry}><Shell /></PrismTelemetryContext.Provider>
  </PrismContext.Provider>
}
