import { useState, type FormEvent } from 'react'
import { Check, ChevronRight, Plus, Trash2 } from 'lucide-react'
import { DELAY_TEST_PRESETS, SPEED_TEST_PRESETS } from '@prismflow/core'
import { validProbeUrl } from '../backup'
import { usePrism } from '../usePrism'
import { Button, Field, Modal } from './ui'

export type TestUrlKind = 'delay' | 'speed'

export function TestUrlPickerModal({ kind, onClose }: { kind: TestUrlKind; onClose: () => void }) {
  const { state, t, changeSettings, busy } = usePrism()
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState(false)
  const speed = kind === 'speed'
  const presets = speed ? SPEED_TEST_PRESETS : DELAY_TEST_PRESETS
  const urlKey = speed ? 'speedTestUrl' : 'delayTestUrl'
  const customKey = speed ? 'customSpeedTestUrls' : 'customDelayTestUrls'
  const active = state.settings[urlKey]
  const builtIn = new Set<string>(presets.map(({ url }) => url))
  // Prior versions allowed a standalone test URL without a custom list.
  const custom = [...new Set([...(state.settings[customKey] ?? []), active])]
    .filter((url) => !builtIn.has(url))

  const choose = async (url: string) => {
    if (url === active || await changeSettings({ [urlKey]: url, [customKey]: custom })) onClose()
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const url = draft.trim()
    if (!validProbeUrl(url)) { setInvalid(true); return }
    const next = builtIn.has(url) ? custom : [...new Set([...custom, url])]
    if (await changeSettings({ [urlKey]: url, [customKey]: next })) setDraft('')
  }

  const remove = (url: string) => changeSettings({
    [urlKey]: active === url ? presets[0].url : active,
    [customKey]: custom.filter((value) => value !== url),
  })

  const labels = new Map([['Hetzner Ashburn 100 MB', t('speedHetznerUs')], ['Hetzner Singapore 100 MB', t('speedHetznerSg')]])
  return <Modal title={t(speed ? 'speedUrlLabel' : 'delayUrlLabel')} onClose={onClose}>
    <ul className="test-url-list">
      {[...presets, ...custom.map((url) => ({ url, name: t('customTestUrl') }))].map(({ url, name }) => (
        <li key={url} className="test-url-item">
          <button type="button" className="test-url-option" aria-pressed={active === url} disabled={busy}
            onClick={() => void choose(url)}>
            <span><strong>{labels.get(name) ?? name}</strong><small>{url}</small></span>
            {active === url ? <Check size={17} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
          </button>
          {!builtIn.has(url) && <Button className="icon-button danger" title={t('delete')} aria-label={t('delete') + ' ' + url}
            disabled={busy} onClick={() => void remove(url)}><Trash2 size={16} aria-hidden="true" /></Button>}
        </li>
      ))}
    </ul>
    <form className="test-url-add" onSubmit={(event) => void add(event)}>
      <Field label={t('customTestUrl')}><input value={draft} type="text" inputMode="url" spellCheck={false}
        placeholder="https://" aria-invalid={invalid} disabled={busy} onChange={(event) => {
          setDraft(event.target.value)
          setInvalid(false)
        }} /></Field>
      <Button type="submit" disabled={busy || !draft.trim()}><Plus size={16} aria-hidden="true" />{t('addTestUrl')}</Button>
      {invalid && <p className="danger-text" role="alert">{t('invalidTestUrl')}</p>}
    </form>
  </Modal>
}
