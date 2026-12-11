import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDefaultScenarioRules, createInitialState } from '@prismflow/core';
import { describe, expect, it } from 'vitest';
import { StateStore } from '../main/services/stateStore';
import { temporaryDirectory } from './fixtures';

describe('StateStore', () => {
  it('round-trips state and serializes overlapping atomic saves', async () => {
    const path = await temporaryDirectory();
    const store = new StateStore(path);
    const state = createInitialState();
    const changed = { ...state, settings: { ...state.settings, mixedPort: 9999 } };
    await Promise.all([store.save(state), store.save(changed)]);
    expect(await new StateStore(path).load()).toEqual(changed);
    expect(JSON.parse(await readFile(join(path, 'state.json'), 'utf8'))).toEqual(changed);
    expect(await readdir(path)).toEqual(['state.json']);
  });

  it('recovers missing, invalid JSON and invalid state shapes', async () => {
    const path = await temporaryDirectory();
    const store = new StateStore(path);
    expect(await store.load()).toEqual(createInitialState());
    for (const corrupt of ['{', 'null', '{"settings":{},"nodes":42}']) {
      await writeFile(join(path, 'state.json'), corrupt);
      expect(await store.load()).toEqual(createInitialState());
    }
  });

  it('fills settings added after a file was saved', async () => {
    const path = await temporaryDirectory();
    const state = createInitialState();
    await writeFile(join(path, 'state.json'), JSON.stringify({ ...state, settings: { mixedPort: 9999 } }));
    expect((await new StateStore(path).load()).settings).toEqual({ ...state.settings, mixedPort: 9999 });
  });

  it('upgrades legacy state in memory and preserves explicit user deletions after migration', async () => {
    const path = await temporaryDirectory();
    const store = new StateStore(path);
    const state = createInitialState();
    const legacy = JSON.stringify({ ...state, routingPresetVersion: undefined, scenarios: undefined, activeNodeId: 'legacy-node',
      settings: { mixedPort: 9999, perAppProxy: { mode: 'exclude' } } });
    await writeFile(join(path, 'state.json'), legacy);
    expect(await store.load()).toEqual({
      ...state, activeNodeId: 'legacy-node',
      settings: { ...state.settings, mixedPort: 9999, perAppProxy: { mode: 'exclude', packages: [] } },
    });
    expect(await readFile(join(path, 'state.json'), 'utf8')).toBe(legacy);
    // Legacy state with empty scenario list gets defaults; migrated state preserves explicit deletions.
    await writeFile(join(path, 'state.json'), JSON.stringify({ ...state, routingPresetVersion: undefined, scenarios: [] }));
    expect((await store.load()).scenarios).toEqual(state.scenarios);
    await store.save({ ...state, scenarios: [] });
    expect((await store.load()).scenarios).toEqual([]);
  });

  it('retains valid saved scenario edits alongside malformed entries', async () => {
    const path = await temporaryDirectory();
    const configured = { ...createDefaultScenarioRules()[0], enabled: true, target: { type: 'node', nodeId: 'saved-node' } };
    await writeFile(join(path, 'state.json'), JSON.stringify({
      ...createInitialState(), routingPresetVersion: undefined,
      scenarios: [null, configured, { ...configured, target: { type: 'group' } }],
    }));
    expect((await new StateStore(path).load()).scenarios).toEqual([configured, ...createDefaultScenarioRules().slice(1)]);
  });
});
