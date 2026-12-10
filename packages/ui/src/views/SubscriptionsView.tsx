import { useState, type FormEvent } from 'react'
import { Clock3, Plus, Radio, RefreshCw } from 'lucide-react'
import { formatBytes, MANUAL_GROUP_ID, type SubscriptionGroup } from '@prismflow/core'
import { demoSubscriptionUrl } from '../bridge/mockBridge'
import { Button, Confirm, Empty, Field, Modal, PageTitle, Progress } from '../components/ui'
import { id, validHttpUrl } from '../model'
import { UiError, usePrism } from '../usePrism'
import type { Message } from '../i18n'

function GroupEditor({ group, onClose }: { group: SubscriptionGroup; onClose: () => void }) {
  const { t, fetchSubscription, commit } = usePrism()
  const [error, setError] = useState<Message>()
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof fetchSubscription>>>()
  const [loading, setLoading] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const value = (key: string) => String(data.get(key) ?? '').trim()
    const url = value('url')
    const filterRegex = value('includeRegex')
    const excludeRegex = value('excludeRegex')
    const name = value('name')
    if (!validHttpUrl(url)) { setError('invalidUrl'); return }
    if (!name) { setError('failed'); return }
    try { new RegExp(filterRegex); new RegExp(excludeRegex) }
    catch { setError('invalidRegex'); return }
    setError(undefined)
    const next = { ...group, name, url, userAgent: value('userAgent') || undefined, autoUpdateIntervalHours: Number(value('autoHours')),
      filterRegex: filterRegex || undefined, excludeRegex: excludeRegex || undefined, enabled: data.has('enabled') }
    if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'preview') {
      setLoading(true)
      setPreview(undefined)
      try { setPreview(await fetchSubscription(next)) }
      catch (error) { setError(error instanceof UiError ? error.key : 'failed') }
      finally { setLoading(false) }
      return
    }
    if (next.url !== group.url) {
      next.lastUpdatedAt = null
      next.usage = undefined
    }
    commit((current) => ({ ...current, groups: current.groups.some(({ id }) => id === next.id)
      ? current.groups.map((item) => item.id === next.id ? next : item) : [...current.groups, next] }))
    onClose()
  }

  return <Modal title={t(group.url ? 'editSubscription' : 'addSubscription')} onClose={onClose}>
    <form onSubmit={submit} onChange={() => setPreview(undefined)}>
      <div className="form-grid">
        <Field label={t('name')}><input name="name" defaultValue={group.name} required /></Field>
        <Field label={t('url')}><input name="url" type="url" defaultValue={group.url} required spellCheck={false} /></Field>
        <Field label={t('userAgent')}><input name="userAgent" defaultValue={group.userAgent} /></Field>
        <Field label={t('autoHours')}><input name="autoHours" type="number" min="0" step="any" defaultValue={group.autoUpdateIntervalHours} required /></Field>
        <Field label={t('includeRegex')}><input name="includeRegex" defaultValue={group.filterRegex} spellCheck={false} /></Field>
        <Field label={t('excludeRegex')}><input name="excludeRegex" defaultValue={group.excludeRegex} spellCheck={false} /></Field>
        <label className="check-field"><input type="checkbox" name="enabled" defaultChecked={group.enabled} />{t('enabled')}</label>
      </div>
      {preview && <div className="preview">
        <h3>{t('subscriptionPreview')} · {preview.nodes.length}</h3>
        <ul>{preview.nodes.slice(0, 8).map((node) => <li key={node.id}>{node.name} <span className="protocol">{node.protocol}</span></li>)}</ul>
        {!!preview.skipped && <p>{t('skipped')} {preview.skipped}</p>}
      </div>}
      {error && <p role="alert" className="danger-text">{t(error)}</p>}
      <div className="form-actions"><Button onClick={onClose}>{t('cancel')}</Button>
        <Button type="submit" value="preview" disabled={loading}>{t(loading ? 'loading' : 'preview')}</Button>
        <Button type="submit" className="primary" disabled={loading}>{t('save')}</Button></div>
    </form>
  </Modal>
}

const blankGroup = (): SubscriptionGroup => ({ id: id(), name: '', enabled: true, autoUpdateIntervalHours: 0, lastUpdatedAt: null })

export function SubscriptionsView() {
  const { state, platform, t, updating, updateSubscriptions, removeNodes, commit, busy } = usePrism()
  const [editor, setEditor] = useState<SubscriptionGroup>()
  const [remove, setRemove] = useState<SubscriptionGroup>()
  const groups = state.groups.filter((item) => item.id !== MANUAL_GROUP_ID && Boolean(item.url))
  const updateable = groups.filter((group) => group.url && group.enabled)
  const date = (timestamp: number) => new Intl.DateTimeFormat(state.settings.language, { dateStyle: 'medium' }).format(timestamp)

  function addDemo() {
    const group = { ...blankGroup(), name: t('browser'), url: demoSubscriptionUrl }
    commit((current) => ({ ...current, groups: [...current.groups, group] }))
    void updateSubscriptions([group])
  }

  return <>
    <PageTitle title={t('subscriptions')}>
      <Button disabled={!updateable.length || !!updating.length} onClick={() => void updateSubscriptions(updateable)}>
        <RefreshCw size={16} />{t('updateAll')}</Button>
      <Button className="primary" onClick={() => setEditor(blankGroup())}><Plus size={17} />{t('addSubscription')}</Button>
    </PageTitle>
    {groups.length ? <div className="subscription-grid">{groups.map((group) => {
      const usage = group.usage
      const used = usage ? usage.download + usage.upload : 0
      const count = state.nodes.filter(({ groupId }) => groupId === group.id).length
      const pending = updating.includes(group.id)
      return <section className="card panel subscription" key={group.id}>
        <div className="panel-heading"><h2><Radio size={18} />{group.name}</h2><span className={'pill ' + (group.enabled ? 'good' : '')}>{t(group.enabled ? 'enabled' : 'disabled')}</span></div>
        <div className="subscription-meta"><span>{t('nodes')} <strong>{count}</strong></span>
          <span><Clock3 size={15} />{t('updated')} {group.lastUpdatedAt ? date(group.lastUpdatedAt) : t('never')}</span></div>
        {usage && <div className="usage">
          <div><span>{t('usage')}</span><strong>{formatBytes(used)} / {usage.total ? formatBytes(usage.total) : '—'}</strong></div>
          {usage.total > 0 && <Progress value={used * 100 / usage.total} label={t('usage')} />}
          {usage.expire > 0 && <p className="muted">{t('expiry')} {date(usage.expire * 1000)}</p>}
        </div>}
        <div className="toolbar">
          <Button disabled={!group.url || pending} onClick={() => void updateSubscriptions([group])}><RefreshCw size={15} />{t(pending ? 'updating' : 'update')}</Button>
          <Button disabled={pending} onClick={() => setEditor(group)}>{t('edit')}</Button>
          <Button className="danger" disabled={busy || pending} onClick={() => setRemove(group)}>{t('delete')}</Button>
        </div>
      </section>
    })}</div> : <div className="card"><Empty title={t('emptySubscriptions')}>
      {platform === 'browser' && <Button onClick={addDemo}>{t('demoSubscription')}</Button>}
    </Empty></div>}
    {editor && <GroupEditor group={editor} onClose={() => setEditor(undefined)} />}
    {remove && <Confirm message={t('confirmDelete')} onClose={() => setRemove(undefined)}
      onConfirm={() => removeNodes((nodes) => nodes.filter(({ groupId }) => groupId !== remove.id), remove.id)} />}
  </>
}
