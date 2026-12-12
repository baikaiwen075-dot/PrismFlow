import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { ChevronDown, Search } from 'lucide-react'
import { DEFAULT_UPDATE_REPO, isValidGithubRepo, type AppSettings, type InstalledAppInfo } from '@prismflow/core'
import { validMirrorPrefix, validSettings, validUrlTestInterval } from '../backup'
import { BackupCard } from '../components/BackupCard'
import { SettingsRow } from '../components/SettingsRow'
import { TestUrlPickerModal, type TestUrlKind } from '../components/TestUrlPickerModal'
import { UpdateCenterCard } from '../components/UpdateCenterCard'
import { Button, Empty, Field, PageTitle, Panel, Switch } from '../components/ui'
import type { Message } from '../i18n'
import { excludeCommonCnApps } from '../perAppProxy'
import { UiError, usePrism } from '../usePrism'
import './settings.css'

const testPanels = [
  { kind: 'delay', title: 'delayTestSettings', urlLabel: 'delayUrlLabel', url: 'delayTestUrl', timeout: 'delayTestTimeoutMs', concurrency: 'delayTestConcurrency' },
  { kind: 'speed', title: 'speedTestSettings', urlLabel: 'speedUrlLabel', url: 'speedTestUrl', timeout: 'speedTestTimeoutMs', concurrency: 'speedTestConcurrency' },
] as const

export function SettingsView() {
  const { state, t, platform, bridge, busy, run, changeSettings, notice, setNotice, report } = usePrism()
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
    void bridge.getCoreVersion().then((version) => { if (mounted) setCoreVersion(version) }, failed)
    if (windows) {
      void bridge.checkAdminPrivileges().then((admin) => { if (mounted) setAdmin(admin) }, failed)
    }
    if (android) void bridge.getInstalledApps().then((apps) => { if (mounted) setApps(apps) }, failed)
    return () => { mounted = false }
  }, [bridge, windows, android])

  function set<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
    if (key === 'perAppProxy' && (notice?.key === 'commonCnAppsExcluded' || notice?.key === 'noCommonCnAppsFound')) {
      setNotice(undefined)
    }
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
      setPatch((current) => Object.fromEntries(Object.entries(current).filter(([key, value]) =>
        !Object.is(value, patch[key as keyof AppSettings]))))
      setNotice({ key: 'saved' })
    }
  }

  const appSettings = settings.perAppProxy
  const selectedApps = useMemo(() => new Set(appSettings.packages), [appSettings.packages])
  const matchingApps = useMemo(() => {
    const query = appSearch.trim().toLowerCase()
    return query ? apps?.filter((app) => (app.label + ' ' + app.packageName).toLowerCase().includes(query)) : apps
  }, [apps, appSearch])

  function excludeInstalledApps() {
    if (!apps) return
    const result = excludeCommonCnApps(appSettings, apps)
    if (!result) { setNotice({ key: 'noCommonCnAppsFound' }); return }
    set('perAppProxy', result.config)
    setNotice({ key: 'commonCnAppsExcluded', detail: String(result.count) })
  }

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
            <Switch label={t('ipv6Enabled')} checked={settings.ipv6Enabled === true} onChange={(value) => set('ipv6Enabled', value)} />
          </div>
          <p className="muted settings-note">{t('ipv6Hint')}</p>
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
        <UpdateCenterCard
          repo={settings.updateRepo?.trim() || DEFAULT_UPDATE_REPO}
          coreVersion={coreVersion}
          onCoreUpdated={setCoreVersion}
        />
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
          <div className="app-proxy-mode">
            <select aria-label={t('perApp')} value={appSettings.mode} onChange={(event) =>
              set('perAppProxy', { ...appSettings, mode: event.target.value as typeof appSettings.mode })}>
              <option value="all">{t('allApps')}</option><option value="include">{t('includeApps')}</option><option value="exclude">{t('excludeApps')}</option>
            </select>
            <span className="pill" aria-live="polite">{t('selected')} {selectedApps.size}</span>
          </div>
          <div className="app-picker">
            <div className="app-proxy-actions">
              <Button disabled={!apps || busy} onClick={excludeInstalledApps}>{t('excludeCommonCnApps')}</Button>
              <Button disabled={!selectedApps.size || busy} onClick={() =>
                set('perAppProxy', { ...appSettings, packages: [] })}>{t('clearSelectedApps')}</Button>
            </div>
            <label className="search"><Search size={16} /><input value={appSearch} aria-label={t('searchApps')} placeholder={t('searchApps')}
              onChange={(event) => setAppSearch(event.target.value)} /></label>
            {matchingApps?.length ? <fieldset className="app-list" disabled={appSettings.mode === 'all'} aria-label={t('apps')}>
              {matchingApps.map((app) => <label key={app.packageName} className="installed-app">
                <input type="checkbox" checked={selectedApps.has(app.packageName)} onChange={(event) => set('perAppProxy', {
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
      <BackupCard onApplied={() => setPatch({})} />
    </div>
    {urlPicker && <TestUrlPickerModal kind={urlPicker} onClose={() => setUrlPicker(undefined)} />}
  </>
}
