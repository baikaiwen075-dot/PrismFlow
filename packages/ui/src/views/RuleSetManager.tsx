import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import {
  buildSingBoxConfig, COMMUNITY_AD_RULE_SETS, createDefaultSettings, formatBytes, isValidHttpsUrl,
  MANUAL_GROUP_ID, RULE_SET_SOURCES, type AppSettings, type PrismBridge, type ProxyNode, type ScenarioRule,
} from '@prismflow/core'
import { Button, Field, Panel } from '../components/ui'
import type { Message } from '../i18n'
import { UiError, usePrism } from '../usePrism'
import './ruleSetManager.css'

const sourceLabels = {
  sagernet: 'ruleSetSagerNet', metacubex: 'ruleSetMetaCubeX', jsdelivr: 'ruleSetJsDelivr',
} as const
const intervals = { '1d': 'ruleSetDaily', '3d': 'ruleSetEveryThreeDays', '7d': 'ruleSetWeekly' } as const

// Compiling the preview is local and works before the user has imported a node.
const previewNode: ProxyNode = {
  id: 'preview', groupId: MANUAL_GROUP_ID, name: '', protocol: 'http',
  server: '127.0.0.1', port: 1, createdAt: 0, updatedAt: 0,
}

function resourceUrls(settings: AppSettings, scenarios?: ScenarioRule[]) {
  const { route } = buildSingBoxConfig({
    node: previewNode, settings: { ...settings, ruleSetMirrorPrefix: undefined }, rules: [], scenarios, clashApiSecret: '',
  }) as { route: { rule_set?: { url: string }[] } }
  return route.rule_set?.map(({ url }) => url) ?? []
}

const defaultAds = resourceUrls({ ...createDefaultSettings(), blockAds: true })
const communityAdUrl = COMMUNITY_AD_RULE_SETS[0].url
type CacheInfo = Awaited<ReturnType<NonNullable<PrismBridge['getRuleSetCacheInfo']>>>

