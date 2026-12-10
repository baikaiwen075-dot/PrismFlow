import { expect, it, vi } from 'vitest';
import {
  acquireInstanceLock, buildRelaunchAsAdminCommand, hasElevatedTakeoverFlag, shouldYieldToElevatedInstance,
} from '../main/services/elevation';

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

  const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(3000);
  try {
    request.mockClear();
    await expect(acquireInstanceLock(request, { elevated: false, takeoverElevated: true })).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
  }
});

it('quotes executable, working directory and arguments for a single RunAs invocation', () => {
  const command = buildRelaunchAsAdminCommand(
    "C:\\Program Files\\O'Brien\\PrismFlow.exe",
    ['.', '--arg=a"b', "literal'$(ignored)", 'C:\\with space\\', '', '--takeover-elevated'],
    "C:\\O'Brien\\desktop",
  );
  expect(command).toBe(
    "Start-Process -Verb RunAs -FilePath 'C:\\Program Files\\O''Brien\\PrismFlow.exe'" +
    " -WorkingDirectory 'C:\\O''Brien\\desktop'" +
    " -ArgumentList '\".\" \"--arg=a\\\"b\" \"literal''$(ignored)\" \"C:\\with space\\\\\" \"\" \"--takeover-elevated\"'",
  );
});
