import type { AppSettings } from '@prismflow/core';

export interface ActiveCore {
  nodeId: string;
  config: string;
  settings: AppSettings;
}

interface ResumeMonitor {
  on(event: 'resume', listener: () => void): void;
  removeListener(event: 'resume', listener: () => void): void;
}

interface RecoveryOptions {
  signal: AbortSignal;
  queue(work: () => Promise<void>): Promise<void>;
  current(): ActiveCore | undefined;
  restart(session: ActiveCore): Promise<void>;
  report(error: Error): void;
}

export function watchPowerResume(monitor: ResumeMonitor, options: RecoveryOptions) {
  const { signal, queue, current, restart, report } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued: ActiveCore | undefined;

  function cancel(): void {
    clearTimeout(timer);
    timer = undefined;
    queued = undefined;
  }

  async function refresh(session: ActiveCore): Promise<void> {
    timer = undefined;
    queued = session;
    try {
      await queue(async () => {
        // A stop, crash or manual reconnect can win the queue during the delay.
        if (!signal.aborted && queued === session && current() === session) await restart(session);
      });
    } catch (error) {
      if (!signal.aborted) {
        const reason = error instanceof Error ? error.message : String(error);
        report(new Error(`sing-box restart after Windows resume failed: ${reason}`));
      }
    } finally {
      if (queued === session) queued = undefined;
    }
  }

  function resume(): void {
    const session = current();
    if (!session || queued || signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(session), 1500);
  }

  if (!signal.aborted) {
    monitor.on('resume', resume);
    signal.addEventListener('abort', () => {
      cancel();
      monitor.removeListener('resume', resume);
    }, { once: true });
  }
  return { cancel };
}
