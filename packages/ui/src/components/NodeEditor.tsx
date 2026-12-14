import { useState, type FormEvent } from 'react'
import {
  MANUAL_GROUP_ID, normalizeNodeOptions, parseProxyUri, serializeProxyUri,
  type ProxyNode, type ProxyProtocol, type TlsSettings, type TransportSettings,
} from '@prismflow/core'
import { id, groupName, protocols, validateNode, validRuleValues } from '../model'
import { usePrism } from '../usePrism'
import type { Message } from '../i18n'
import { Button, Field, Modal, Switch } from './ui'

type InputSpec = [Message, ('text' | 'password' | 'number' | 'checkbox')?, boolean?]
const protocolFields: Record<ProxyProtocol, InputSpec[]> = {
  vless: [['uuid', 'text', true], ['flow'], ['encryption']],
  vmess: [['uuid', 'text', true], ['alterId', 'number'], ['security'], ['transportHeaderType']],
  trojan: [['password', 'password', true]],
  // validateNode allows an empty Shadowsocks password only for the "none" cipher.
  shadowsocks: [['method', 'text', true], ['password', 'password'], ['plugin'], ['pluginOpts']],
  hysteria2: [['password', 'password'], ['obfs'], ['obfsPassword', 'password'], ['upMbps', 'number'], ['downMbps', 'number']],
  tuic: [['uuid', 'text', true], ['password', 'password', true], ['congestionControl'], ['udpRelayMode'], ['zeroRttHandshake', 'checkbox']],
  wireguard: [['privateKey', 'password', true], ['peerPublicKey', 'text', true], ['preSharedKey', 'password'],
    ['localAddress', 'text', true], ['allowedIps'], ['reserved'], ['mtu', 'number'], ['persistentKeepaliveInterval', 'number']],
  socks: [['username'], ['password', 'password']],
  http: [['username'], ['password', 'password']],
}

const tlsProtocols: ProxyProtocol[] = ['vless', 'vmess', 'trojan', 'hysteria2', 'tuic', 'http']
const tlsDefault: ProxyProtocol[] = ['trojan', 'hysteria2', 'tuic']
const transportProtocols: ProxyProtocol[] = ['vless', 'vmess', 'trojan']
const transportTypes = ['tcp', 'ws', 'grpc', 'http', 'httpupgrade'] as const

const list = (value?: string) => value?.split(/[\n,]/).map((part) => part.trim()).filter(Boolean)

