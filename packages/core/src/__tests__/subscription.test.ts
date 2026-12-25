import { Buffer } from 'node:buffer';
import { assert, describe, expect, it } from 'vitest';
import { parseSubscriptionContentAsync } from '../parsers/subscription-async.js';
import { parseSubscriptionContent, parseSubscriptionUserInfo } from '../parsers/subscription.js';

const uuid = '00000000-0000-4000-8000-000000000001';
const link = 'socks5://proxy.example.com:1080#%E8%8A%82%E7%82%B9';

describe('parseSubscriptionContent', () => {
  it('imports plain URI lists, keeping line numbers and redacting rejected data', () => {
    const input = ['\uFEFF', '# subscription', link, 'trojan://synthetic-secret@example.com:99999'].join('\r\n');
    const result = parseSubscriptionContent(input, 'group');
    expect(result.format).toBe('plain-uri');
    expect(result.nodes).toMatchObject([
      { name: '节点', server: 'proxy.example.com', protocol: 'socks', groupId: 'group', port: 1080 },
    ]);
    expect(result.errors).toEqual([expect.stringMatching(/^Line 4:/)]);
    expect(result.errors.join()).not.toContain('synthetic-secret');
  });

  it('accepts URL-safe unpadded Base64 and whitespace between encoded lines', () => {
    const text = link + '\n# ??? padding';
    const encoded = Buffer.from(text).toString('base64url');
    const result = parseSubscriptionContent(encoded.slice(0, 32) + '\n' + encoded.slice(32));
    expect(result).toMatchObject({
      format: 'base64-uri',
      nodes: [{ protocol: 'socks', port: 1080, groupId: 'manual' }],
      errors: [],
    });
  });

  it('reads SIP008 fields and reports invalid entries independently', () => {
    const result = parseSubscriptionContent(JSON.stringify({
      version: 1,
      servers: [
        null,
        { remarks: 'Shadowsocks', server: '[2001:db8::10]', server_port: 8443,
          method: 'aes-128-gcm', password: 'fake:pass', plugin: 'obfs-local', plugin_opts: 'obfs=http' },
        { remarks: 'missing password', server: 'example.com', server_port: 443, method: 'aes-256-gcm' },
      ],
    }), 'sip008');
    expect(result.format).toBe('sip008');
    expect(result.nodes).toMatchObject([{
      name: 'Shadowsocks', groupId: 'sip008', protocol: 'shadowsocks', server: '2001:db8::10', port: 8443,
      method: 'aes-128-gcm', password: 'fake:pass', plugin: 'obfs-local', pluginOpts: 'obfs=http',
    }]);
    expect(result.errors).toEqual([
      'servers[1]: Expected a proxy configuration object',
      'servers[3]: Missing or invalid password',
    ]);
  });

  it('reads Clash/Mihomo protocols, TLS and transport options', () => {
    const yaml = [
      '---',
      'proxies:',
      '  - name: Reality',
      '    type: vless',
      '    server: reality.example.com',
      '    port: 443',
      '    uuid: ' + uuid,
      '    flow: xtls-rprx-vision',
      '    tls: true',
      '    servername: tls.example.com',
      '    client-fingerprint: chrome',
      '    skip-cert-verify: false',
      "    reality-opts: { public-key: fake-public-key, short-id: '1234' }",
      '  - name: WebSocket',
      '    type: vmess',
      "    port: '443'",
      '    server: vmess.example.com',
      '    uuid: ' + uuid,
      '    alterId: 0',
      '    cipher: auto',
      '    network: ws',
      '    tls: true',
      '    ws-opts:',
      "      path: '/ws,1'",
      '      headers: { Host: ws.example.com, X-Test: fake }',
      '  - name: gRPC',
      '    type: trojan',
      '    server: grpc.example.com',
      '    port: 443',
      '    password: fake-password',
      '    sni: grpc-tls.example.com',
      '    alpn: [h2]',
      '    network: grpc',
      '    grpc-opts: { grpc-service-name: fake-service }',
      '  - {name: SS, type: ss, server: ss.example.com, port: 8388, cipher: aes-128-gcm, password: fake, plugin: obfs, plugin-opts: {mode: tls, host: obfs.example.com}}',
      '  - {name: HY2, type: hysteria2, server: hy2.example.com, port: 443, password: fake, obfs: salamander, obfs-password: fake-obfs, up: 5 Mbps, down: 20, skip-cert-verify: true}',
      '  - {name: TUIC, type: tuic, server: tuic.example.com, port: 443, uuid: ' + uuid + ', password: fake, congestion-controller: bbr, udp-relay-mode: native, reduce-rtt: true, disable-sni: true}',
      "  - {name: WG, type: wireguard, server: wg.example.com, port: 51820, ip: 192.0.2.1, ipv6: '2001:db8::1', private-key: fake-private-key, public-key: fake-peer-key, pre-shared-key: fake-psk, reserved: AQL/, mtu: 1420, allowed-ips: ['192.0.2.0/24'], persistent-keepalive: 15}",
      '  - {name: SOCKS, type: socks5, server: socks.example.com, port: 1080, username: fake-user, password: fake-password}',
      '  - {name: HTTP, type: http, server: http.example.com, port: 443, tls: true, username: fake-user}',
    ].join('\n');
    const result = parseSubscriptionContent(yaml);
    expect(result).toMatchObject({
      format: 'clash-yaml',
      errors: [],
      nodes: [
        { protocol: 'vless', uuid, flow: 'xtls-rprx-vision', tls: {
          enabled: true, serverName: 'tls.example.com', fingerprint: 'chrome', insecure: false,
          reality: { publicKey: 'fake-public-key', shortId: '1234' },
        } },
        { protocol: 'vmess', alterId: 0, security: 'auto', transport: {
          type: 'ws', host: 'ws.example.com', path: '/ws,1', headers: { Host: 'ws.example.com', 'X-Test': 'fake' },
        } },
        { protocol: 'trojan', tls: { enabled: true, alpn: ['h2'], serverName: 'grpc-tls.example.com' },
          transport: { type: 'grpc', serviceName: 'fake-service' } },
        { protocol: 'shadowsocks', plugin: 'obfs-local', pluginOpts: 'obfs=tls;obfs-host=obfs.example.com' },
        { protocol: 'hysteria2', obfs: 'salamander', obfsPassword: 'fake-obfs', upMbps: 5, downMbps: 20,
          tls: { enabled: true, insecure: true } },
        { protocol: 'tuic', congestionControl: 'bbr', udpRelayMode: 'native', zeroRttHandshake: true,
          tls: { enabled: true, disableSni: true } },
        { protocol: 'wireguard', privateKey: 'fake-private-key', peerPublicKey: 'fake-peer-key', preSharedKey: 'fake-psk',
          localAddress: ['192.0.2.1/32', '2001:db8::1/128'], reserved: [1, 2, 255], mtu: 1420,
          allowedIps: ['192.0.2.0/24'], persistentKeepaliveInterval: 15 },
        { protocol: 'socks', version: '5', username: 'fake-user', password: 'fake-password' },
        { protocol: 'http', username: 'fake-user', tls: { enabled: true } },
      ],
    });
  });

  it('imports sing-box protocols and ignores routing-only outbounds', () => {
    const result = parseSubscriptionContent(JSON.stringify({
      outbounds: [
        { type: 'direct', tag: 'direct' },
        { type: 'selector', tag: 'select' },
        { type: 'vless', tag: 'Reality WS', server: 'example.com', server_port: 443, uuid,
          tls: { enabled: true, server_name: 'tls.example.com', alpn: ['h2'],
            utls: { enabled: true, fingerprint: 'firefox' }, reality: { enabled: true, public_key: 'fake-public-key' } },
          transport: { type: 'ws', path: '/ws', headers: { host: ['ws.example.com'] } } },
        { type: 'hysteria2', tag: 'HY2', server: 'example.com', server_port: 443,
          password: 'fake', obfs: { type: 'salamander', password: 'fake-obfs' }, up_mbps: 2 },
        { type: 'wireguard', tag: 'Legacy', server: 'example.com', server_port: 51820,
          private_key: 'legacy-private', peer_public_key: 'legacy-public', local_address: ['192.0.2.10/32'] },
      ],
      endpoints: [{ type: 'wireguard', tag: 'Endpoint', private_key: 'endpoint-private', address: ['192.0.2.20/32'],
        peers: [{ address: '2001:db8::5', port: 51820, public_key: 'endpoint-public', reserved: [1, 2, 3],
          allowed_ips: ['192.0.2.0/24', '2001:db8::/32'], persistent_keepalive_interval: 30 }] }],
    }));
    expect(result).toMatchObject({
      format: 'sing-box-json',
      errors: [],
      nodes: [
        { name: 'Reality WS', protocol: 'vless', tls: { enabled: true, serverName: 'tls.example.com',
          fingerprint: 'firefox', reality: { publicKey: 'fake-public-key' } },
          transport: { type: 'ws', host: 'ws.example.com', path: '/ws' } },
        { name: 'HY2', protocol: 'hysteria2', tls: { enabled: true }, obfs: 'salamander', obfsPassword: 'fake-obfs', upMbps: 2 },
        { name: 'Legacy', protocol: 'wireguard', server: 'example.com', peerPublicKey: 'legacy-public', localAddress: ['192.0.2.10/32'] },
        { name: 'Endpoint', protocol: 'wireguard', server: '2001:db8::5', peerPublicKey: 'endpoint-public',
          reserved: [1, 2, 3], allowedIps: ['192.0.2.0/24', '2001:db8::/32'], persistentKeepaliveInterval: 30 },
      ],
    });
  });

  it.each([
    ['clash-yaml', [
      'proxies:',
      '  - {type: hysteria2, server: hy2.example.com, port: 443, password: fake, obfs: none, sni: tls.example.com, alpn: [h3], skip-cert-verify: true}',
      '  - {type: vless, server: example.com, port: 443, uuid: ' + uuid + ', flow: none, encryption: NONE, tls: true, client-fingerprint: " None "}',
      '  - {type: ss, server: ss.example.com, port: 8388, cipher: none, password: "", plugin: none, plugin-opts: {mode: tls}}',
    ].join('\n')],
    ['sing-box-json', JSON.stringify({
      outbounds: [
        { type: 'hysteria2', server: 'hy2.example.com', server_port: 443, password: 'fake',
          obfs: { type: 'NONE', password: 'stray' },
          tls: { enabled: true, server_name: 'tls.example.com', alpn: ['h3'], insecure: true } },
        { type: 'vless', server: 'example.com', server_port: 443, uuid, flow: ' None ', encryption: ' NONE ',
          tls: { enabled: true, utls: { enabled: true, fingerprint: 'none' } } },
        { type: 'shadowsocks', server: 'ss.example.com', server_port: 8388, method: 'none',
          password: '', plugin: ' NONE ', plugin_opts: 'obfs=tls' },
      ],
    })],
  ])('clears disabled options in %s while preserving TLS and the Shadowsocks none cipher', (format, input) => {
    const { nodes, errors, format: detectedFormat } = parseSubscriptionContent(input);
    expect(detectedFormat).toBe(format);
    expect(errors).toEqual([]);
    expect(nodes).toHaveLength(3);
    const [hy2, vless, ss] = nodes;
    assert(hy2.protocol === 'hysteria2' && vless.protocol === 'vless' && ss.protocol === 'shadowsocks');
    expect(hy2.tls).toMatchObject({ enabled: true, serverName: 'tls.example.com', alpn: ['h3'], insecure: true });
    expect(hy2.obfs).toBeUndefined();
    expect(hy2.obfsPassword).toBeUndefined();
    expect(vless.flow).toBeUndefined();
    expect(vless.encryption).toBe('none');
    expect(vless.tls?.enabled).toBe(true);
    expect(vless.tls?.fingerprint).toBeUndefined();
    expect(ss).toMatchObject({ method: 'none', password: '' });
    expect(ss.plugin).toBeUndefined();
    expect(ss.pluginOpts).toBeUndefined();
  });

  it('keeps valid entries alongside unsupported transports and SOCKS variants', () => {
    const result = parseSubscriptionContent([
      'proxies:',
      '  - {type: socks5, server: socks.example.com, port: 1080, tls: true}',
      '  - {type: socks, server: bad.example.com, port: 1080, version: {toString: null}}',
      '  - {type: vless, server: unsupported.example.com, port: 443, uuid: ' + uuid + ', network: xhttp}',
      '  - type: vmess',
      '    server: upgrade.example.com',
      '    port: 443',
      '    uuid: ' + uuid,
      '    network: ws',
      '    ws-opts: {v2ray-http-upgrade: true, path: /upgrade, headers: {Host: host.example.com}}',
    ].join('\n'));
    expect(result.nodes).toMatchObject([
      { protocol: 'vmess', transport: { type: 'httpupgrade', host: 'host.example.com', path: '/upgrade' } },
    ]);
    expect(result.errors).toEqual([
      'proxies[1]: SOCKS over TLS is unsupported by sing-box',
      'proxies[2]: Unsupported SOCKS version',
      'proxies[3]: Unsupported transport',
    ]);
  });

  it('preserves sing-box TLS public-key pins and WebSocket early data while rejecting Clash leaf cert pins', () => {
    const pin = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const sb = parseSubscriptionContent(JSON.stringify({
      outbounds: [{
        type: 'vless', tag: 'Pinned WS', server: 'example.com', server_port: 443, uuid,
        tls: { enabled: true, server_name: 'tls.example.com', insecure: true, certificate_public_key_sha256: [pin] },
        transport: { type: 'ws', path: '/ws', max_early_data: 2048, early_data_header_name: 'Sec-WebSocket-Protocol' },
      }],
    }));
    expect(sb.errors).toEqual([]);
    expect(sb.nodes).toMatchObject([{
      tls: { enabled: true, insecure: true, certificatePublicKeySha256: [pin] },
      transport: { type: 'ws', path: '/ws', maxEarlyData: 2048, earlyDataHeaderName: 'Sec-WebSocket-Protocol' },
    }]);

    const clashPinned = parseSubscriptionContent([
      'proxies:',
      '  - {name: Pinned, type: hysteria2, server: hy2.example.com, port: 443, password: fake, skip-cert-verify: true, fingerprint: abcdef}',
    ].join('\n'));
    expect(clashPinned.nodes).toEqual([]);
    expect(clashPinned.errors).toEqual(['proxies[1]: TLS certificate pinning (fingerprint) is unsupported by sing-box']);
  });

  it('returns actionable errors for malformed structured subscriptions and unknown input', () => {
    expect(parseSubscriptionContent('proxies: [')).toMatchObject({ format: 'clash-yaml', nodes: [], errors: [expect.any(String)] });
    expect(parseSubscriptionContent('{"outbounds":null}')).toEqual({ format: 'sing-box-json', nodes: [], errors: ['outbounds must be an array'] });
    expect(parseSubscriptionContent('ordinary text')).toMatchObject({ format: 'unknown', nodes: [], errors: [expect.any(String)] });
    expect(parseSubscriptionContent('   ')).toMatchObject({ format: 'unknown', nodes: [], errors: [expect.any(String)] });
  });
});

