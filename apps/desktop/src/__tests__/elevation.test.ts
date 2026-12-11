import { expect, it, vi } from 'vitest';
import {
  acquireInstanceLock, buildRelaunchAsAdminCommand, hasElevatedTakeoverFlag, shouldYieldToElevatedInstance,
} from '../main/services/elevation';
import { windowsShell } from '../main/services/windowsShell';

it('detects an elevated launch or exact takeover flag only when the primary is non-admin', () => {
  expect(hasElevatedTakeoverFlag(['app', '--takeover-elevated'])).toBe(true);
  expect(hasElevatedTakeoverFlag(['app', '--elevated'])).toBe(true);
  expect(hasElevatedTakeoverFlag(['app', '--takeover-elevated=false'])).toBe(false);
  expect(shouldYieldToElevatedInstance(false, [], { elevated: true })).toBe(true);
  expect(shouldYieldToElevatedInstance(false, ['--takeover-elevated'], null)).toBe(true);
  expect(shouldYieldToElevatedInstance(false, [], { elevated: 'true' })).toBe(false);
  expect(shouldYieldToElevatedInstance(true, ['--takeover-elevated'], { elevated: true })).toBe(false);
});

it('retries a manual elevated launch until the primary releases the lock', async () => {
  const request = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const data = { elevated: true, takeoverElevated: false };
  await expect(acquireInstanceLock(request, data)).resolves.toBe(true);
  expect(request.mock.calls).toEqual([[data], [data]]);
});

it('does not retry the lock for ordinary launches or when the retry deadline passes', async () => {
  const request = vi.fn().mockReturnValue(false);
  await expect(acquireInstanceLock(request, { elevated: false, takeoverElevated: false })).resolves.toBe(false);
  expect(request).toHaveBeenCalledTimes(1);

  const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(15_000);
  try {
    request.mockClear();
    await expect(acquireInstanceLock(request, { elevated: false, takeoverElevated: true })).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
  }
});

it('encodes executable, working directory and arguments safely including curly quotes and brackets', () => {
  const exec = "C:\\Program Files\\O’Brien [v1]\\PrismFlow.exe";
  const cwd = "C:\\O'Brien\\desktop [test]";
  const command = buildRelaunchAsAdminCommand(
    exec,
    ['.', '--arg=a"b', "literal’$(ignored)", 'C:\\with space\\', '', '--takeover-elevated'],
    cwd,
  );
  expect(command).toContain('Start-Process -Verb RunAs -FilePath ');
  expect(command).not.toContain('O’Brien');
  const encoded = [...command.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)]
    .map((match) => Buffer.from(match[1], 'base64').toString('utf8'));
  expect(encoded).toEqual([
    exec,
    cwd,
    '"." "--arg=a\\"b" "literal’$(ignored)" "C:\\with space\\\\" "" "--takeover-elevated"',
  ]);
});

it('resolves an absolute Windows PowerShell executable and trusted working directory', () => {
  expect(windowsShell('D:\\Windows')).toEqual({
    executable: 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    cwd: 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0',
  });
  expect(windowsShell('relative\\path')).toEqual({
    executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    cwd: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
  });
});