export function RuleSetManager() {
  const { state: { settings, scenarios }, t, bridge, busy, changeSettings, run, setNotice } = usePrism()
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState<Message>()
  const [cache, setCache] = useState<CacheInfo | null>()
  const [refreshing, setRefreshing] = useState(false)
  const resources = useMemo(() => resourceUrls(settings, scenarios), [settings, scenarios])
  const adUrls = settings.adRuleSetUrls ?? defaultAds
  let cacheText = t('loading')
  if (!bridge.getRuleSetCacheInfo || cache === null) cacheText = t('ruleSetCacheUnavailable')
  else if (cache?.exists) {
    const updatedAt = cache.updatedAt === null ? t('never') : new Date(cache.updatedAt).toLocaleString(settings.language)
    cacheText = `cache.db · ${formatBytes(cache.sizeBytes)} · ${t('updated')} ${updatedAt}`
  } else if (cache) cacheText = t('ruleSetCacheEmpty')

  useEffect(() => {
    if (!bridge.getRuleSetCacheInfo || busy) return
    let active = true
    function read() {
      void bridge.getRuleSetCacheInfo?.().then(
        (info) => { if (active) setCache(info) },
        () => { if (active) setCache(null) },
      )
    }
    read()
    const interval = window.setInterval(read, 5000)
    return () => { active = false; window.clearInterval(interval) }
  }, [bridge, busy])

  async function addAdUrl(input: string) {
    if (!isValidHttpsUrl(input)) { setInvalid('invalidRuleSetUrl'); return }
    const url = new URL(input)
    if (!url.pathname.toLowerCase().endsWith('.srs') || input.includes('#')) { setInvalid('invalidRuleSetUrl'); return }
    if (adUrls.some((item) => isValidHttpsUrl(item) && new URL(item).href === url.href)) {
      setInvalid('duplicateRuleSetUrl')
      return
    }
    setInvalid(undefined)
    if (await changeSettings({ adRuleSetUrls: [...adUrls, url.href] }) && input === draft.trim()) setDraft('')
  }

  function addCustom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void addAdUrl(draft.trim())
  }

  async function refreshCache() {
    const refresh = bridge.refreshRuleSetCache?.bind(bridge)
    if (!refresh) return
    setRefreshing(true)
    try {
      if (await run(async () => {
        try { await refresh() } catch { throw new UiError('ruleSetCacheRefreshFailed') }
      })) setNotice({ key: 'ruleSetCacheRefreshed' })
    } finally { setRefreshing(false) }
  }

  return <Panel title={t('ruleSetManager')} className="rule-set-manager surface-white">
    <div className="form-grid">
      <Field label={t('ruleSetSource')}>
        <select value={settings.ruleSetSource ?? 'sagernet'} disabled={busy}
          onChange={(event) => void changeSettings({ ruleSetSource: event.target.value as AppSettings['ruleSetSource'] })}>
          {RULE_SET_SOURCES.map(({ id }) => <option key={id} value={id}>{t(sourceLabels[id])}</option>)}
        </select>
      </Field>
      <Field label={t('ruleSetUpdateInterval')}>
        <select value={settings.ruleSetUpdateInterval ?? '1d'} disabled={busy}
          onChange={(event) => void changeSettings({ ruleSetUpdateInterval: event.target.value as AppSettings['ruleSetUpdateInterval'] })}>
          {Object.entries(intervals).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
        </select>
      </Field>
    </div>
    {settings.ruleSetMirrorPrefix && <p className="rule-set-note muted">
      {t('ruleSetMirrorPrefix')} · {settings.ruleSetMirrorPrefix}
    </p>}
    <div className="rule-set-section">
      <div className="rule-set-heading">
        <h3>{t('adRuleSets')}</h3>
        <Button disabled={busy || adUrls.includes(communityAdUrl)} onClick={() => void addAdUrl(communityAdUrl)}>
          <Plus size={16} />{t('addCommunityAdRuleSet')}
        </Button>
      </div>
      {!!adUrls.length && <ul className="rule-set-list">
        {[...new Set(adUrls)].map((url) => <li key={url}>
          <span>{url}</span>
          <Button className="icon-button" title={t('delete')} aria-label={t('delete') + ' · ' + url} disabled={busy}
            onClick={() => void changeSettings({ adRuleSetUrls: adUrls.filter((item) => item !== url) })}><Trash2 /></Button>
        </li>)}
      </ul>}
      <form className="rule-set-add" onSubmit={addCustom} noValidate>
        <Field label={t('addCustomRuleSet')}>
          <input type="url" value={draft} spellCheck={false} autoComplete="off" disabled={busy} aria-invalid={!!invalid}
            onChange={(event) => { setDraft(event.target.value); setInvalid(undefined) }} />
        </Field>
        <Button type="submit" disabled={busy || !draft.trim()}><Plus size={16} />{t('addRuleSet')}</Button>
      </form>
      {invalid && <p className="danger-text" role="alert">{t(invalid)}</p>}
    </div>
    <div className="rule-set-section">
      <h3>{t('activeRuleSetResources')}</h3>
      {resources.length > 0 ? <ul className="rule-set-list">
        {resources.map((url) => <li key={url} title={url}>{new URL(url).pathname.split('/').at(-1)}</li>)}
      </ul> : <p className="rule-set-note muted">{t('emptyRuleSetResources')}</p>}
      <div className="rule-set-heading">
        <span className="rule-set-note muted" role="status">{cacheText}</span>
        <Button className="primary" onClick={() => void refreshCache()} disabled={busy || refreshing || !bridge.refreshRuleSetCache}>
          <RefreshCw size={16} />{t(refreshing ? 'updating' : 'refreshRuleSetCache')}
        </Button>
      </div>
    </div>
  </Panel>
}
