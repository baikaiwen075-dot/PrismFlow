import { Power } from 'lucide-react'
import { routingModes } from '../model'
import { usePrism } from '../usePrism'
import { Button, Switch } from './ui'

export function ConnectButton({ large = false }: { large?: boolean }) {
  const { status, state, t, busy, toggle } = usePrism()
  const connected = status.running || status.connecting
  return <Button
    className={(connected ? 'connected-button' : 'primary') + (large ? ' connect-large' : ' pill-btn')}
    disabled={!connected && (busy || !state.nodes.length)}
    onClick={() => void toggle()}
  >
    <Power size={large ? 18 : 15} strokeWidth={2} />
    {t(connected ? 'disconnect' : 'connect')}
  </Button>
}

export function ModeSwitch() {
  const { t, state, busy, changeSettings } = usePrism()
  const activeIndex = Math.max(0, routingModes.indexOf(state.settings.routingMode))
  return <div className="segmented" role="group" aria-label={t('routingMode')}>
    <span
      className="segmented-thumb"
      aria-hidden="true"
      style={{
        width: `calc((100% - 6px) / ${routingModes.length})`,
        transform: `translateX(${activeIndex * 100}%)`,
      }}
    />
    {routingModes.map((mode) => (
      <Button
        key={mode}
        aria-pressed={state.settings.routingMode === mode}
        disabled={busy}
        onClick={() => void changeSettings({ routingMode: mode })}
      >
        {t(mode)}
      </Button>
    ))}
  </div>
}

export function PlatformSwitches() {
  const { platform, state, busy, t, changeSettings } = usePrism()
  const windows = platform === 'windows' || platform === 'browser'
  return <>
    {windows && <Switch label={t('systemProxy')} checked={state.settings.systemProxyMode === 'set'} disabled={busy}
      onChange={(value) => void changeSettings({ systemProxyMode: value ? 'set' : 'clear' })} />}
    <Switch label={t('tun')} checked={state.settings.tunEnabled} disabled={busy}
      onChange={(value) => void changeSettings({ tunEnabled: value })} />
  </>
}
