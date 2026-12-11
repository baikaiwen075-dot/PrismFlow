import { useEffect, useRef, useState } from 'react'
import { Download, ExternalLink, RefreshCw } from 'lucide-react'
import {
  formatBytes, formatSpeed, isValidGithubRepo,
  type CoreUpdateCheckResult, type UpdateCheckResult, type UpdateProgressEvent,
} from '@prismflow/core'
import { Button, Panel, Progress } from './ui'
import type { Message } from '../i18n'
import { usePrism } from '../usePrism'

const versionLabel = (version: string) => 'v' + version.replace(/^v/, '')

function progressStageLabel(event: UpdateProgressEvent, t: (key: Message) => string): string {
  switch (event.stage) {
    case 'checking': return t('updateStageChecking')
    case 'downloading': {
      const parts: string[] = [t('updateStageDownloading')]
      if (event.bytesPerSecond && event.bytesPerSecond > 0) parts.push(formatSpeed(event.bytesPerSecond))
      if (event.receivedBytes != null) {
        parts.push(event.totalBytes && event.totalBytes > 0
          ? `${formatBytes(event.receivedBytes)} / ${formatBytes(event.totalBytes)}`
          : formatBytes(event.receivedBytes))
      }
      return parts.join(' · ')
    }
    case 'verifying': return t('updateStageVerifying')
    case 'installing': return t('updateStageInstalling')
    case 'restarting': return t('updateStageRestarting')
    case 'done': return t('updateStageDone')
    case 'error': return event.message || t('updateInstallFailed')
  }
}