describe('parseSubscriptionUserInfo', () => {
  it('reads whole-byte counters and preserves the Unix-seconds expiry', () => {
    expect(parseSubscriptionUserInfo('upload=42; download=100; total=9000; expire=1900000000')).toEqual({
      upload: 42, download: 100, total: 9000, expire: 1900000000,
    });
  });

  it('ignores unknown keys and invalid values while keeping valid zero and partial data', () => {
    expect(parseSubscriptionUserInfo(' UPLOAD = 0 ; Download = -10; total=9007199254740993; expire=42; arbitrary=x')).toEqual({
      upload: 0, download: 0, total: 0, expire: 42,
    });
    expect(parseSubscriptionUserInfo('upload=NaN;total=1.5;extra=4')).toBeUndefined();
    expect(parseSubscriptionUserInfo(null)).toBeUndefined();
    expect(parseSubscriptionUserInfo()).toBeUndefined();
  });
});

describe('parseSubscriptionContentAsync', () => {
  it.each([
    ['plain-uri', link],
    ['base64-uri', Buffer.from(link).toString('base64')],
    ['sing-box-json', '{"outbounds":[{"type":"socks","server":"example.com","server_port":1080}]}'],
    ['clash-yaml', '{"proxies":[{"name":"mock","type":"socks5","server":"example.com","port":1080}]}'],
    ['clash-yaml', 'proxies:\n  - { name: mock, type: socks5, server: example.com, port: 1080 }'],
    ['clash-yaml', '{proxies: [{name: mock, type: socks5, server: example.com, port: 1080}]}'],
  ])('parses %s and preserves the selected group', async (format, input) => {
    expect(await parseSubscriptionContentAsync(input, 'mock')).toMatchObject({
      format, nodes: [{ protocol: 'socks', groupId: 'mock', port: 1080 }], errors: [],
    });
  });

  it.each(['   ', 'proxies: [', 'unknown format'])('returns the same errors as the sync parser for %j', async (input) => {
    expect(await parseSubscriptionContentAsync(input)).toEqual(parseSubscriptionContent(input));
  });
});
