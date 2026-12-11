import { useState, type FormEvent, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react'
import { createDefaultScenarioRules, isValidRuleSetUrl, type RouteTarget, type ScenarioRule } from '@prismflow/core'
import { Button, Confirm, Empty, Field, Modal, Switch } from '../components/ui'
import type { Message, Translate } from '../i18n'
import { id, validRuleValues } from '../model'
import { usePrism } from '../usePrism'

function targetValue(target: RouteTarget) {
  if (target.type === 'node') return 'node:' + target.nodeId
  if (target.type === 'group') return 'group:' + target.groupId
  return target.type
}

export function readTarget(value: string, strategy: 'urltest' | 'first' = 'urltest'): RouteTarget {
  if (value.startsWith('node:')) return { type: 'node', nodeId: value.slice(5) }
  if (value.startsWith('group:')) return { type: 'group', groupId: value.slice(6), strategy }
  return { type: value === 'direct' || value === 'block' ? value : 'proxy' }
}

export function RouteTargetSelect({ target, label, proxyOnly, disabled, onChange }: {
  target: RouteTarget; label?: string; proxyOnly?: boolean; disabled?: boolean; onChange: (value: string) => void
}) {
  const { state: { nodes, groups }, t } = usePrism()
  const available = target.type === 'node' ? nodes.some(({ id }) => id === target.nodeId)
    : target.type === 'group' ? groups.some(({ id }) => id === target.groupId) : true
  const counts = new Map<string, number>()
  for (const { groupId } of nodes) counts.set(groupId, (counts.get(groupId) ?? 0) + 1)
  return <select name="target" aria-label={label} value={available ? targetValue(target) : 'proxy'} disabled={disabled}
    onChange={(event) => onChange(event.target.value)}>
    <optgroup label={t('basicTargets')}>
      <option value="proxy">{t('defaultProxy')}</option>
      {!proxyOnly && <><option value="direct">{t('direct')}</option><option value="block">{t('block')}</option></>}
    </optgroup>
    {groups.length > 0 && <optgroup label={t('groupTargets')}>{groups.map((group) =>
      <option key={group.id} value={'group:' + group.id}>{group.name} · {counts.get(group.id) ?? 0} {t('nodes')}</option>)}</optgroup>}
    {nodes.length > 0 && <optgroup label={t('nodeTargets')}>{nodes.map((node) =>
      <option key={node.id} value={'node:' + node.id}>{node.name} · {node.protocol.toUpperCase()}</option>)}</optgroup>}
  </select>
}

const presets = createDefaultScenarioRules()
const presetLabels: Record<Exclude<ScenarioRule['presetKey'], 'custom'>, Message> = {
  ai: 'scenarioAi', youtube: 'scenarioYoutube', streaming: 'scenarioStreaming', github: 'scenarioGithub',
  google: 'scenarioGoogle', telegram: 'scenarioTelegram',
}

function scenarioName(scenario: ScenarioRule, t: Translate) {
  return scenario.presetKey !== 'custom'
    && presets.some(({ presetKey, name }) => presetKey === scenario.presetKey && name === scenario.name)
    ? t(presetLabels[scenario.presetKey]) : scenario.name
}

function ScenarioEditor({ scenario, onClose }: { scenario: ScenarioRule; onClose: () => void }) {
  const { t, busy, changeScenarios } = usePrism()
  const [target, setTarget] = useState(scenario.target)
  const [invalid, setInvalid] = useState<Message>()

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const name = String(data.get('name') ?? '').trim()
    const ruleSetUrls = String(data.get('urls') ?? '').split('\n').map((value) => value.trim()).filter(Boolean)
    const extraDomainSuffixes = String(data.get('domains') ?? '').split(/[\n,]/).map((value) => value.trim()).filter(Boolean)
    if (!ruleSetUrls.every(isValidRuleSetUrl)) return setInvalid('invalidRuleSetUrl')
    if (extraDomainSuffixes.length && !validRuleValues(extraDomainSuffixes, 'domain_suffix')) return setInvalid('invalidScenarioDomains')
    if (!name || (!ruleSetUrls.length && !extraDomainSuffixes.length)) return setInvalid('invalidScenario')
    const next: ScenarioRule = { ...scenario, name, ruleSetUrls, extraDomainSuffixes: extraDomainSuffixes.length ? extraDomainSuffixes : undefined,
      target: readTarget(String(data.get('target')), target.type === 'group' ? target.strategy : undefined) }
    if (await changeScenarios((items) => items.some(({ id }) => id === next.id)
      ? items.map((item) => item.id === next.id ? next : item) : [...items, next])) onClose()
  }

  return <Modal title={t(scenario.name ? 'editScenario' : 'addScenario')} onClose={onClose}>
    <form onSubmit={save}>
      <div className="form-grid">
        <label className="field wide"><span>{t('name')}</span><input name="name" defaultValue={scenario.name} required /></label>
        <label className="field wide"><span>{t('scenarioUrls')}</span><textarea name="urls" rows={3} spellCheck={false}
          defaultValue={scenario.ruleSetUrls.join('\n')} /></label>
        <label className="field wide"><span>{t('scenarioDomains')}</span><textarea name="domains" rows={2} spellCheck={false}
          defaultValue={scenario.extraDomainSuffixes?.join('\n')} /></label>
        <Field label={t('routeTarget')}><RouteTargetSelect target={target} onChange={(value) => setTarget(readTarget(value))} /></Field>
        {target.type === 'group' && <div className="field wide">
          <span>{t('groupStrategy')}</span>
          <div className="segmented" role="group" aria-label={t('groupStrategy')}>
            <span className="segmented-thumb" aria-hidden="true" style={{
              width: 'calc((100% - 6px) / 2)',
              transform: target.strategy === 'first' ? 'translateX(100%)' : 'translateX(0)',
            }} />
            <Button aria-pressed={target.strategy !== 'first'} onClick={() => setTarget({ ...target, strategy: 'urltest' })}>{t('autoTest')}</Button>
            <Button aria-pressed={target.strategy === 'first'} onClick={() => setTarget({ ...target, strategy: 'first' })}>{t('firstNode')}</Button>
          </div>
        </div>}
      </div>
      {invalid && <p role="alert" className="danger-text">{t(invalid)}</p>}
      <div className="form-actions"><Button onClick={onClose}>{t('cancel')}</Button>
        <Button type="submit" className="primary" disabled={busy}>{t('save')}</Button></div>
    </form>
  </Modal>
}

