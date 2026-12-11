import { useState, type FormEvent } from 'react'
import { type PersistedState, type WebDavSyncConfig } from '@prismflow/core'
import { exportBackup, parseBackup, validProbeUrl, validWebDavPath } from '../backup'
import type { Message } from '../i18n'
import { usePrism } from '../usePrism'
import { Button, Field, Modal, Switch } from './ui'

const defaultPath = '/prismflow.json'

export function webdavSyncTime(config: WebDavSyncConfig, locale: string) {
  const date = new Date(config.lastSyncedAt ?? NaN)
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString(locale)
}

export function WebDavModal({ onClose, onRestore }: {
  onClose: () => void
  onRestore: (backup: PersistedState) => void
}) {
  const { state, bridge, t, busy, changeSettings, setNotice } = usePrism()
  const [draft, setDraft] = useState(state.settings.webdavSync)
  const [working, setWorking] = useState(false)
  const [feedback, setFeedback] = useState<{ key: Message; status?: number; error?: boolean }>()
  const available = !!(bridge.webdavTest && bridge.webdavUpload && bridge.webdavDownload)
  const syncTime = webdavSyncTime(draft, state.settings.language)

  function edit(patch: Partial<WebDavSyncConfig>) {
    setFeedback(undefined)
    setDraft((current) => ({ ...current, ...patch }))
  }

  function validatedConfig(requireEndpoint: boolean): WebDavSyncConfig | undefined {
    const config = { ...draft, endpoint: draft.endpoint.trim(), remotePath: draft.remotePath.trim() || defaultPath }
    if (((config.endpoint || requireEndpoint) && !validProbeUrl(config.endpoint))
        || config.username.includes(':') || !validWebDavPath(config.remotePath)) {
      setFeedback({ key: 'webdavInvalidConfig', error: true })
      return
    }
    return config
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const config = validatedConfig(draft.enabled)
    if (config && await changeSettings({ webdavSync: config })) {
      setNotice({ key: 'saved' })
      onClose()
    }
  }

  async function sync(operation: 'test' | 'upload' | 'download') {
    const config = validatedConfig(true)
    if (!config || !bridge.webdavTest || !bridge.webdavUpload || !bridge.webdavDownload) return
    const failure = {
      test: 'webdavTestFailed', upload: 'webdavUploadFailed', download: 'webdavRestoreFailed',
    } as const
    setWorking(true)
    setFeedback(undefined)
    try {
      if (operation === 'test') {
        const result = await bridge.webdavTest(config)
        setFeedback({ key: result.ok ? 'webdavTestPassed' : 'webdavTestFailed', status: result.status, error: !result.ok })
      } else if (operation === 'upload') {
        const payload = JSON.stringify(exportBackup({ ...state, settings: { ...state.settings, webdavSync: config } }, false))
        const result = await bridge.webdavUpload(config, payload)
        if (!result.ok) throw new Error()
        const webdavSync = { ...config, lastSyncedAt: result.syncedAt }
        if (await changeSettings({ webdavSync })) {
          setDraft(webdavSync)
          setFeedback({ key: 'webdavUploadPassed' })
          setNotice({ key: 'webdavUploadPassed' })
        }
      } else {
        const { payload } = await bridge.webdavDownload(config)
        let restored: PersistedState
        try { restored = parseBackup(payload) }
        catch { setFeedback({ key: 'invalidBackup', error: true }); return }
        onRestore({ ...restored, settings: { ...restored.settings, webdavSync: { ...config, lastSyncedAt: Date.now() } } })
      }
    } catch { setFeedback({ key: failure[operation], error: true }) }
    finally { setWorking(false) }
  }

  return <Modal title={t('webdavCloudSync')} onClose={() => { if (!working && !busy) onClose() }}>
    <form className="webdav-form" onSubmit={(event) => void save(event)}>
      <fieldset className="webdav-fields form-grid" disabled={working || busy}>
        <div className="wide"><Switch label={t('enabled')} checked={draft.enabled} onChange={(enabled) => edit({ enabled })} /></div>
        <div className="wide"><Field label={t('endpoint')}><input type="text" inputMode="url" autoComplete="off"
          spellCheck={false} value={draft.endpoint} placeholder="https://" onChange={(event) => edit({ endpoint: event.target.value })} /></Field></div>
        <Field label={t('username')}><input autoComplete="off" value={draft.username}
          onChange={(event) => edit({ username: event.target.value })} /></Field>
        <Field label={t('password')}><input type="password" autoComplete="new-password" value={draft.password ?? ''}
          onChange={(event) => edit({ password: event.target.value })} /></Field>
        <div className="wide"><Field label={t('remotePath')}><input autoComplete="off" spellCheck={false}
          value={draft.remotePath} placeholder={defaultPath} onChange={(event) => edit({ remotePath: event.target.value })} /></Field></div>
      </fieldset>
      <div className="webdav-status"><span>{t('webdavLastSynced')}</span><strong>{syncTime ?? t('webdavNeverSynced')}</strong></div>
      <p className="muted settings-note">{t(available ? 'webdavPrivateBackup' : 'webdavUnavailable')}</p>
      <div className="webdav-actions">
        <Button disabled={!available || working || busy} onClick={() => void sync('test')}>{t('webdavTestConnection')}</Button>
        <Button disabled={!available || working || busy} onClick={() => void sync('upload')}>{t('webdavUploadBackup')}</Button>
        <Button disabled={!available || working || busy} onClick={() => void sync('download')}>{t('webdavRestoreBackup')}</Button>
      </div>
      {working && <p role="status" className="muted settings-note">{t('loading')}</p>}
      {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'danger-text' : 'webdav-feedback'}>
        {t(feedback.key)}{feedback.status ? ` (HTTP ${feedback.status})` : ''}
      </p>}
      <div className="form-actions">
        <Button disabled={working || busy} onClick={onClose}>{t('close')}</Button>
        <Button disabled={working || busy} className="primary" type="submit">{t('save')}</Button>
      </div>
    </form>
  </Modal>
}