export function UpdateCenterCard({
  repo, coreVersion, onCoreUpdated,
}: {
  repo: string
  coreVersion?: string | null
  onCoreUpdated?: (version: string | null) => void
}) {
  const {
    bridge, state, platform, t, setNotice,
    updateWorking: working, setUpdateWorking: setWorking,
    appUpdateProgress: appProgress, coreUpdateProgress: coreProgress,
  } = usePrism()
  const windows = platform === 'windows' || platform === 'browser'
  const android = platform === 'android'
  const [appVersion, setAppVersion] = useState<string>()
  const [appCheckEntry, setAppCheckEntry] = useState<{ repo: string; result: UpdateCheckResult }>()
  const [coreCheck, setCoreCheck] = useState<CoreUpdateCheckResult>()
  const [ruleSetsDone, setRuleSetsDone] = useState(false)
  const [error, setError] = useState<Message>()
  const [infoNote, setInfoNote] = useState<Message>()
  const checkSeq = useRef(0)
  const slug = repo.trim()
  const appCheck = appCheckEntry && appCheckEntry.repo.toLowerCase() === slug.toLowerCase()
    ? appCheckEntry.result : undefined

  useEffect(() => {
    let mounted = true
    void bridge.getAppVersion().then((version) => { if (mounted) setAppVersion(version) }, () => {
      if (mounted) setAppVersion('')
    })
    return () => { mounted = false }
  }, [bridge])

  useEffect(() => {
    checkSeq.current += 1
    setAppCheckEntry((current) => current && current.repo.toLowerCase() === slug.toLowerCase() ? current : undefined)
  }, [slug])

  async function runCheckOnly() {
    if (working) return
    if (!isValidGithubRepo(slug)) {
      setError(slug ? 'invalidUpdateRepo' : 'missingUpdateRepo')
      return
    }
    const targetRepo = slug
    const seq = ++checkSeq.current
    setWorking(true)
    setError(undefined)
    setInfoNote(undefined)
    setRuleSetsDone(false)
    try {
      const [appResult, coreResult] = await Promise.all([
        bridge.checkAppUpdate(targetRepo),
        windows && bridge.checkCoreUpdate ? bridge.checkCoreUpdate().catch(() => undefined) : Promise.resolve(undefined),
      ])
      if (seq === checkSeq.current) setAppCheckEntry({ repo: targetRepo, result: appResult })
      if (coreResult) setCoreCheck(coreResult)
    } catch {
      if (seq === checkSeq.current) setError('updateCheckFailed')
    } finally {
      setWorking(false)
    }
  }

  async function installAppNow() {
    if (working) return
    const targetRepo = appCheckEntry?.repo ?? slug
    if (!bridge.installAppUpdate) {
      if (appCheck?.releaseUrl) await bridge.openExternalUrl(appCheck.releaseUrl)
      return
    }
    setWorking(true)
    setError(undefined)
    setInfoNote(undefined)
    try {
      const result = await bridge.installAppUpdate(targetRepo)
      if (result.action === 'permission_required') {
        setInfoNote('updatePermissionNeeded')
      } else if (result.action === 'ready_to_install') {
        setInfoNote('updateReadyToInstall')
      } else if (result.action === 'installer_opened') {
        setInfoNote('updateInstallerOpened')
      } else if (result.action === 'up_to_date') {
        setAppCheckEntry((current) => current ? { ...current, result: { ...current.result, hasUpdate: false } } : current)
      }
    } catch {
      setError('updateInstallFailed')
    } finally {
      setWorking(false)
    }
  }

  async function runCoreUpdate() {
    if (working) return
    setWorking(true)
    setError(undefined)
    setInfoNote(undefined)
    try {
      await bridge.downloadCore()
      const version = await bridge.getCoreVersion()
      onCoreUpdated?.(version)
      setCoreCheck((current) => current ? { ...current, currentVersion: version, hasUpdate: false } : undefined)
      setNotice({ key: 'coreUpdateDone' })
    } catch {
      setError('updateInstallFailed')
    } finally {
      setWorking(false)
    }
  }

  async function runRuleSetRefresh() {
    if (working || !bridge.refreshRuleSetCache) return
    setWorking(true)
    setError(undefined)
    setInfoNote(undefined)
    setRuleSetsDone(false)
    try {
      await bridge.refreshRuleSetCache()
      setRuleSetsDone(true)
    } catch {
      setError('failed')
    } finally {
      setWorking(false)
    }
  }

  async function runCheckAndUpdateAll() {
    if (working) return
    if (!isValidGithubRepo(slug)) {
      setError(slug ? 'invalidUpdateRepo' : 'missingUpdateRepo')
      return
    }
    const targetRepo = slug
    const seq = ++checkSeq.current
    setWorking(true)
    setError(undefined)
    setInfoNote(undefined)
    setRuleSetsDone(false)
    try {
      const [appResult, coreResult] = await Promise.all([
        bridge.checkAppUpdate(targetRepo),
        windows && bridge.checkCoreUpdate ? bridge.checkCoreUpdate().catch(() => undefined) : Promise.resolve(undefined),
      ])
      if (seq !== checkSeq.current) return
      setAppCheckEntry({ repo: targetRepo, result: appResult })
      if (coreResult) setCoreCheck(coreResult)

      if (windows && coreResult?.hasUpdate) {
        await bridge.downloadCore()
        const nextCore = await bridge.getCoreVersion()
        onCoreUpdated?.(nextCore)
        setCoreCheck({ currentVersion: nextCore, latestVersion: nextCore ?? coreResult.latestVersion, hasUpdate: false })
        setNotice({ key: 'coreUpdateDone' })
      }

      if (bridge.refreshRuleSetCache) {
        await bridge.refreshRuleSetCache()
        setRuleSetsDone(true)
      }

      if (appResult.hasUpdate && bridge.installAppUpdate) {
        const result = await bridge.installAppUpdate(targetRepo)
        if (result.action === 'permission_required') setInfoNote('updatePermissionNeeded')
        else if (result.action === 'ready_to_install') setInfoNote('updateReadyToInstall')
        else if (result.action === 'installer_opened') setInfoNote('updateInstallerOpened')
      }
    } catch {
      setError('updateInstallFailed')
    } finally {
      setWorking(false)
    }
  }

  async function openRelease(url: string) {
    try { await bridge.openExternalUrl(url) }
    catch { setError('openReleaseFailed') }
  }

  const published = appCheck?.publishedAt ? new Date(appCheck.publishedAt) : undefined
  const activeProgress = appProgress && appProgress.stage !== 'done' && appProgress.stage !== 'error'
    ? appProgress
    : coreProgress && coreProgress.stage !== 'done' && coreProgress.stage !== 'error'
      ? coreProgress
      : undefined
  const progressValue = activeProgress?.totalBytes && activeProgress.totalBytes > 0
    ? Math.min(100, Math.round(((activeProgress.receivedBytes ?? 0) / activeProgress.totalBytes) * 100))
    : undefined

  return <Panel title={t('updateCenter')} className="update-card span-two">
    <div className="update-items">
      <div className="update-item-row">
        <div className="update-item-meta">
          <strong>{t('appClient')}</strong>
          <small className="muted">
            {appVersion ? versionLabel(appVersion) : t(appVersion === undefined ? 'loading' : 'versionUnavailable')}
          </small>
        </div>
        <div className="update-item-status">
          {appCheck && !appCheck.hasUpdate && <span className="pill good">{t('upToDate')}</span>}
          {appCheck?.hasUpdate && <span className="pill warning">{t('updateAvailable')} {versionLabel(appCheck.latestVersion)}</span>}
        </div>
      </div>

      {(windows || android) && <div className="update-item-row">
        <div className="update-item-meta">
          <strong>{t('singBoxCore')}</strong>
          <small className="muted">{coreVersion === null ? t('noCore') : coreVersion ? versionLabel(coreVersion) : '—'}</small>
        </div>
        <div className="update-item-status">
          {windows ? <>
            {coreCheck && !coreCheck.hasUpdate && <span className="pill good">{t('upToDate')}</span>}
            {coreCheck?.hasUpdate && <span className="pill warning">{t('updateAvailable')} {versionLabel(coreCheck.latestVersion)}</span>}
            <Button disabled={working} onClick={() => void runCoreUpdate()}><Download size={15} />{t('updateCore')}</Button>
          </> : <span className="pill">{t('bundledWithApp')}</span>}
        </div>
      </div>}

      <div className="update-item-row">
        <div className="update-item-meta">
          <strong>{t('geoRuleSets')}</strong>
          <small className="muted">{state.settings.ruleSetSource?.toUpperCase() ?? 'SAGERNET'}</small>
        </div>
        <div className="update-item-status">
          {ruleSetsDone && <span className="pill good">{t('ruleSetCacheRefreshed')}</span>}
          {bridge.refreshRuleSetCache && <Button disabled={working} onClick={() => void runRuleSetRefresh()}>
            <RefreshCw size={15} />{t('refreshRuleSetCache')}
          </Button>}
        </div>
      </div>
    </div>

    {activeProgress && <div className="update-progress-box" role="status">
      <span className="muted">{progressStageLabel(activeProgress, t)}</span>
      {progressValue !== undefined && <Progress value={progressValue} label={progressStageLabel(activeProgress, t)} />}
    </div>}

    <div className="toolbar update-status">
      <Button disabled={working} onClick={() => void runCheckOnly()}>{t(working ? 'checkingUpdate' : 'checkOnly')}</Button>
      <Button className="primary" disabled={working} onClick={() => void runCheckAndUpdateAll()}>
        <RefreshCw size={15} />{t('checkAndUpdate')}
      </Button>
    </div>

    {appCheck?.hasUpdate && <div className="update-available">
      <div className="panel-heading">
        <strong role="status">{t('updateAvailable')} {versionLabel(appCheck.latestVersion)}</strong>
        {published && Number.isFinite(published.getTime()) && <time className="muted" dateTime={published.toISOString()}>
          {published.toLocaleDateString(state.settings.language)}
        </time>}
      </div>
      {appCheck.releaseNotes.trim() && <div className="update-notes" tabIndex={0} role="region" aria-label={t('releaseNotes')}>{appCheck.releaseNotes}</div>}
      <div className="toolbar">
        {bridge.installAppUpdate && <Button className="primary" disabled={working} onClick={() => void installAppNow()}>
          <Download size={16} />{t('installUpdateNow')}
        </Button>}
        <Button onClick={() => void openRelease(appCheck.releaseUrl)}><ExternalLink size={16} />{t('viewReleasePage')}</Button>
      </div>
    </div>}

    {infoNote && <p className="muted settings-note" role="status">{t(infoNote)}</p>}
    {error && <p className="danger-text" role="alert">{t(error)}</p>}
  </Panel>
}
