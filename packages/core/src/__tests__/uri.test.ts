import { Buffer } from 'node:buffer';
import { assert, describe, expect, it } from 'vitest';
import { parseProxyUri, parseProxyUris, serializeProxyUri } from '../parsers/uri.js';
import type { ProxyNode } from '../types.js';

const uuid = '00000000-0000-4000-8000-000000000001';
const secureVmess = {
  v: '2', ps: 'VMess 测试', add: '[2001:db8::3]', port: '443', id: uuid, aid: '4', scy: 'auto',
  net: 'grpc', type: 'multi', host: 'rpc.example.com', path: 'test/service',
  tls: 'tls', sni: 'tls.example.com', alpn: 'h2,http/1.1', fp: 'firefox',
};
const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

function connectionFields(node: ProxyNode) {
  const { id, rawUri, createdAt, updatedAt, ...fields } = node;
  expect(id).toBeTruthy();
  expect(rawUri).toBeTruthy();
  expect(updatedAt).toBeGreaterThanOrEqual(createdAt);
  return fields;
}

describe('proxy share links', () => {
  const fixtures = [
    {
      name: 'VLESS Vision over Reality and IPv6',
      uri: `vless://${uuid}@[2001:db8::1]:443?security=reality&flow=xtls-rprx-vision&encryption=none&sni=tls.example.com&pbk=fake-public-key&sid=abcd&fp=chrome&alpn=h2,http%2F1.1&allowInsecure=0&type=tcp#%E6%B5%8B%E8%AF%95%20%2B`,
      fields: {
        protocol: 'vless', uuid, server: '2001:db8::1', port: 443, name: '测试 +',
        flow: 'xtls-rprx-vision', encryption: 'none', transport: { type: 'tcp' },
        tls: { enabled: true, serverName: 'tls.example.com', insecure: false, alpn: ['h2', 'http/1.1'], fingerprint: 'chrome', reality: { publicKey: 'fake-public-key', shortId: 'abcd' } },
      },
    },
    {
      name: 'VMess v2rayN JSON (unpadded Base64URL)',
      uri: `vmess://${base64(JSON.stringify(secureVmess))}`,
      fields: {
        protocol: 'vmess', uuid, alterId: 4, security: 'auto', transportHeaderType: 'multi', server: '2001:db8::3', name: 'VMess 测试',
        transport: { type: 'grpc', host: 'rpc.example.com', serviceName: 'test/service' },
        tls: { enabled: true, serverName: 'tls.example.com', alpn: ['h2', 'http/1.1'], fingerprint: 'firefox' },
      },
    },
    {
      name: 'VMess standard URI',
      uri: `vmess://${uuid}@Proxy.Example.com:443?encryption=aes-128-gcm&security=tls&type=ws&host=front.example.com&path=%2Ftest%3Fx%3Da%2Bb#Standard`,
      fields: { protocol: 'vmess', uuid, server: 'proxy.example.com', security: 'aes-128-gcm', transport: { type: 'ws', host: 'front.example.com', path: '/test?x=a+b' }, tls: { enabled: true } },
    },
    {
      name: 'Trojan over gRPC and Reality',
      uri: 'trojan://p%3Aa%2Fs%23s@proxy.example.com:8443?security=reality&sni=front.example.com&pbk=fake-key&sid=ab&fp=chrome&allowInsecure=true&alpn=h2&type=grpc&serviceName=hello%2Fworld#Trojan',
      fields: {
        protocol: 'trojan', password: 'p:a/s#s', transport: { type: 'grpc', serviceName: 'hello/world' },
        tls: { enabled: true, reality: { publicKey: 'fake-key', shortId: 'ab' }, serverName: 'front.example.com', fingerprint: 'chrome', insecure: true, alpn: ['h2'] },
      },
    },
    {
      name: 'Shadowsocks SIP002 and plugin options',
      uri: `ss://${base64('aes-128-gcm:🔒:%@/ 价')}@[2001:db8::2]:8388/?plugin=v2ray-plugin%3Btls%3Bhost%3Dfront.example.com#SS%20plugin`,
      fields: { protocol: 'shadowsocks', method: 'aes-128-gcm', password: '🔒:%@/ 价', server: '2001:db8::2', plugin: 'v2ray-plugin', pluginOpts: 'tls;host=front.example.com' },
    },
    {
      name: 'Shadowsocks full Base64 with @ in the password',
      uri: `ss://${Buffer.from('aes-256-gcm:demo@pass@[2001:db8::2]:8080').toString('base64')}#Legacy`,
      fields: { protocol: 'shadowsocks', method: 'aes-256-gcm', password: 'demo@pass', server: '2001:db8::2', port: 8080 },
    },
    {
      name: 'Shadowsocks 2022 SIP002 plain userinfo',
      uri: 'ss://2022-blake3-aes-128-gcm:fake%2Bkey%3D@ss.example.com:8388#SS2022',
      fields: { protocol: 'shadowsocks', method: '2022-blake3-aes-128-gcm', password: 'fake+key=' },
    },
    {
      name: 'Hysteria 2 with bandwidth and obfuscation',
      uri: 'hysteria2://user:test%2Bpass@hy2.example.com/?sni=front.example.com&insecure=1&obfs=salamander&obfs-password=demo%25pass&alpn=h3&upmbps=20&downmbps=40.5#HY2',
      fields: {
        protocol: 'hysteria2', port: 443, password: 'user:test+pass', obfs: 'salamander', obfsPassword: 'demo%pass', upMbps: 20, downMbps: 40.5,
        tls: { enabled: true, insecure: true, serverName: 'front.example.com', alpn: ['h3'] },
      },
    },
    {
      name: 'TUIC with colon and plus in the password',
      uri: `tuic://${uuid}:p%3Aas%2Bs@tuic.example.com:443?congestion_control=bbr&udp_relay_mode=native&sni=front.example.com&alpn=h3&allow_insecure=true&disable_sni=1&zero_rtt_handshake=0#TUIC`,
      fields: {
        protocol: 'tuic', uuid, password: 'p:as+s', congestionControl: 'bbr', udpRelayMode: 'native', zeroRttHandshake: false,
        tls: { enabled: true, serverName: 'front.example.com', alpn: ['h3'], insecure: true, disableSni: true },
      },
    },
    {
      name: 'WireGuard with repeated addresses and Base64 keys',
      uri: 'wg://private%2Bkey%3D@wg.example.com:51820?publickey=fake+peer%3D&psk=fake%2Bpsk&address=192.0.2.1%2F32&address=2001%3Adb8%3A%3A8%2F128&reserved=0,16,255&mtu=1420&allowed_ips=192.0.2.0%2F24&persistent_keepalive_interval=25#WG',
      fields: {
        protocol: 'wireguard', privateKey: 'private+key=', peerPublicKey: 'fake+peer=', preSharedKey: 'fake+psk',
        localAddress: ['192.0.2.1/32', '2001:db8::8/128'], reserved: [0, 16, 255], mtu: 1420,
        allowedIps: ['192.0.2.0/24'], persistentKeepaliveInterval: 25,
      },
    },
    {
      name: 'SOCKS with credentials',
      uri: 'socks5://demo%3Auser:p%40ss%25@[::1]:1080#SOCKS',
      fields: { protocol: 'socks', username: 'demo:user', password: 'p@ss%', version: '5', server: '::1' },
    },
    {
      name: 'SOCKS v2rayN Base64 credentials',
      uri: `socks://${base64('demo:pass%:@')}@proxy.example.com:1080#Legacy`,
      fields: { protocol: 'socks', username: 'demo', password: 'pass%:@', version: '5' },
    },
    {
      name: 'HTTP with default port',
      uri: 'http://proxy.example.com',
      fields: { protocol: 'http', port: 80, name: 'proxy.example.com:80' },
    },
    {
      name: 'HTTPS proxy with explicit non-default port',
      uri: 'https://demo-user:fake%23pass@proxy.example.com:8443?sni=tls.example.com&allowInsecure=0&alpn=h2#HTTPS',
      fields: { protocol: 'http', port: 8443, username: 'demo-user', password: 'fake#pass', tls: { enabled: true, serverName: 'tls.example.com', insecure: false, alpn: ['h2'] } },
    },
  ];

  it.each(fixtures)('parses and round trips $name', ({ uri, fields }) => {
    const node = parseProxyUri(uri, 'synthetic-group')!;
    expect(node).toMatchObject({ ...fields, groupId: 'synthetic-group', rawUri: uri });
    const restored = parseProxyUri(serializeProxyUri(node), 'synthetic-group')!;
    expect(restored).toBeTruthy();
    expect(connectionFields(restored)).toEqual(connectionFields(node));
    expect(restored.id).not.toBe(node.id);
  });

  it.each([
    'hy2://fake@example.com:443?obfs=none&sni=www.bing.com&insecure=1&alpn=h3',
    'hysteria2://fake@example.com:443?obfs=%20None%20&obfs-password=stray&sni=www.bing.com&insecure=1&alpn=h3',
    'hy2://fake@example.com:443?obfs=%20&obfsPassword=stray&sni=www.bing.com&insecure=1&alpn=h3',
  ])('omits disabled obfuscation and stray passwords from %s', (uri) => {
    const node = parseProxyUri(uri);
    assert(node?.protocol === 'hysteria2');
    expect(node.obfs).toBeUndefined();
    expect(node.obfsPassword).toBeUndefined();
    expect(node.tls).toMatchObject({ enabled: true, serverName: 'www.bing.com', insecure: true, alpn: ['h3'] });
    const link = serializeProxyUri({ ...node, obfs: ' NONE ', obfsPassword: 'stray' });
    expect(link).not.toMatch(/[?&]obfs(?:-password)?=/i);
    expect(connectionFields(parseProxyUri(link)!)).toEqual(connectionFields(node));
  });

  it.each(['Salamander', 'GeCkO', 'unsupported'])('preserves normalized obfs %s for validation', (obfs) => {
    const node = parseProxyUri(`hy2://fake@example.com?obfs=%20${obfs}%20&obfs-password=FakeCase`);
    expect(node).toMatchObject({ obfs: obfs.toLowerCase(), obfsPassword: 'FakeCase' });
  });

  it('does not infer TLS settings from a disabled VLESS fingerprint', () => {
    const node = parseProxyUri(`vless://${uuid}@example.com:443?flow=none&fp=none`);
    assert(node?.protocol === 'vless');
    expect(node.flow).toBeUndefined();
    expect(node.tls).toBeUndefined();
    expect(serializeProxyUri(node)).not.toContain('?');
  });

  it.each(['none', '%20NONE%20', '%20', ''])('omits disabled VLESS flow and TLS fingerprint "%s"', (value) => {
    const node = parseProxyUri(`vless://${uuid}@example.com:443?flow=${value}&fp=${value}&security=tls&encryption=NONE`);
    assert(node?.protocol === 'vless');
    expect(node.flow).toBeUndefined();
    expect(node.encryption).toBe('none');
    expect(node.tls?.enabled).toBe(true);
    expect(node.tls?.fingerprint).toBeUndefined();
    const link = serializeProxyUri({ ...node, flow: 'None', tls: { enabled: true, fingerprint: ' NONE ' } });
    expect(link).not.toMatch(/[?&](flow|fp)=/);
    expect(connectionFields(parseProxyUri(link)!)).toEqual(connectionFields(node));
  });

  it.each(['none', '%20None%20%3Btls', '%20%3Btls', '%3Btls'])('drops disabled SS plugin "%s" but keeps method none', (value) => {
    const node = parseProxyUri(`ss://${base64('none:')}@example.com:8388/?plugin=${value}`);
    assert(node?.protocol === 'shadowsocks');
    expect(node).toMatchObject({ method: 'none', password: '' });
    expect(node.plugin).toBeUndefined();
    expect(node.pluginOpts).toBeUndefined();
    const link = serializeProxyUri({ ...node, plugin: ' none ', pluginOpts: 'tls' });
    expect(link).not.toContain('plugin=');
    expect(connectionFields(parseProxyUri(link)!)).toEqual(connectionFields(node));
  });

  it('omits disabled fingerprints from VMess JSON without stripping security none', () => {
    const node = parseProxyUri('vmess://' + base64(JSON.stringify({ ...secureVmess, fp: 'none', scy: 'none' })));
    assert(node?.protocol === 'vmess');
    expect(node.security).toBe('none');
    expect(node.tls?.fingerprint).toBeUndefined();
    const link = serializeProxyUri({ ...node, tls: { enabled: true, fingerprint: ' NONE ' } });
    const json = Buffer.from(link.slice('vmess://'.length), 'base64').toString();
    expect(JSON.parse(json)).not.toHaveProperty('fp');
  });

  it.each(['ws', 'http', 'httpupgrade'])('preserves VLESS transport %s', (type) => {
    const node = parseProxyUri(`vless://${uuid}@example.com:1234?type=${type}&path=%2Ftest&host=front.example.com&headers=%7B%22X-Test%22%3A%22demo%22%7D`)!;
    expect(node.transport).toEqual({ type, path: '/test', host: 'front.example.com', headers: { 'X-Test': 'demo' } });
    expect(parseProxyUri(serializeProxyUri(node))?.transport).toEqual(node.transport);
  });

  it.each([
    'upmbps=50&downmbps=200',
    'upMbps=50MbPs&downMbps=200MBPS',
    'up_mbps=50%20mbps&down_mbps=200',
    'up=50mbps&down=200mbps',
  ])('imports Hysteria2 bandwidth options %s', (query) => {
    expect(parseProxyUri(`hy2://mock-pass@example.com?${query}`))
      .toMatchObject({ protocol: 'hysteria2', upMbps: 50, downMbps: 200 });
  });

  it('rejects Hysteria2 URIs with pinSHA256 instead of silently dropping certificate pinning', () => {
    const uri = 'hy2://mock-pass@example.com:443?insecure=1&pinSHA256=AA:BB:CC:DD#PinnedHY2';
    expect(parseProxyUri(uri)).toBeNull();
    const batch = parseProxyUris(uri);
    expect(batch.nodes).toEqual([]);
    expect(batch.errors).toEqual([{
      line: 1, raw: uri, reason: 'Hysteria2 certificate pinning (pinSHA256) is unsupported by sing-box',
    }]);
  });

  it('imports TUIC congestion control and UDP relay aliases', () => {
    expect(parseProxyUri(`tuic://${uuid}:mock-pass@example.com?cc=reno&udp-relay-mode=quic`))
      .toMatchObject({ protocol: 'tuic', congestionControl: 'reno', udpRelayMode: 'quic' });
  });

  it.each([['allowInsecure', true], ['skip-cert-verify', '1'], ['skip_cert_verify', true], ['verify_cert', false]])(
    'imports v2rayN TCP HTTP JSON with %s, padding, and whitespace',
    (flag, value) => {
      const payload = Buffer.from(JSON.stringify({
        id: ' ' + uuid + ' ', add: ' Example.com ', port: ' 443 ', ps: '香港测试',
        net: '', type: 'http', host: 'front.example.com', path: '/proxy', headers: null,
        security: 'aes-128-gcm', alterId: 0, tls: true, alpn: ['h2', 'http/1.1'], [flag]: value,
      })).toString('base64');
      const fields = {
        protocol: 'vmess', uuid, server: 'example.com', port: 443, name: '香港测试', alterId: 0,
        security: 'aes-128-gcm', transportHeaderType: 'http',
        transport: { type: 'tcp', path: '/proxy', host: 'front.example.com' },
        tls: { enabled: true, insecure: true, alpn: ['h2', 'http/1.1'] },
      };
      expect(parseProxyUri('vmess://' + payload.replace(/(.{48})/g, '$1 \n'))).toMatchObject(fields);
      expect(parseProxyUri('vmess://' + encodeURIComponent(payload))).toMatchObject(fields);
    },
  );

  it('imports 3x-ui WebSocket and Shadowrocket Base64 authority links', () => {
    const ws = { type: 'ws', path: '/ws?ed=2048', host: 'front.example.com' };
    const json = { ...secureVmess, net: 'ws', type: 'none', tls: '1', host: ws.host, path: ws.path };
    expect(parseProxyUri('vmess://' + base64(JSON.stringify(json)))).toMatchObject({
      transport: ws, tls: { enabled: true, alpn: ['h2', 'http/1.1'] },
    });
    const shadowrocket = base64(`chacha20-poly1305:${uuid}@[2001:db8::1]:8443`);
    const uri = `vmess://${shadowrocket}?remarks=%E6%B5%8B%E8%AF%95&obfs=websocket&host=front.example.com&path=%2Fws%3Fed%3D2048&tls=1`;
    const node = parseProxyUri(uri)!;
    expect(node).toMatchObject({
      uuid, security: 'chacha20-poly1305', server: '2001:db8::1', port: 8443, name: '测试',
      transport: ws, tls: { enabled: true },
    });
    expect(connectionFields(parseProxyUri(serializeProxyUri(node))!)).toEqual(connectionFields(node));
  });

  it.each(['xhttp', 'splithttp'])('reports unsupported VMess %s transport', (net) => {
    const raw = 'vmess://' + base64(JSON.stringify({ ...secureVmess, net }));
    expect(parseProxyUris(raw).errors).toEqual([{
      line: 1, raw, reason: 'XHTTP (SplitHTTP) is unsupported by sing-box',
    }]);
  });

  it('supports additional standard VMess authentication encodings', () => {
    expect(parseProxyUri(`vmess://${base64(`${uuid}:3`)}@example.com:1234?network=ws&wsPath=%2Ftest&tls=1&tlsServerName=front.example.com`)).toMatchObject({
      uuid, alterId: 3, transport: { type: 'ws', path: '/test' }, tls: { enabled: true, serverName: 'front.example.com' },
    });
    expect(parseProxyUri(`vmess://${base64(`auto:${uuid}`)}@example.com:1234`)).toMatchObject({ uuid, security: 'auto' });
  });

  it('parses the WireGuard query aliases and valid empty SOCKS credentials', () => {
    expect(parseProxyUri('wireguard://wg.example.com:51820?privateKey=fake+private&publicKey=fake+peer&address=192.0.2.1%2F32')).toMatchObject({
      protocol: 'wireguard', privateKey: 'fake+private', peerPublicKey: 'fake+peer', localAddress: ['192.0.2.1/32'],
    });
    expect(parseProxyUri('socks://example.com:1080')).toMatchObject({ protocol: 'socks', version: '5', username: undefined, password: undefined });
  });

  it('keeps one-based diagnostics and skips comments and empty lines', () => {
    const good = `vless://${uuid}@example.com:1234#OK`;
    const result = parseProxyUris(`\uFEFF # Lines\r\n${good}\r\n\r\nunknown://example.com:443\r\n  not a URL  \r\nss://bad-data`, 'batch');
    expect(result.nodes).toEqual([expect.objectContaining({ name: 'OK', groupId: 'batch' })]);
    expect(result.errors).toEqual([
      { line: 4, raw: 'unknown://example.com:443', reason: 'Unsupported proxy protocol' },
      { line: 5, raw: '  not a URL  ', reason: 'Expected a share link' },
      { line: 6, raw: 'ss://bad-data', reason: 'Invalid or incomplete proxy settings' },
    ]);
  });

  it('reports incomplete Reality links without including credentials in the reason', () => {
    const raw = `vless://${uuid}@example.com:443?security=reality`;
    expect(parseProxyUris(raw).errors).toEqual([{ raw, line: 1, reason: 'Missing Reality public key' }]);
  });

  it.each([
    'invalid', 'socks://[::xyz]:1080', 'http://example.com:0', 'http://example.com:65536',
    'https://example.com/subscription', 'trojan://@example.com:443', 'vmess://not-json',
    'ss://YWVzLTEyOC1nY20=@example.com:8388', 'tuic://missing-password@example.com:443',
    'wireguard://example.com:51820?publickey=fake', 'vless://u@example.com:443?security=reality',
    'vless://u@example.com:443?type=quic', 'vless://%E0%A4@example.com:443',
  ])('rejects invalid or unsupported link %s', (uri) => {
    expect(parseProxyUri(uri)).toBeNull();
  });
});
