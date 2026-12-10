import { MANUAL_GROUP_ID } from '../defaults.js';

export function decodeBase64(value: string): string | undefined {
  const input = value.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!input) return undefined;
  try {
    const bytes = Uint8Array.from(atob(input), (character) => character.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function formatHost(server: string): string {
  return server.includes(':') && !server.startsWith('[') ? `[${server}]` : server;
}

export function normalizeEndpoint(server: string, port: string | number): { server: string; port: number } | undefined {
  const host = server.trim();
  if (!host || /[\s/#?@\\]/.test(host) || !/^\d+$/.test(String(port))) return undefined;
  const numericPort = Number(port);
  if (numericPort < 1 || numericPort > 65535) return undefined;

  try {
    const { hostname } = new URL(`http://${formatHost(host)}/`);
    return { server: hostname.replace(/^\[|\]$/g, ''), port: numericPort };
  } catch {
    return undefined;
  }
}

export function nodeFields(
  endpoint: { server: string; port: number },
  name?: string,
  groupId = MANUAL_GROUP_ID,
  rawUri?: string,
) {
  const now = Date.now();
  return {
    ...endpoint,
    id: globalThis.crypto?.randomUUID?.() ?? `${now.toString(36)}-${Math.random().toString(36).slice(2)}`,
    name: name || `${formatHost(endpoint.server)}:${endpoint.port}`,
    groupId,
    ...(rawUri === undefined ? {} : { rawUri }),
    createdAt: now,
    updatedAt: now,
  };
}
