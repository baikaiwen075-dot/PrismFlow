import { EventEmitter } from 'node:events';
import { createDefaultSettings } from '@prismflow/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchPowerResume, type ActiveCore } from '../main/services/powerRecovery';

function setup(shutdown = new AbortController()) {
  const monitor = new EventEmitter();
  const session: ActiveCore = {
    nodeId: 'example', config: '{}', settings: { ...createDefaultSettings(), systemProxyMode: 'set' },
  };
  const current = vi.fn<() => ActiveCore | undefined>(() => session);
  const restart = vi.fn<(active: ActiveCore) => Promise<void>>().mockResolvedValue(undefined);
  const report = vi.fn();
  const queue = vi.fn((work: () => Promise<void>) => work());
  const recovery = watchPowerResume(monitor, { signal: shutdown.signal, current, restart, report, queue });
  return { monitor, session, current, restart, report, queue, recovery, shutdown };
}

describe('Windows resume recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for the last wake event and restarts the same session once through the queue', async () => {
    const { monitor, session, restart, queue } = setup();
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1200);
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1499);
    expect(queue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledExactlyOnceWith(session);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores wakes while disconnected and never restarts a replacement, even for the same node', async () => {
    const { monitor, session, current, restart } = setup();
    current.mockReturnValueOnce(undefined);
    monitor.emit('resume');
    expect(vi.getTimerCount()).toBe(0);
    monitor.emit('resume');
    current.mockReturnValue({ ...session });
    await vi.advanceTimersByTimeAsync(1500);
    expect(restart).not.toHaveBeenCalled();
  });

  it('cancels the timer on manual stop and allows a later wake', async () => {
    const { monitor, recovery, restart } = setup();
    monitor.emit('resume');
    recovery.cancel();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(restart).not.toHaveBeenCalled();
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it.each(['stop', 'exit', 'shutdown'])('rechecks the session after waiting in the queue on %s', async (reason) => {
    const { monitor, recovery, shutdown, queue, current, restart } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    queue.mockImplementation((work) => gate.then(work));
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    expect(queue).toHaveBeenCalledTimes(1);
    if (reason === 'stop') recovery.cancel();
    if (reason === 'exit') current.mockReturnValue(undefined);
    if (reason === 'shutdown') shutdown.abort();
    release();
    await gate;
    expect(restart).not.toHaveBeenCalled();
  });

  it('removes only its own listener, clears the timer and ignores an already aborted signal', () => {
    const { monitor, shutdown } = setup();
    const other = vi.fn();
    monitor.on('resume', other);
    monitor.emit('resume');
    shutdown.abort();
    expect(vi.getTimerCount()).toBe(0);
    expect(monitor.listeners('resume')).toEqual([other]);
    expect(setup(shutdown).monitor.listenerCount('resume')).toBe(0);
  });

  it('coalesces events during a restart and reports failures without an unbounded retry', async () => {
    const { monitor, restart, report } = setup();
    let reject!: (error: Error) => void;
    restart.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    monitor.emit('resume');
    reject(new Error('bind failed'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: expect.stringMatching(/resume failed.*bind failed/i),
    }));
    expect(restart).toHaveBeenCalledTimes(1);
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    expect(restart).toHaveBeenCalledTimes(2);
  });

  it('handles queue rejection without an unhandled promise rejection', async () => {
    const { monitor, restart, queue, report } = setup();
    queue.mockRejectedValueOnce(new Error('queue closed'));
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    expect(restart).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('queue closed') }));
  });
});
