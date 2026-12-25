import { lazy, Suspense, useRef, useState } from 'react'
import type { PersistedState } from '@prismflow/core'
import { exportBackup, parseBackup, repairState } from '../backup'
import { UiError, usePrism } from '../usePrism'
import { SettingsRow } from './SettingsRow'
import { Button, Confirm, Modal, Panel, Switch } from './ui'
import { webdavSyncTime } from './webdavTime'

const WebDavModal = lazy(() => import('./WebDavModal').then((m) => ({ default: m.WebDavModal })))

const filename = 'prismflow-backup.json'

export function BackupCard({ onApplied }: { onApplied: () => void }) {
  const { state, status, t, bridge, busy, replaceState, setNotice, report } = usePrism()
  const [sanitized, setSanitized] = useState(true)
  const [webdavOpen, setWebdavOpen] = useState(false)
  const [repairOpen, setRepairOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [backup, setBackup] = useState<{ state: PersistedState; cloud: boolean }>()
  const input = useRef<HTMLInputElement>(null)
  const language = state.settings.language
  const syncTime = webdavSyncTime(state.settings.webdavSync, language)

  async function downloadBackup() {
    setExporting(true)
    try {
      const payload = JSON.stringify(exportBackup(state, sanitized), null, 2)
      if (bridge.saveBackupFile) {
        if ((await bridge.saveBackupFile(payload)).saved) setNotice({ key: 'backupExported' })
        return
      }
      const url = URL.createObjectURL(new Blob([payload], { type: 'application/json' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      document.body.append(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch { report(new UiError('backupExportFailed')) }
    finally { setExporting(false) }
  }

  async function shareBackup() {
    const text = JSON.stringify(exportBackup(state, sanitized), null, 2)
    const shareData = { title: filename, text }
    if (navigator.share && (!navigator.canShare || navigator.canShare(shareData))) {
      try { await navigator.share(shareData); return }
      catch (error) { if (error instanceof DOMException && error.name === 'AbortError') return }
    }
    try {
      await bridge.writeClipboard(text)
      setNotice({ key: 'configCopied' })
    } catch { report(new UiError('shareConfigFailed')) }
  }

  async function readBackup(file?: File) {
    if (!file) return
    try { setBackup({ state: parseBackup(await file.text()), cloud: false }) }
    catch { report(new UiError('invalidBackup')) }
  }

  async function apply(next: PersistedState, repair = false) {
    if (await replaceState(next)) {
      setBackup(undefined)
      setWebdavOpen(false)
      onApplied()
      setNotice({ key: repair ? 'storageRepaired' : 'backupRestored' })
    }
  }

  return <Panel title={t('backupAndRestore')}>
    <Switch label={t('sanitized')} checked={sanitized} disabled={exporting} onChange={setSanitized} />
    {sanitized && <p className="muted settings-note">{t('sanitizedHint')}</p>}
    <div className="settings-row-list">
      <SettingsRow label={t('backUpConfig')} disabled={busy || exporting} onClick={() => void downloadBackup()} />
      <SettingsRow label={t('shareConfig')} disabled={busy || exporting} onClick={() => void shareBackup()} />
      <SettingsRow label={t('restoreConfig')} disabled={busy || exporting} onClick={() => input.current?.click()} />
      <SettingsRow label={t('repairStorage')} disabled={busy || exporting} onClick={() => setRepairOpen(true)} />
      <SettingsRow label={t('webdavCloudSync')} value={syncTime ?? t('webdavNeverSynced')} disabled={busy || exporting}
        onClick={() => setWebdavOpen(true)} />
    </div>
    <input ref={input} type="file" hidden accept=".json,application/json" onChange={(event) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      void readBackup(file)
    }} />
    <Suspense fallback={null}>
      {webdavOpen && <WebDavModal onClose={() => setWebdavOpen(false)}
        onRestore={(state) => setBackup({ state, cloud: true })} />}
    </Suspense>
    {repairOpen && <Confirm message={t('confirmRepairStorage') + (status.running ? ' ' + t('restoreDisconnectsProxy') : '')}
      onClose={() => setRepairOpen(false)} onConfirm={() => apply(repairState(state), true)} />}
    {backup && <Modal title={t('restoreConfig')} onClose={() => { if (!busy) setBackup(undefined) }}>
      <p>{t(backup.cloud ? 'confirmCloudRestore' : 'confirmReplace')}</p>
      <dl className="backup-preview">
        <div><dt>{t('nodes')}</dt><dd>{backup.state.nodes.length.toLocaleString(language)}</dd></div>
        <div><dt>{t('subscriptions')}</dt><dd>{backup.state.groups.filter((group) => group.url).length.toLocaleString(language)}</dd></div>
        <div><dt>{t('customRules')}</dt><dd>{backup.state.rules.length.toLocaleString(language)}</dd></div>
      </dl>
      {status.running && <p className="muted settings-note">{t('restoreDisconnectsProxy')}</p>}
      <div className="form-actions">
        <Button disabled={busy} onClick={() => setBackup(undefined)}>{t('cancel')}</Button>
        <Button className="danger" disabled={busy} onClick={() => void apply(backup.state)}>{t('confirm')}</Button>
      </div>
    </Modal>}
  </Panel>
}
