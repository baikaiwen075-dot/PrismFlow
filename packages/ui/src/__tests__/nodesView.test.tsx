import { createInitialState, parseProxyUris } from '@prismflow/core'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { translate } from '../i18n'
import { PrismContext, usePrismController } from '../usePrism'
import { NodesView } from '../views/NodesView'

vi.mock('../bridge', () => ({ getPrismBridge: () => ({}) }))

it('keeps full group names and counts in every tab tooltip, including the last group', () => {
  const state = createInitialState()
  const longName = 'Example group with a very long display name'
  for (let i = 1; i <= 8; i++) {
    state.groups.push({ ...state.groups[0], id: `group-${i}`, name: i === 8 ? longName : `Group ${i}` })
  }
  state.nodes = parseProxyUris('http://example.com:8080#Example', 'group-8').nodes

  function Wrapper() {
    const prism = usePrismController()
    return <PrismContext.Provider value={{ ...prism, state, t: translate('en-US') }}>
      <NodesView />
    </PrismContext.Provider>
  }

  const html = renderToStaticMarkup(<Wrapper />)
  const tabs = html.match(/<button[^>]*class="group-tab"[^>]*>.*?<\/button>/g) ?? []
  expect(tabs).toHaveLength(state.groups.length + 1)
  expect(tabs[0]).toContain('aria-pressed="true"')
  const labels = ['All', 'Default', ...state.groups.slice(1).map(({ name }) => name)]
  tabs.forEach((tab, i) => {
    const count = i === 0 || i === tabs.length - 1 ? 1 : 0
    expect(tab).toContain(`title="${labels[i]} (${count})"`)
    expect(tab).toContain(`<span class="group-tab-label">${labels[i]}</span>`)
    expect(tab).toContain(`<span class="group-tab-count">${count}</span>`)
  })
})