export function ScenarioRouting() {
  const { state, t, busy, changeScenarios } = usePrism()
  const [editor, setEditor] = useState<ScenarioRule>()
  const [remove, setRemove] = useState<ScenarioRule>()
  const [restore, setRestore] = useState(false)
  const scenarios = [...(state.scenarios ?? [])].sort((left, right) => left.priority - right.priority)
  const builtIn = scenarios.filter(({ presetKey }) => presetKey !== 'custom')
  const modified = builtIn.length !== presets.length || presets.some((preset, index) => {
    const current = scenarios[index]
    return !current || current.presetKey !== preset.presetKey || current.name !== preset.name || current.enabled !== preset.enabled
      || current.description !== preset.description
      || current.target.type !== 'proxy' || JSON.stringify(current.ruleSetUrls) !== JSON.stringify(preset.ruleSetUrls)
      || JSON.stringify(current.extraDomainSuffixes ?? []) !== JSON.stringify(preset.extraDomainSuffixes ?? [])
  })

  function editScenario(scenarioId: string, patch: Partial<ScenarioRule>) {
    void changeScenarios((items) => items.map((item) => item.id === scenarioId ? { ...item, ...patch } : item))
  }

  function move(scenarioId: string, offset: number) {
    void changeScenarios((items) => {
      const index = items.findIndex(({ id }) => id === scenarioId)
      const neighbor = items[index + offset]
      if (index >= 0 && neighbor) {
        items[index + offset] = items[index]
        items[index] = neighbor
      }
      return items
    })
  }

  return <section className="card panel scenarios-panel">
    <div className="panel-heading">
      <h2>{t('scenarioRouting')}</h2>
      <div className="toolbar">
        {modified && <Button disabled={busy} onClick={() => setRestore(true)}>{t('restoreScenarios')}</Button>}
        <Button className="primary" disabled={busy} onClick={() => setEditor({
          id: id(), presetKey: 'custom', name: '', enabled: true, ruleSetUrls: [], target: { type: 'proxy' }, priority: scenarios.length,
        })}><Plus size={16} />{t('addScenario')}</Button>
      </div>
    </div>
    {scenarios.length ? scenarios.map((scenario, index) => {
      const name = scenarioName(scenario, t)
      const domainCount = scenario.extraDomainSuffixes?.length ?? 0
      const button = (key: Message, icon: ReactNode, onClick: () => void, disabled = false) =>
        <Button className={'icon-button' + (key === 'delete' ? ' danger' : '')} title={t(key)} aria-label={t(key) + ' · ' + name}
          disabled={busy || disabled} onClick={onClick}>{icon}</Button>
      return <div key={scenario.id} className="scenario-row">
        <div className="scenario-details">
          <Switch label={name} checked={scenario.enabled} disabled={busy} onChange={(enabled) => editScenario(scenario.id, { enabled })} />
          <div className="scenario-counts">
            <span className="pill neutral">{scenario.ruleSetUrls.length} {t('ruleSetCount')}</span>
            {domainCount > 0 && <span className="pill neutral">{domainCount} {t('domainCount')}</span>}
          </div>
        </div>
        <RouteTargetSelect target={scenario.target} label={t('routeTarget') + ' · ' + name} disabled={busy}
          onChange={(value) => editScenario(scenario.id, { target: readTarget(value) })} />
        <div className="toolbar scenario-actions">
          {button('up', <ArrowUp />, () => move(scenario.id, -1), index === 0)}
          {button('down', <ArrowDown />, () => move(scenario.id, 1), index === scenarios.length - 1)}
          {button('edit', <Pencil />, () => setEditor(scenario))}
          {scenario.presetKey === 'custom' && button('delete', <Trash2 />, () => setRemove(scenario))}
        </div>
      </div>
    }) : <Empty title={t('emptyScenarios')} />}
    {editor && <ScenarioEditor scenario={editor} onClose={() => setEditor(undefined)} />}
    {remove && <Confirm message={t('confirmDelete')} onClose={() => setRemove(undefined)}
      onConfirm={() => changeScenarios((items) => items.filter(({ id }) => id !== remove.id))} />}
    {restore && <Confirm message={t('confirmRestoreScenarios')} onClose={() => setRestore(false)}
      onConfirm={() => changeScenarios((items) => [...createDefaultScenarioRules(), ...items.filter(({ presetKey }) => presetKey === 'custom')])} />}
  </section>
}
