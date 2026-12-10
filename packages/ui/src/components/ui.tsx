import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { usePrism } from '../usePrism'

export function Button({ className = '', type = 'button', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type={type} className={'button ' + className} {...props} />
}

export function Switch({ label, checked, onChange, disabled }: {
  label: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean
}) {
  return <label className="switch-label">
    <input type="checkbox" role="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} disabled={disabled} />
    <span className="switch-track" aria-hidden="true" /><span>{label}</span>
  </label>
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>
}

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { t } = usePrism()
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  return <dialog ref={dialog} aria-label={title} className="sheet" onCancel={(event) => { event.preventDefault(); onClose() }}>
    <span className="sheet-grabber" aria-hidden="true" />
    <header className="sheet-header"><h2>{title}</h2>
      <Button className="icon-button" aria-label={t('close')} title={t('close')} onClick={onClose}><X /></Button>
    </header>
    <div className="sheet-body">{children}</div>
  </dialog>
}

export function Confirm({ message, onClose, onConfirm }: {
  message: string; onClose: () => void; onConfirm: () => void | Promise<unknown>
}) {
  const { t } = usePrism()
  return <Modal title={t('confirm')} onClose={onClose}>
    <p>{message}</p>
    <div className="form-actions"><Button onClick={onClose}>{t('cancel')}</Button>
      <Button className="danger" onClick={() => { onClose(); void onConfirm() }}>{t('confirm')}</Button></div>
  </Modal>
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><strong>{title}</strong>{children}</div>
}

export function PageTitle({ title, children }: { title: string; children?: ReactNode }) {
  return <header className="page-heading"><h1>{title}</h1><div className="toolbar">{children}</div></header>
}

export function Panel({ title, children, className = '' }: { title: string; children: ReactNode; className?: string }) {
  return <section className={'card panel ' + className}><h2>{title}</h2>{children}</section>
}

export function Progress({ value, label }: { value: number; label: string }) {
  const percentage = Math.max(0, Math.min(100, value))
  return <progress className="progress" max={100} value={percentage} aria-label={label} />
}
