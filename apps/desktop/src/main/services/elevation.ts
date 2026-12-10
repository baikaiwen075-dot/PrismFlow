import { setTimeout as delay } from 'node:timers/promises';

const takeoverFlag = '--takeover-elevated';

export function hasElevatedTakeoverFlag(args: readonly string[]): boolean {
  return args.includes(takeoverFlag) || args.includes('--elevated');
}

export function shouldYieldToElevatedInstance(
  currentIsAdmin: boolean, args: readonly string[], additionalData: unknown,
): boolean {
  if (currentIsAdmin) return false;
  return hasElevatedTakeoverFlag(args) || (
    typeof additionalData === 'object' && additionalData !== null &&
    'elevated' in additionalData && additionalData.elevated === true
  );
}

interface InstanceData {
  elevated: boolean;
  takeoverElevated: boolean;
}

export async function acquireInstanceLock(
  requestLock: (data: InstanceData) => boolean, data: InstanceData,
): Promise<boolean> {
  const deadline = performance.now() + 3000;
  do {
    if (requestLock(data)) return true;
    if ((!data.elevated && !data.takeoverElevated) || performance.now() + 150 > deadline) return false;
    await delay(150);
  } while (performance.now() <= deadline);
  return false;
}

export function buildRelaunchAsAdminCommand(executable: string, args: readonly string[], cwd: string): string {
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  // Start-Process joins ArgumentList into a single Windows command line.
  const commandLine = [...args.filter((arg) => arg !== takeoverFlag), takeoverFlag].map((arg) =>
    '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"').join(' ');
  return 'Start-Process -Verb RunAs -FilePath ' + quote(executable) +
    ' -WorkingDirectory ' + quote(cwd) + ' -ArgumentList ' + quote(commandLine);
}
