import { useEffect, useState, type FormEvent } from 'react'
import { ChevronDown, Download, ExternalLink, Search } from 'lucide-react'
import { DEFAULT_UPDATE_REPO, isValidGithubRepo, type AppSettings, type InstalledAppInfo, type UpdateCheckResult } from '@prismflow/core'
import { validMirrorPrefix, validSettings, validUrlTestInterval } from '../backup'
import { BackupCard } from '../components/BackupCard'
import { SettingsRow } from '../components/SettingsRow'
import { TestUrlPickerModal, type TestUrlKind } from '../components/TestUrlPickerModal'
import { Button, Empty, Field, PageTitle, Panel, Switch } from '../components/ui'
import type { Message } from '../i18n'
import { UiError, usePrism } from '../usePrism'
import './settings.css'

const testPanels = [
  { kind: 'delay', title: 'delayTestSettings', urlLabel: 'delayUrlLabel', url: 'delayTestUrl', timeout: 'delayTestTimeoutMs', concurrency: 'delayTestConcurrency' },
  { kind: 'speed', title: 'speedTestSettings', urlLabel: 'speedUrlLabel', url: 'speedTestUrl', timeout: 'speedTestTimeoutMs', concurrency: 'speedTestConcurrency' },
] as const
const versionLabel = (version: string) => 'v' + version.replace(/^v/, '')

function UpdateCard({ repo }: { repo: string }) {
  const { bridge, state, t } = usePrism()
  const [appVersion, setAppVersion] = useState<string>()
  const [checking, setChecking] = useState(false)
  const [feedback, setFeedback] = useState<{ repo: string; result?: UpdateCheckResult; error?: Message }>()
  const slug = repo.trim()
  const result = feedback?.repo === slug ? feedback.result : undefined
  const error = feedback?.repo === slug ? feedback.error : undefined
  const published = result?.publishedAt ? new Date(result.publishedAt) : undefined

  useEffect(() => {
    let mounted = true
    void bridge.getAppVersion().then((version) => { if (mounted) setAppVersion(version) }, () => {
      if (mounted) setAppVersion('')
    })
    return () => { mounted = false }
  }, [bridge])

  async function check() {
    if (!isValidGithubRepo(slug)) {
      setFeedback({ repo: slug, error: slug ? 'invalidUpdateRepo' : 'missingUpdateRepo' })
      return
    }
    setChecking(true)
    setFeedback(undefined)
    try { setFeedback({ repo: slug, result: await bridge.checkAppUpdate(slug) }) }
    catch { setFeedback({ repo: slug, error: 'updateCheckFailed' }) }
    finally { setChecking(false) }
  }

  async function openRelease(result: UpdateCheckResult) {
    try { await bridge.openExternalUrl(result.releaseUrl) }
    catch { setFeedback({ repo: slug, result, error: 'openReleaseFailed' }) }
  }

  return <Panel title={t('versionUpdates')} className="update-card">
    <div className="panel-heading"><span className="muted">{t('currentVersion')}</span>
      <strong>{appVersion ? versionLabel(appVersion) : t(appVersion === undefined ? 'loading' : 'versionUnavailable')}</strong></div>
    <div role="status" className="toolbar update-status">
      <Button disabled={checking} onClick={() => void check()}>{t(checking ? 'checkingUpdate' : 'checkUpdate')}</Button>
      {result && !result.hasUpdate && <span className="pill good">{t('upToDate')} ({versionLabel(result.currentVersion)})</span>}
    </div>
    {result?.hasUpdate && <div className="update-available">
      <strong role="status">{t('updateAvailable')} {versionLabel(result.latestVersion)}</strong>
      {published && Number.isFinite(published.getTime()) && <time className="muted" dateTime={published.toISOString()}>
        {published.toLocaleDateString(state.settings.language)}
      </time>}
      {result.releaseNotes.trim() && <div className="update-notes" tabIndex={0} role="region" aria-label={t('releaseNotes')}>{result.releaseNotes}</div>}
      <Button onClick={() => void openRelease(result)}><ExternalLink size={16} />{t('downloadRelease')}</Button>
    </div>}
    {error && <p className="danger-text" role="alert">{t(error)}</p>}
  </Panel>
}

