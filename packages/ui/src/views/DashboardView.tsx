import { useId } from 'react'
import { ChevronRight } from 'lucide-react'
import { formatBytes, formatSpeed, sortNodes } from '@prismflow/core'
import { ConnectButton, ModeSwitch } from '../components/ProxyControls'
import { Button, PageTitle, Switch } from '../components/ui'
import { emptyTraffic } from '../model'
import { usePrismTraffic } from '../telemetryStore'
import { usePrism } from '../usePrism'

function SmoothCurve() {
  const { t } = usePrism()
  const { history, traffic } = usePrismTraffic()
  const gradientId = useId()
  const samples = [...Array.from({ length: 48 - Math.min(48, history.length) }, () => emptyTraffic), ...history.slice(-48)]
  const max = Math.max(1, ...samples.map((sample) => sample.downBps))
  const width = 320
  const height = 76
  const coords = samples.map((sample, index) => [
    (index * width) / (samples.length - 1),
    height - 6 - (sample.downBps / max) * (height - 16),
  ])
  const polyline = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')

  const totalBytes = traffic.upTotal + traffic.downTotal

  return <>
    <div className="bento-tile-head">
      <span className="bento-tile-label">{t('throughput')}</span>
      <span className="bento-traffic-total" title={t('session')}>{formatBytes(totalBytes)}</span>
    </div>
    <div className="bento-speed-row">
      <strong>{formatSpeed(traffic.downBps)}</strong>
      <span>↑ {formatSpeed(traffic.upBps)}</span>
    </div>
    <div className="bento-sparkline-wrap">
      <svg className="sparkline" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={t('throughput')}>
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.18" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`0,${height} ${polyline} ${width},${height}`} fill={`url(#${gradientId})`} />
      <polyline
        points={polyline}
        fill="none"
        stroke="var(--accent)"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      </svg>
      <div className="bento-traffic-meta" aria-label={t('session')}>
        <span>{t('session')}</span>
        <span>↓ {formatBytes(traffic.downTotal)} · ↑ {formatBytes(traffic.upTotal)}</span>
      </div>
    </div>
  </>
}

export function DashboardView({ openNodes }: { openNodes: () => void }) {
  const { state, t, status, active, platform, busy, connect, changeSettings } = usePrism()
  const windows = platform === 'windows' || platform === 'browser'
  const tested = state.nodes.filter(({ metrics }) =>
    metrics && [metrics.tcpingMs, metrics.realDelayMs, metrics.speedMbps].some((value) => value != null),
  )
  const fastest = sortNodes(tested.filter((node) => (node.metrics?.realDelayMs ?? -1) >= 0), 'realDelay')[0]
    ?? sortNodes(tested.filter((node) => (node.metrics?.tcpingMs ?? -1) >= 0), 'tcping')[0]

  return <>
    <PageTitle title={t('dashboard')} />

    {/* 2 × 3 alternating #FFFFFF and #EFEFF4 iOS native control tiles (zero gridlines, one action per tile) */}
    <div className="bento-grid">
      <section className="bento-tile tile-white">
        <span className="bento-tile-label">{t(status.running ? 'connected' : 'disconnected')}</span>
        <strong className="bento-tile-title">{active?.name ?? t('noNode')}</strong>
        <div className="bento-tile-control">
          {active || status.running || status.connecting ? <ConnectButton large /> : <Button className="primary pill-btn" onClick={openNodes}>{t('selectNode')}<ChevronRight size={15} /></Button>}
        </div>
      </section>

      <section className="bento-tile tile-gray">
        <span className="bento-tile-label">{t('routingMode')}</span>
        <ModeSwitch />
      </section>

      <section className="bento-tile tile-white">
        <span className="bento-tile-label">{t(windows ? 'systemProxy' : 'perApp')}</span>
        <div className="bento-tile-control">
          {windows ? (
            <Switch
              label={t(state.settings.systemProxyMode === 'set' ? 'enabled' : 'disabled')}
              checked={state.settings.systemProxyMode === 'set'}
              disabled={busy}
              onChange={(value) => void changeSettings({ systemProxyMode: value ? 'set' : 'clear' })}
            />
          ) : (
            <strong className="bento-tile-title">
              {t(state.settings.perAppProxy.mode === 'all' ? 'allApps' : state.settings.perAppProxy.mode === 'include' ? 'includeApps' : 'excludeApps')}
            </strong>
          )}
        </div>
      </section>

      <section className="bento-tile tile-gray">
        <span className="bento-tile-label">{t('tun')}</span>
        <div className="bento-tile-control">
          {windows ? (
            <Switch
              label={t(state.settings.tunEnabled ? 'enabled' : 'disabled')}
              checked={state.settings.tunEnabled}
              disabled={busy}
              onChange={(value) => void changeSettings({ tunEnabled: value })}
            />
          ) : (
            <strong className="bento-tile-title">
              {t(status.running ? 'androidTunActive' : 'androidTunAuto')}
            </strong>
          )}
        </div>
      </section>

      <section className="bento-tile tile-white">
        <SmoothCurve />
      </section>

      <section className="bento-tile tile-gray">
        <span className="bento-tile-label">{t('fastest')}</span>
        <strong className="bento-tile-title">{fastest?.name ?? `${state.nodes.length} ${t('nodes')}`}</strong>
        <div className="bento-tile-control">
          {fastest ? (
            <Button className="pill-btn" disabled={busy} onClick={() => void connect(fastest)}>
              {fastest.metrics?.realDelayMs != null && fastest.metrics.realDelayMs >= 0
                ? `${Math.round(fastest.metrics.realDelayMs)} ms`
                : t('connect')}
              <ChevronRight size={15} />
            </Button>
          ) : (
            <Button className="pill-btn" onClick={openNodes}>{t('nodes')}<ChevronRight size={15} /></Button>
          )}
        </div>
      </section>
    </div>
  </>
}
