import { ChevronRight } from 'lucide-react'

export function SettingsRow({ label, value, disabled, onClick }: {
  label: string; value?: string; disabled?: boolean; onClick: () => void
}) {
  return <button type="button" className="settings-row" disabled={disabled} onClick={onClick}>
    <span><strong>{label}</strong>{value && <small>{value}</small>}</span>
    <ChevronRight size={16} aria-hidden="true" />
  </button>
}
