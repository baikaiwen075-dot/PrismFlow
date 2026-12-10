import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInitialState, normalizePersistedState, type PersistedState } from '@prismflow/core';

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export class StateStore {
  private readonly path: string;
  private pending = Promise.resolve();

  constructor(userData: string) {
    this.path = join(userData, 'state.json');
  }

  async load(): Promise<PersistedState> {
    await this.pending;
    try {
      return normalizePersistedState(JSON.parse(await readFile(this.path, 'utf8')));
    } catch (error) {
      if (isMissing(error) || error instanceof SyntaxError) return createInitialState();
      throw error;
    }
  }

  save(state: PersistedState): Promise<void> {
    const content = JSON.stringify(state);
    const write = this.pending.then(() => writeAtomic(this.path, content));
    this.pending = write.catch(() => {});
    return write;
  }

  flush(): Promise<void> {
    return this.pending;
  }
}
