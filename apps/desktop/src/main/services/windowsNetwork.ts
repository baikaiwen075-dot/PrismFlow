import { resolveWinInetHelperPath, runWinInetHelper } from './windowsSystemProxy';

interface WindowsNetworkOptions {
  platform?: NodeJS.Platform;
  resolveHelper?: () => string | undefined;
  runHelper?: (helperPath: string, command: 'default-interface') => Promise<string>;
}

export async function resolveWindowsDefaultInterface({
  platform = process.platform, resolveHelper = resolveWinInetHelperPath, runHelper = runWinInetHelper,
}: WindowsNetworkOptions = {}): Promise<string | undefined> {
  if (platform !== 'win32') return undefined;
  try {
    const helper = resolveHelper();
    if (!helper) return undefined;
    const output = await runHelper(helper, 'default-interface');
    const name = output.split(/\r?\n/, 1)[0]?.trim();
    return name && !/[\x00-\x1f\x7f]/.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}
