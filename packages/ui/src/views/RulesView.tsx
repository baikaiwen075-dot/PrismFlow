import { useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, GitFork, Globe2, Plus, Route } from 'lucide-react'
import type { ProxyNode, RouteTarget, RoutingRule, SubscriptionGroup } from '@prismflow/core'
import { Button, Confirm, Empty, Field, Modal, PageTitle, Panel, Switch } from '../components/ui'
import { id, matchTypes, routingModes, ruleActions, validRuleValues } from '../model'
import { usePrism } from '../usePrism'
import { RuleSetManager } from './RuleSetManager'
import { readTarget, RouteTargetSelect, ScenarioRouting } from './ScenarioRouting'

const modeInfo = {
  rule: { icon: GitFork, title: 'ruleMode', desc: 'ruleDesc' },
  global: { icon: Globe2, title: 'globalMode', desc: 'globalDesc' },
  direct: { icon: Route, title: 'directMode', desc: 'directDesc' },
} as const

function ruleTarget(rule: RoutingRule, nodes: ProxyNode[], groups: SubscriptionGroup[]): RouteTarget {
  if (rule.action !== 'proxy') return { type: rule.action }
  if (nodes.some(({ id }) => id === rule.targetNodeId) && rule.targetNodeId) return { type: 'node', nodeId: rule.targetNodeId }
  if (groups.some(({ id }) => id === rule.targetGroupId) && rule.targetGroupId) return { type: 'group', groupId: rule.targetGroupId }
  return { type: 'proxy' }
}

function RuleTargetPill({ rule }: { rule: RoutingRule }) {
  const { state: { nodes, groups }, t } = usePrism()
  const target = ruleTarget(rule, nodes, groups)
  const label = target.type === 'node' ? t('fixedNode') + ' · ' + nodes.find(({ id }) => id === target.nodeId)?.name
    : target.type === 'group' && nodes.some(({ groupId }) => groupId === target.groupId)
      ? t('preferredGroup') + ' · ' + groups.find(({ id }) => id === target.groupId)?.name
      : t(rule.action)
  return <span className={'pill rule-target-pill ' + (rule.action === 'block' ? 'bad' : rule.action === 'direct' ? 'good' : 'neutral')}>{label}</span>
}

function RuleEditor({ rule, onClose }: { rule: RoutingRule; onClose: () => void }) {
  const { state: { nodes, groups }, t, busy, changeRules } = usePrism()
  const [invalid, setInvalid] = useState(false)
  const [action, setAction] = useState(rule.action)
  const [target, setTarget] = useState(() => ruleTarget({ ...rule, action: 'proxy' }, nodes, groups))

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const values = String(data.get('values') ?? '').split(/[\n,]/).map((value) => value.trim()).filter(Boolean)
    const matchType = String(data.get('type')) as RoutingRule['matchType']
    const name = String(data.get('name') ?? '').trim()
    if (!name || !validRuleValues(values, matchType)) { setInvalid(true); return }
    const outbound = action === 'proxy' ? readTarget(String(data.get('target'))) : { type: action }
    const next = { ...rule, name, matchType, action, values, enabled: data.has('enabled'),
      targetNodeId: outbound.type === 'node' ? outbound.nodeId : undefined,
      targetGroupId: outbound.type === 'group' ? outbound.groupId : undefined }
    if (await changeRules((rules) => rules.some(({ id }) => id === rule.id)
      ? rules.map((item) => item.id === rule.id ? next : item) : [...rules, next])) onClose()
  }

  return <Modal title={t(rule.name ? 'editRule' : 'addRule')} onClose={onClose}>
    <form onSubmit={save}>
      <div className="form-grid">
        <Field label={t('name')}><input name="name" defaultValue={rule.name} required /></Field>
        <Field label={t('matchType')}><select name="type" defaultValue={rule.matchType}>{matchTypes.map((type) =>
          <option key={type} value={type}>{t(type)}</option>)}</select></Field>
        <label className="field wide"><span>{t('values')}</span><textarea name="values" defaultValue={rule.values.join('\n')} rows={3} required /></label>
        <Field label={t('action')}><select value={action} onChange={(event) => setAction(event.target.value as RoutingRule['action'])}>{ruleActions.map((action) =>
          <option key={action} value={action}>{t(action)}</option>)}</select></Field>
        {action === 'proxy' && <Field label={t('optionalTarget')}>
          <RouteTargetSelect proxyOnly target={target} onChange={(value) => setTarget(readTarget(value))} />
        </Field>}
        <label className="check-field"><input type="checkbox" name="enabled" defaultChecked={rule.enabled} />{t('enabled')}</label>
      </div>
      {invalid && <p role="alert" className="danger-text">{t('invalidRule')}</p>}
      <div className="form-actions"><Button onClick={onClose}>{t('cancel')}</Button><Button type="submit" className="primary" disabled={busy}>{t('save')}</Button></div>
    </form>
  </Modal>
}

