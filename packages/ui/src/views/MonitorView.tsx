import { useEffect, useState } from 'react'
import { Search } from 'lucide-react'
import { formatBytes, type ActiveConnection, type LogEntry, type RuleAction } from '@prismflow/core'
import { Button, Empty, PageTitle } from '../components/ui'
import { logText } from '../i18n'
import { destinationHost, id, ipPrefix, ruleActions, validRuleValues } from '../model'
import { usePrismLogs } from '../telemetryStore'
import { UiError, usePrism } from '../usePrism'

const levels = ['all', 'info', 'warn', 'error', 'debug', 'trace', 'fatal', 'panic'] as const

export function MonitorView() {
  const { bridge, t, busy, changeRules, state, report, setNotice } = usePrism()
  const { logs, clearLogs } = usePrismLogs()
  const [tab, setTab] = useState<'connections' | 'logs'>('connections')
  const [connections, setConnections] = useState<ActiveConnection[]>([])
  const [connectionProblem, setConnectionProblem] = useState(false)
  const [closing, setClosing] = useState(false)
  const [paused, setPaused] = useState<LogEntry[] | null>(null)
  const [level, setLevel] = useState<(typeof levels)[number]>('all')
  const [search, setSearch] = useState('')
  const visible = (paused ?? logs).filter((entry) => (level === 'all' || entry.level === level)
    && logText(entry.message, t).toLowerCase().includes(search.trim().toLowerCase()))

  useEffect(() => {
    if (tab !== 'connections' || closing) return
    let mounted = true
    let pending = false
    async function poll() {
      if (pending) return
      pending = true
      try {
        const rows = await bridge.getConnections()
        if (mounted) { setConnections(rows); setConnectionProblem(false) }
      } catch { if (mounted) setConnectionProblem(true) }
      finally { pending = false }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 1000)
    return () => { mounted = false; window.clearInterval(timer) }
  }, [bridge, tab, closing])

  async function close(connectionId?: string) {
    setClosing(true)
    try {
      if (connectionId) await bridge.closeConnection(connectionId)
      else await bridge.closeAllConnections()
      setConnections(await bridge.getConnections())
    } catch (error) { report(error) }
    finally { setClosing(false) }
  }

  async function quickRule(connection: ActiveConnection, action: RuleAction) {
    const host = destinationHost(connection.host || connection.destination)
    const prefix = ipPrefix(host)
    const matchType = prefix ? 'ip_cidr' as const : 'domain' as const
    const value = prefix ? host + '/' + prefix : host
    if (!validRuleValues([value], matchType)) { report(new UiError('invalidRule')); return }
    if (await changeRules((items) => {
      const existing = items.find((item) => item.enabled && item.matchType === matchType && item.values.length === 1 && item.values[0] === value)
      const rule = { id: existing?.id ?? id(), name: host, enabled: true, priority: 0, matchType, values: [value], action }
      return [rule, ...items.filter(({ id }) => id !== existing?.id)]
    })) setNotice({ key: 'ruleAdded', detail: host })
  }

  const time = new Intl.DateTimeFormat(state.settings.language, { timeStyle: 'medium' })
  return <>
    <PageTitle title={t('monitor')} />
    <section className="card monitor-panel">
      <div className="panel-heading monitor-heading">
        <div className="tabs" role="group" aria-label={t('monitor')}>
          <Button aria-pressed={tab === 'connections'} onClick={() => setTab('connections')}>{t('connections')} <small>{connections.length}</small></Button>
          <Button aria-pressed={tab === 'logs'} onClick={() => setTab('logs')}>{t('logs')}</Button>
        </div>
        {tab === 'connections' && <Button className="danger" disabled={closing || !connections.length} onClick={() => void close()}>{t('closeAll')}</Button>}
      </div>
      {tab === 'connections' ? <>
        {connectionProblem && <p className="danger-text block-message" role="alert">{t('failed')}</p>}
        {connections.length ? <div className="table-scroll">
          <table className="data-table connections-table">
            <thead><tr><th>{t('host')} / {t('destination')}</th><th>{t('process')}</th><th>{t('rule')}</th><th>{t('chain')}</th>
              <th>{t('upload')}</th><th>{t('download')}</th><th>{t('actions')}</th></tr></thead>
            <tbody>{connections.map((connection) => <tr key={connection.id}>
              <td className="node-name conn-host"><strong>{connection.host ?? connection.destination}</strong>
                {connection.host && <small>{connection.destination}</small>}</td>
              <td className="conn-meta" data-label={t('process')}>{connection.processName ?? '—'}</td>
              <td className="conn-meta" data-label={t('rule')}>{connection.rule && ['rule', 'global', 'direct'].includes(connection.rule)
                ? t(connection.rule as 'rule' | 'global' | 'direct') : connection.rule ?? '—'}</td>
              <td className="conn-meta" data-label={t('chain')}>{connection.chains.map((chain) => chain === 'direct' ? t('direct') : chain).join(' → ') || '—'}</td>
              <td className="mono nowrap conn-metric" data-label={t('upload')}>{formatBytes(connection.upload)}</td>
              <td className="mono nowrap conn-metric" data-label={t('download')}>{formatBytes(connection.download)}</td>
              <td className="conn-actions"><div className="toolbar">
                {ruleActions.map((action) => <Button key={action} disabled={busy} title={t('addRule') + ' · ' + t(action)}
                  onClick={() => void quickRule(connection, action)}>+{t(action)}</Button>)}
                <Button className="danger" disabled={closing} onClick={() => void close(connection.id)}>{t('closeConnection')}</Button>
              </div></td>
            </tr>)}</tbody>
          </table>
        </div> : <Empty title={t('emptyConnections')} />}
      </> : <>
        <div className="toolbar log-filters">
          <label className="search"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)}
            aria-label={t('searchLogs')} placeholder={t('searchLogs')} /></label>
          <select aria-label={t('level')} value={level} onChange={(event) => setLevel(event.target.value as typeof level)}>
            {levels.map((item) => <option key={item} value={item}>{t(item)}</option>)}</select>
          <Button onClick={() => setPaused(paused ? null : logs)}>{t(paused ? 'resume' : 'pause')}</Button>
          <Button onClick={() => { clearLogs(); if (paused) setPaused([]) }}>{t('clear')}</Button>
          {paused && <span className="pill warning">{t('paused')}</span>}
        </div>
        {visible.length ? <ol className="log-lines" aria-label={t('logs')}>
          {visible.slice().reverse().map((entry, index) => <li key={entry.timestamp + '-' + index}>
            <time dateTime={new Date(entry.timestamp).toISOString()}>{time.format(entry.timestamp)}</time>
            <span className={'pill ' + (entry.level === 'warn' ? 'warning' : ['error', 'fatal', 'panic'].includes(entry.level) ? 'bad' : 'neutral')}>{t(entry.level)}</span>
            <span>{logText(entry.message, t)}</span>
          </li>)}
        </ol> : <Empty title={t('emptyLogs')} />}
      </>}
    </section>
  </>
}
