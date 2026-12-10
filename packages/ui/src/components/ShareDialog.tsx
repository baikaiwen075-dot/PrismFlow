import { useMemo, useRef } from 'react'
import QRCode from '../vendor/qrcode/index.js'
import { usePrism } from '../usePrism'
import { Button, Field, Modal } from './ui'

function qrPath(uri: string) {
  const encoder = new QRCode(-1, 1) // Automatic version, standard L error correction.
  encoder.addData(Array.from(new TextEncoder().encode(uri), (byte) => String.fromCharCode(byte)).join(''))
  encoder.make()
  const modules = encoder.getModuleCount()
  let path = ''
  for (let row = 0; row < modules; row++) {
    for (let col = 0; col < modules; col++) {
      if (encoder.isDark(row, col)) path += `M${col + 4} ${row + 4}h1v1h-1z`
    }
  }
  return { size: modules + 8, path }
}

export function ShareDialog({ uri, onClose }: { uri: string; onClose: () => void }) {
  const { t, bridge, report, setNotice } = usePrism()
  const input = useRef<HTMLTextAreaElement>(null)
  const qr = useMemo(() => {
    try { return qrPath(uri) }
    catch { return null }
  }, [uri])

  async function copy() {
    try { await bridge.writeClipboard(uri) }
    catch (error) {
      input.current?.select()
      if (!document.execCommand('copy')) { report(error); return }
    }
    setNotice({ key: 'copied' })
    onClose()
  }

  return <Modal title={t('share')} onClose={onClose}>
    {qr ? <svg className="qr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label={t('qr')} shapeRendering="crispEdges">
      <path fill="#000" d={qr.path} />
    </svg> : <p className="muted">{t('qrTooLong')}</p>}
    <Field label={t('rawUri')}><textarea ref={input} rows={3} value={uri} readOnly spellCheck={false} /></Field>
    <div className="form-actions"><Button onClick={onClose}>{t('close')}</Button><Button className="primary" onClick={() => void copy()}>{t('copy')}</Button></div>
  </Modal>
}
