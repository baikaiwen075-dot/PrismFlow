import type { ProxyNode } from '../types.js';

/** Only for optional modes. "none" can be a real cipher or a literal password. */
export function optionalMode(value: unknown): string | undefined {
  const mode = typeof value === 'string' ? value.trim() : undefined;
  return mode && mode.toLowerCase() !== 'none' ? mode : undefined;
}

/** Keep unknown modes for validation, and drop dependent options only when their mode is disabled. */
export function normalizeNodeOptions(node: ProxyNode): ProxyNode {
  if (node.tls?.fingerprint !== undefined) {
    const fingerprint = optionalMode(node.tls.fingerprint);
    if (fingerprint !== node.tls.fingerprint) node = { ...node, tls: { ...node.tls, fingerprint } };
  }
  switch (node.protocol) {
    case 'hysteria2': {
      const obfs = optionalMode(node.obfs)?.toLowerCase();
      const obfsPassword = obfs ? node.obfsPassword : undefined;
      return obfs === node.obfs && obfsPassword === node.obfsPassword ? node : { ...node, obfs, obfsPassword };
    }
    case 'vless': {
      const flow = optionalMode(node.flow);
      const raw = typeof node.encryption === 'string' ? node.encryption.trim() : undefined;
      const encryption = raw?.toLowerCase() === 'none' ? 'none' : raw || undefined;
      return flow === node.flow && encryption === node.encryption ? node : { ...node, flow, encryption };
    }
    case 'shadowsocks': {
      const plugin = optionalMode(node.plugin);
      const pluginOpts = plugin ? node.pluginOpts : undefined;
      return plugin === node.plugin && pluginOpts === node.pluginOpts ? node : { ...node, plugin, pluginOpts };
    }
    default:
      return node;
  }
}