export function SettingsView() {
  const { state, t, platform, bridge, busy, run, changeSettings, setNotice, report } = usePrism()
  const [patch, setPatch] = useState<Partial<AppSettings>>({})
  const [admin, setAdmin] = useState<boolean>()
  const [coreVersion, setCoreVersion] = useState<string | null>()
  const [apps, setApps] = useState<InstalledAppInfo[]>()
  const [platformProblem, setPlatformProblem] = useState(false)
  const [appSearch, setAppSearch] = useState('')
  const [urlPicker, setUrlPicker] = useState<TestUrlKind>()
  const settings = { ...state.settings, ...patch }
  const windows = platform === 'windows' || platform === 'browser'
  const android = platform === 'android' || platform === 'browser'

  useEffect(() => {
    let mounted = true
    const failed = () => { if (mounted) setPlatformProblem(true) }
    if (windows) {
      void bridge.getCoreVersion().then((version) => { if (mounted) setCoreVersion(version) }, failed)
      void bridge.checkAdminPrivileges().then((admin) => { if (mounted) setAdmin(admin) }, failed)
    }
    if (android) void bridge.getInstalledApps().then((apps) => { if (mounted) setApps(apps) }, failed)
    return () => { mounted = false }
  }, [bridge, windows, android])

  function set<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
    setPatch((current) => ({ ...current, [key]: value }))
  }

  function numeric(key: keyof AppSettings & Message, value: number, max?: number, label: Message = key, min = 1) {
    return <Field key={key} label={t(label)}><input type="number" min={min} max={max} required
      value={Number.isNaN(value) ? '' : value} onChange={(event) => set(key, event.target.valueAsNumber)} /></Field>
  }

  function stringField(key: keyof AppSettings & Message, value: string, type = 'text') {
    return <Field key={key} label={t(key)}><input type={type} value={value} required spellCheck={false}
      onChange={(event) => set(key, event.target.value)} /></Field>
  }

  function select<K extends keyof AppSettings & Message>(key: K, options: ReadonlyArray<[AppSettings[K] & string, Message | 'literal']>) {
    return <Field label={t(key)}><select value={String(settings[key])} onChange={(event) => set(key, event.target.value as AppSettings[K])}>
      {options.map(([value, label]) => <option key={value} value={value}>{label === 'literal' ? value : t(label)}</option>)}</select></Field>
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const next = { ...patch }
    if (patch.updateRepo !== undefined) next.updateRepo = patch.updateRepo.trim() || DEFAULT_UPDATE_REPO
    if (patch.ruleSetMirrorPrefix !== undefined) next.ruleSetMirrorPrefix = patch.ruleSetMirrorPrefix.trim()
    if (patch.ruleSetUrlTestInterval !== undefined) next.ruleSetUrlTestInterval = patch.ruleSetUrlTestInterval.trim() || undefined
    const candidate = { ...state.settings, ...next }
    if (candidate.updateRepo && !isValidGithubRepo(candidate.updateRepo)) { report(new UiError('invalidUpdateRepo')); return }
    if (!validMirrorPrefix(candidate.ruleSetMirrorPrefix)) { report(new UiError('invalidMirrorPrefix')); return }
    if (!validUrlTestInterval(candidate.ruleSetUrlTestInterval)) { report(new UiError('invalidUrlTestInterval')); return }
    if (!validSettings(candidate)) { report(new UiError('invalidSettings')); return }
    if (await changeSettings(next)) {
      setPatch({})
      setNotice({ key: 'saved' })
    }
  }

  async function updateCore() {
    await run(async () => {
      await bridge.downloadCore()
      setCoreVersion(await bridge.getCoreVersion())
      setNotice({ key: 'saved' })
    })
  }

  const matchingApps = apps?.filter((app) => (app.label + ' ' + app.packageName).toLowerCase().includes(appSearch.trim().toLowerCase()))
  const appSettings = settings.perAppProxy

  return <>
    <PageTitle title={t('settings')} />
    <form className="settings-form" onSubmit={save}>
      <div className="settings-grid">
        <Panel title={t('appearance')}>
          <div className="form-grid">
            <Field label={t('theme')}><select value={settings.theme} disabled={busy}
              onChange={(event) => void changeSettings({ theme: event.target.value as AppSettings['theme'] })}>
              <option value="system">{t('system')}</option><option value="light">{t('light')}</option><option value="dark">{t('dark')}</option>
            </select></Field>
            <Field label={t('language')}><select value={settings.language} disabled={busy}
              onChange={(event) => void changeSettings({ language: event.target.value as AppSettings['language'] })}>
              <option value="zh-CN">简体中文</option><option value="en-US">English</option></select></Field>
          </div>
        </Panel>
        <Panel title={t('network')}>
          <div className="form-grid">
            {numeric('mixedPort', settings.mixedPort, 65535)}
            {numeric('clashApiPort', settings.clashApiPort, 65535)}
            <Switch label={t('allowLan')} checked={settings.allowLan} onChange={(value) => set('allowLan', value)} />
          </div>
        </Panel>
        <Panel title={t('protocolSpeed')}>
          <div className="form-grid">
            {numeric('hysteria2DefaultUpMbps', settings.hysteria2DefaultUpMbps ?? 100, 10000, 'hysteria2DefaultUpMbps', 0)}
            {numeric('hysteria2DefaultDownMbps', settings.hysteria2DefaultDownMbps ?? 100, 10000, 'hysteria2DefaultDownMbps', 0)}
          </div>
          <p className="muted settings-note">{t('protocolSpeedHint')}</p>
        </Panel>
        {testPanels.map(({ kind, title, urlLabel, url, timeout, concurrency }) => <Panel key={kind} title={t(title)}>
          <SettingsRow label={t(urlLabel)} value={settings[url]} disabled={busy} onClick={() => setUrlPicker(kind)} />
          <div className="form-grid test-number-fields">
            {numeric(timeout, settings[timeout], undefined, 'testTimeout')}
            {numeric(concurrency, settings[concurrency], undefined, 'testConcurrency')}
          </div>
        </Panel>)}
        <UpdateCard repo={settings.updateRepo?.trim() || DEFAULT_UPDATE_REPO} />
        {windows && <Panel title={t('windows')}>
          <div className="form-grid">
            {select('systemProxyMode', [['clear', 'proxyClear'], ['set', 'proxySet'], ['keep', 'proxyKeep']])}
            {select('tunStack', [['system', 'system'], ['gvisor', 'literal'], ['mixed', 'mixed']])}
            {numeric('tunMtu', settings.tunMtu, 65535)}
            <div className="settings-status wide">
              <span>{t('admin')}</span><span className={'pill ' + (admin ? 'good' : '')}>{admin === undefined ? '—' : t(admin ? 'yes' : 'no')}</span>
              {platform === 'windows' && admin === false && bridge.relaunchAsAdmin && <Button disabled={busy}
                onClick={() => void run(async () => { await bridge.relaunchAsAdmin?.() })}>{t('relaunchAsAdmin')}</Button>}
            </div>
          </div>
        </Panel>}
        {android && <Panel title={t('androidTunSettings')}>
          <div className="form-grid">
            {select('tunStack', [['mixed', 'mixed'], ['gvisor', 'literal'], ['system', 'system']])}
            {numeric('androidTunMtu', settings.androidTunMtu ?? 1500, 65535, 'androidTunMtu', 576)}
          </div>
          <p className="muted settings-note">{t('androidTunMtuHint')}</p>
        </Panel>}
        {android && <Panel title={t('perApp')}>
          <Field label={t('perApp')}><select value={appSettings.mode} onChange={(event) =>
            set('perAppProxy', { ...appSettings, mode: event.target.value as typeof appSettings.mode })}>
            <option value="all">{t('allApps')}</option><option value="include">{t('includeApps')}</option><option value="exclude">{t('excludeApps')}</option>
          </select></Field>
          <div className="app-picker">
            <label className="search"><Search size={16} /><input value={appSearch} aria-label={t('searchApps')} placeholder={t('searchApps')}
              onChange={(event) => setAppSearch(event.target.value)} /></label>
            {matchingApps?.length ? <fieldset className="app-list" disabled={appSettings.mode === 'all'} aria-label={t('apps')}>
              {matchingApps.map((app) => <label key={app.packageName} className="installed-app">
                <input type="checkbox" checked={appSettings.packages.includes(app.packageName)} onChange={(event) => set('perAppProxy', {
                  ...appSettings, packages: event.target.checked ? [...appSettings.packages, app.packageName] : appSettings.packages.filter((name) => name !== app.packageName),
                })} /><span><strong>{app.label}</strong><small>{app.packageName}</small></span>
              </label>)}
            </fieldset> : <Empty title={t(apps ? 'emptyApps' : platformProblem ? 'failed' : 'loading')} />}
          </div>
        </Panel>}
        <details className="settings-advanced span-two" onInvalidCapture={(event) => { event.currentTarget.open = true }}>
          <summary>{t('advancedSettings')}<ChevronDown size={18} aria-hidden="true" /></summary>
          <div className="settings-advanced-content">
            <Panel title={t('ruleSetSettings')}>
              <div className="form-grid rule-set-settings">
                <Field label={t('ruleSetMirrorPrefix')}><input type="url" value={settings.ruleSetMirrorPrefix ?? ''}
                  spellCheck={false} placeholder={t('defaultRuleSetDownload')} onChange={(event) => set('ruleSetMirrorPrefix', event.target.value)} /></Field>
                <Field label={t('ruleSetUrlTestInterval')}><input value={settings.ruleSetUrlTestInterval ?? ''}
                  spellCheck={false} placeholder="3m" onChange={(event) => set('ruleSetUrlTestInterval', event.target.value)} /></Field>
              </div>
            </Panel>
            <Panel title={t('dns')}>
              <div className="form-grid">
                {stringField('dnsRemote', settings.dnsRemote)}{stringField('dnsDirect', settings.dnsDirect)}
                <Switch label={t('fakeIpEnabled')} checked={settings.fakeIpEnabled} onChange={(value) => set('fakeIpEnabled', value)} />
              </div>
            </Panel>
            <Panel title={t('updateRepo')}>
              <input aria-label={t('updateRepo')} value={settings.updateRepo ?? ''} placeholder={DEFAULT_UPDATE_REPO}
                spellCheck={false} autoComplete="off" onChange={(event) => set('updateRepo', event.target.value)} />
            </Panel>
          </div>
        </details>
      </div>
      <div className="settings-save"><Button onClick={() => setPatch({})} disabled={!Object.keys(patch).length || busy}>{t('cancel')}</Button>
        <Button className="primary" type="submit" disabled={!Object.keys(patch).length || busy}>{t('save')}</Button></div>
    </form>
    <div className="settings-grid settings-utilities">
      {windows && <Panel title={t('core')}>
        <div className="panel-heading"><span className="muted">{t('version')}</span><strong>{coreVersion === null ? t('noCore') : coreVersion ?? '—'}</strong></div>
        {platformProblem && <p role="alert" className="danger-text">{t('failed')}</p>}
        <Button onClick={() => void updateCore()} disabled={busy}><Download size={16} />{t('updateCore')}</Button>
      </Panel>}
      <BackupCard onApplied={() => setPatch({})} />
    </div>
    {urlPicker && <TestUrlPickerModal kind={urlPicker} onClose={() => setUrlPicker(undefined)} />}
  </>
}