export function RulesView() {
  const { state, t, platform, busy, changeSettings, changeRules } = usePrism()
  const [editor, setEditor] = useState<RoutingRule>()
  const [remove, setRemove] = useState<RoutingRule>()
  const rules = [...state.rules].sort((left, right) => left.priority - right.priority)

  function move(ruleId: string, offset: number) {
    void changeRules((items) => {
      const index = items.findIndex(({ id }) => id === ruleId)
      if (index < 0 || !items[index + offset]) return items
      const [item] = items.splice(index, 1)
      items.splice(index + offset, 0, item)
      return items
    })
  }

  return <>
    <PageTitle title={t('rules')} />
    <div className="mode-grid" role="group" aria-label={t('routingMode')}>{routingModes.map((mode) => {
      const { icon: Icon, title, desc } = modeInfo[mode]
      return <Button key={mode} className="card mode-card" aria-pressed={state.settings.routingMode === mode} disabled={busy}
        onClick={() => void changeSettings({ routingMode: mode })}><Icon size={22} /><span><strong>{t(title)}</strong><small>{t(desc)}</small></span></Button>
    })}</div>
    <Panel title={t('presets')} className="presets"><div className="toolbar">
      {(['bypassLan', 'bypassChina', 'blockAds'] as const).map((key) => <Switch key={key} label={t(key)} checked={state.settings[key]}
        disabled={busy} onChange={(value) => void changeSettings({ [key]: value })} />)}
      <Switch label={t('blockWebRtcStun')} checked={state.settings.blockWebRtcStun !== false} disabled={busy}
        onChange={(blockWebRtcStun) => void changeSettings({ blockWebRtcStun })} />
      <Switch label={t('blockQuic')} checked={state.settings.blockQuic !== false} disabled={busy}
        onChange={(blockQuic) => void changeSettings({ blockQuic })} />
    </div>
      {platform === 'windows' && state.settings.blockWebRtcStun !== false && !state.settings.tunEnabled &&
        <p className="muted settings-note">{t('stunTunHint')}</p>}
    </Panel>
    <RuleSetManager />
    <ScenarioRouting />
    <section className="card rules-panel">
      <div className="panel-heading"><h2>{t('customRules')}</h2><Button className="primary" onClick={() => setEditor({
        id: id(), enabled: true, name: '', matchType: 'domain', values: [], action: 'proxy', priority: rules.length,
      })}><Plus size={16} />{t('addRule')}</Button></div>
      {rules.length ? <div className="table-scroll"><table className="data-table rules-table">
        <thead><tr><th>{t('enabled')}</th><th>{t('priority')}</th><th>{t('name')}</th><th>{t('matchType')}</th><th>{t('values')}</th><th>{t('action')}</th><th>{t('actions')}</th></tr></thead>
        <tbody>{rules.map((rule, index) => <tr key={rule.id}>
          <td className="rule-toggle"><input type="checkbox" checked={rule.enabled} aria-label={t('enabled') + ' · ' + rule.name} disabled={busy}
            onChange={(event) => {
              const enabled = event.target.checked
              void changeRules((items) => items.map((item) => item.id === rule.id ? { ...item, enabled } : item))
            }} /></td>
          <td className="rule-order"><div className="toolbar nowrap">
            <Button className="icon-button" title={t('up')} aria-label={t('up') + ' · ' + rule.name} disabled={busy || index === 0}
              onClick={() => move(rule.id, -1)}><ArrowUp /></Button>
            <Button className="icon-button" title={t('down')} aria-label={t('down') + ' · ' + rule.name} disabled={busy || index === rules.length - 1}
              onClick={() => move(rule.id, 1)}><ArrowDown /></Button></div></td>
          <td className="rule-name"><strong>{rule.name}</strong></td>
          <td className="rule-type" data-label={t('matchType')}>{t(rule.matchType)}</td>
          <td className="rule-values" data-label={t('values')}>{rule.values.join(', ')}</td>
          <td className="rule-action"><RuleTargetPill rule={rule} /></td>
          <td className="rule-row-actions"><div className="toolbar nowrap"><Button onClick={() => setEditor(rule)}>{t('edit')}</Button>
            <Button className="danger" disabled={busy} onClick={() => setRemove(rule)}>{t('delete')}</Button></div></td>
        </tr>)}</tbody>
      </table></div> : <Empty title={t('emptyRules')} />}
    </section>
    {editor && <RuleEditor rule={editor} onClose={() => setEditor(undefined)} />}
    {remove && <Confirm message={t('confirmDelete')} onClose={() => setRemove(undefined)}
      onConfirm={() => changeRules((items) => items.filter(({ id }) => id !== remove.id))} />}
  </>
}