function readStructured(data: FormData, protocol: ProxyProtocol): ProxyNode {
  const text = (key: string) => String(data.get(key) ?? '').trim() || undefined
  const password = (key: string) => String(data.get(key) ?? '') || undefined
  const number = (key: string) => text(key) === undefined ? undefined : Number(text(key))
  let tls: TlsSettings | undefined
  let transport: TransportSettings | undefined
  if (tlsProtocols.includes(protocol)) {
    const key = text('realityKey')
    tls = {
      enabled: data.has('tls'), serverName: text('sni'), insecure: data.has('insecure') || undefined,
      disableSni: data.has('disableSni') || undefined, alpn: list(text('alpn')), fingerprint: text('fingerprint'),
      reality: key ? { publicKey: key, shortId: text('shortId') } : undefined,
    }
  }
  if (transportProtocols.includes(protocol)) {
    const type = text('transport') as TransportSettings['type']
    const headers: unknown = text('headers') ? JSON.parse(text('headers')!) : undefined
    if (headers !== undefined && (headers === null || typeof headers !== 'object' || Array.isArray(headers)
      || Object.values(headers).some((value) => typeof value !== 'string'))) throw new Error('headers')
    transport = { type, path: text('path'), host: text('host'), serviceName: text('serviceName'),
      headers: headers as TransportSettings['headers'] }
  }
  const now = Date.now()
  const server = text('server')?.replace(/^\[|\]$/g, '') ?? ''
  const port = Number(data.get('port'))
  const base = { id: id(), name: text('name') ?? server, server, port, groupId: String(data.get('group')), createdAt: now, updatedAt: now, tls, transport }
  if (!server || /[\s/#?@\\]/.test(server) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('endpoint')
  const uuid = text('uuid') ?? ''
  switch (protocol) {
    case 'vless': return { ...base, protocol, uuid, flow: text('flow'), encryption: text('encryption') }
    case 'vmess': return { ...base, protocol, uuid, alterId: number('alterId'), security: text('security'), transportHeaderType: text('transportHeaderType') }
    case 'trojan': return { ...base, protocol, password: password('password') ?? '' }
    case 'shadowsocks': return { ...base, protocol, method: text('method') ?? '', password: password('password') ?? '', plugin: text('plugin'), pluginOpts: text('pluginOpts') }
    case 'hysteria2': return { ...base, protocol, password: password('password') ?? '', obfs: text('obfs'),
      obfsPassword: password('obfsPassword'), upMbps: number('upMbps'), downMbps: number('downMbps') }
    case 'tuic': return { ...base, protocol, uuid, password: password('password') ?? '', congestionControl: text('congestionControl'),
      udpRelayMode: text('udpRelayMode'), zeroRttHandshake: data.has('zeroRttHandshake') || undefined }
    case 'wireguard': {
      const localAddress = list(text('localAddress')) ?? []
      const allowedIps = list(text('allowedIps'))
      const reserved = list(text('reserved'))?.map(Number)
      if (!validRuleValues(localAddress, 'ip_cidr') || (allowedIps && !validRuleValues(allowedIps, 'ip_cidr'))
        || (reserved && (reserved.length !== 3 || reserved.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)))) throw new Error('wireguard')
      return { ...base, protocol, privateKey: text('privateKey') ?? '', peerPublicKey: text('peerPublicKey') ?? '',
        preSharedKey: text('preSharedKey'), localAddress, allowedIps, reserved, mtu: number('mtu'), persistentKeepaliveInterval: number('persistentKeepaliveInterval') }
    }
    case 'socks': return { ...base, protocol, username: text('username'), password: password('password'), version: text('socksVersion') as '4' | '4a' | '5' }
    case 'http': return { ...base, protocol, username: text('username'), password: password('password') }
  }
}

export function NodeEditor({ node, groupId, onSave, onClose }: {
  node?: ProxyNode; groupId?: string; onSave: (node: ProxyNode) => Promise<boolean>; onClose: () => void
}) {
  const { t, state, busy } = usePrism()
  const [protocol, setProtocol] = useState<ProxyProtocol>(node?.protocol ?? 'vless')
  const [mode, setMode] = useState<'structured' | 'rawUri'>('structured')
  const [tls, setTls] = useState(node?.tls?.enabled ?? tlsDefault.includes(protocol))
  const [problem, setProblem] = useState<Message>()
  const [group, setGroup] = useState(node?.groupId ?? groupId ?? MANUAL_GROUP_ID)
  const defaults = node?.protocol === protocol ? node : undefined

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    let parsed: ProxyNode | null
    try {
      parsed = mode === 'rawUri'
        ? parseProxyUri(String(data.get('uri')), group)
        : normalizeNodeOptions(readStructured(data, protocol))
      if (!parsed || !validateNode(parsed)) throw new Error('node')
    } catch { setProblem('invalidNode'); return }
    setProblem(undefined)
    const next = { ...parsed, id: node?.id ?? parsed.id, createdAt: node?.createdAt ?? parsed.createdAt,
      updatedAt: Math.max(Date.now(), (node?.updatedAt ?? 0) + 1) }
    if (await onSave(next)) onClose()
    else setProblem('failed')
  }

  function input(key: Message, value?: string | number, type = 'text', required = false) {
    return <Field key={key} label={t(key)}><input name={key} type={type} defaultValue={value} min={type === 'number' ? 0 : undefined}
      step={key === 'upMbps' || key === 'downMbps' ? 'any' : undefined} required={required} autoComplete="off" /></Field>
  }

  return <Modal title={t(node ? 'editNode' : 'addNode')} onClose={onClose}>
    <div className="segmented inline-tabs">
      <span
        className="segmented-thumb"
        aria-hidden="true"
        style={{ width: 'calc((100% - 6px) / 2)', transform: `translateX(${mode === 'structured' ? 0 : 100}%)` }}
      />
      {(['structured', 'rawUri'] as const).map((option) =>
        <Button key={option} aria-pressed={mode === option} onClick={() => { setMode(option); setProblem(undefined) }}>{t(option)}</Button>)}
    </div>
    <form onSubmit={submit}>
      <div className="form-grid">
        <Field label={t('group')}><select name="group" value={group} onChange={(event) => setGroup(event.target.value)}>
          {state.groups.map((item) => <option key={item.id} value={item.id}>{groupName(item, t('manual'))}</option>)}</select></Field>
        {mode === 'rawUri' ? <label className="field wide"><span>{t('rawUri')}</span><textarea name="uri" defaultValue={node && serializeProxyUri(node)}
          rows={4} required spellCheck={false} /></label> : <>
          <Field label={t('protocol')}><select value={protocol} onChange={(event) => {
            const next = event.target.value as ProxyProtocol
            setProtocol(next); setTls(node?.protocol === next ? node.tls?.enabled ?? tlsDefault.includes(next) : tlsDefault.includes(next))
          }}>{protocols.map((item) => <option key={item}>{item}</option>)}</select></Field>
          {input('name', node?.name)}
          {input('server', node?.server, 'text', true)}
          {input('port', node?.port, 'number', true)}
          <div key={protocol} className="contents">
            {protocolFields[protocol].map(([key, type, required]) => {
              const value = defaults && (defaults as unknown as Record<string, unknown>)[key]
              return type === 'checkbox'
                ? <label className="check-field" key={key}><input type="checkbox" name={key} defaultChecked={value === true} />{t(key)}</label>
                : input(key, Array.isArray(value) ? value.join(', ') : typeof value === 'string' || typeof value === 'number' ? value : undefined, type, required)
            })}
            {protocol === 'socks' && <Field label={t('socksVersion')}><select name="socksVersion" defaultValue={node?.protocol === 'socks' ? node.version ?? '5' : '5'}>
              {['4', '4a', '5'].map((item) => <option key={item}>{item}</option>)}</select></Field>}
            {tlsProtocols.includes(protocol) && <>
              <div className="check-field"><Switch label={t('tls')} checked={tls} onChange={setTls} />{tls && <input type="hidden" name="tls" />}</div>
              {tls && <>
                {input('sni', defaults?.tls?.serverName)}
                {input('alpn', defaults?.tls?.alpn?.join(', '))}
                {input('fingerprint', defaults?.tls?.fingerprint)}
                {input('realityKey', defaults?.tls?.reality?.publicKey)}
                {input('shortId', defaults?.tls?.reality?.shortId)}
                <label className="check-field"><input type="checkbox" name="insecure" defaultChecked={defaults?.tls?.insecure} />{t('insecure')}</label>
                <label className="check-field"><input type="checkbox" name="disableSni" defaultChecked={defaults?.tls?.disableSni} />{t('disableSni')}</label>
              </>}
            </>}
            {transportProtocols.includes(protocol) && <>
              <Field label={t('transport')}><select name="transport" defaultValue={defaults?.transport?.type ?? 'tcp'}>
                {transportTypes.map((item) => <option key={item}>{item}</option>)}</select></Field>
              {input('path', defaults?.transport?.path)}
              {input('host', defaults?.transport?.host)}
              {input('serviceName', defaults?.transport?.serviceName)}
              {input('headers', defaults?.transport?.headers && JSON.stringify(defaults.transport.headers))}
            </>}
          </div>
        </>}
      </div>
      {problem && <p className="danger-text" role="alert">{t(problem)}</p>}
      <div className="form-actions"><Button onClick={onClose}>{t('cancel')}</Button><Button type="submit" className="primary" disabled={busy}>{t('save')}</Button></div>
    </form>
  </Modal>
}
