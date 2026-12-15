import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertPublicIp,
  assertUrlIsSafe,
  isPublicIp,
  validateUrlInput,
  type LookupFunction
} from '../src/utils/validators.js';

test('validateUrlInput rejects unsupported protocols', () => {
  assert.throws(() => validateUrlInput('ftp://example.com/file.txt'), /Only HTTP and HTTPS/);
});

test('validateUrlInput rejects embedded credentials', () => {
  assert.throws(() => validateUrlInput('https://user:pass@example.com/private'), /embedded credentials/);
});

test('assertUrlIsSafe rejects localhost and private ranges', async () => {
  await assert.rejects(() => assertUrlIsSafe(new URL('http://localhost:3000/')), /localhost/);
  await assert.rejects(
    () => assertUrlIsSafe(new URL('http://127.0.0.1:3000/')),
    /private or reserved IPv4 ranges/
  );
  await assert.rejects(
    () => assertUrlIsSafe(new URL('http://[::1]:3000/')),
    /private or reserved IPv6 ranges/
  );
});

test('assertUrlIsSafe allows public IP addresses', async () => {
  await assert.doesNotReject(() => assertUrlIsSafe(new URL('http://93.184.216.34/')));
});

// Each IPv4 range: first address, an inside address, last address.
const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [string, string, string]> = [
  ['0.0.0.0', '0.1.2.3', '0.255.255.255'],
  ['10.0.0.0', '10.20.30.40', '10.255.255.255'],
  ['100.64.0.0', '100.100.100.100', '100.127.255.255'],
  ['127.0.0.0', '127.0.0.1', '127.255.255.255'],
  ['169.254.0.0', '169.254.169.254', '169.254.255.255'],
  ['172.16.0.0', '172.20.1.1', '172.31.255.255'],
  ['192.0.0.0', '192.0.0.8', '192.0.0.255'],
  ['192.0.2.0', '192.0.2.1', '192.0.2.255'],
  ['192.88.99.0', '192.88.99.1', '192.88.99.255'],
  ['192.168.0.0', '192.168.1.1', '192.168.255.255'],
  ['198.18.0.0', '198.18.5.5', '198.19.255.255'],
  ['198.51.100.0', '198.51.100.7', '198.51.100.255'],
  ['203.0.113.0', '203.0.113.9', '203.0.113.255'],
  ['224.0.0.0', '230.1.1.1', '239.255.255.255'],
  ['240.0.0.0', '250.1.1.1', '255.255.255.255']
];

// Each IPv6 range: first address, an inside address, last address.
const BLOCKED_IPV6_RANGES: ReadonlyArray<readonly [string, string, string]> = [
  ['::', '::', '::'],
  ['::1', '::1', '::1'],
  ['::', '::7f00:1', '::ffff:ffff'], // IPv4-compatible ::/96
  ['64:ff9b:1::', '64:ff9b:1::1', '64:ff9b:1:ffff:ffff:ffff:ffff:ffff'],
  ['100::', '100::1', '100::ffff:ffff:ffff:ffff'],
  ['2001::', '2001::1', '2001:0:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['2001:db8::', '2001:db8::1', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['2002::', '2002:7f00:1::', '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['fc00::', 'fd12:3456::1', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['fe80::', 'fe80::1', 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['fec0::', 'fec0::1', 'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['ff00::', 'ff02::1', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff']
];

const BLOCKED_SPECIAL_FORMS = [
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '[::ffff:7f00:1]',
  '::FFFF:7F00:1',
  '::ffff:a9fe:a9fe', // 169.254.169.254
  '::ffff:c0a8:101', // 192.168.1.1
  '::ffff:0:7f00:1', // IPv4-translated loopback
  '0:0:0:0:0:ffff:7f00:1',
  '::7f00:1',
  '::127.0.0.1',
  '64:ff9b::7f00:1',
  '64:ff9b::a9fe:a9fe',
  '2002:7f00:1::',
  'fe80::1%lo0',
  'fe80::1%en0',
  '3fff::1',
  '4000::1',
  '1fff:ffff::1'
];

const ALLOWED = [
  '8.8.8.8',
  '1.1.1.1',
  '192.0.78.24',
  '192.0.78.9',
  '192.0.1.1',
  '192.0.3.0',
  '192.1.0.1',
  '100.63.255.255',
  '100.128.0.0',
  '172.15.255.255',
  '172.32.0.0',
  '198.17.255.255',
  '198.20.0.0',
  '223.255.255.255',
  '2606:4700:4700::1111',
  '2a00:1450:4001::200e',
  '::ffff:8.8.8.8',
  '::ffff:808:808',
  '64:ff9b::808:808'
];

const NOT_ADDRESSES = ['', 'example.com', '1.2.3', '::ffff:1.2.3', '1:2:3:4:5:6:7:8:9', '12345::1', 'not-an-ip'];

test('assertPublicIp blocks both edges and the inside of every non-public IPv4 range', () => {
  for (const addresses of BLOCKED_IPV4_RANGES) {
    for (const address of addresses) {
      assert.equal(isPublicIp(address), false, address);
      assert.throws(() => assertPublicIp(address), /private or reserved IPv4 ranges/, address);
    }
  }
});

test('assertPublicIp blocks both edges and the inside of every non-public IPv6 range', () => {
  for (const addresses of BLOCKED_IPV6_RANGES) {
    for (const address of addresses) {
      assert.equal(isPublicIp(address), false, address);
      assert.throws(() => assertPublicIp(address), /private or reserved IPv6 ranges/, address);
    }
  }
});

test('assertPublicIp blocks IPv4-mapped, translated, NAT64, 6to4 and zoned forms of private addresses', () => {
  for (const address of BLOCKED_SPECIAL_FORMS) {
    assert.equal(isPublicIp(address), false, address);
    assert.throws(() => assertPublicIp(address), /private or reserved/, address);
  }
});

test('assertPublicIp allows public addresses, including public 192.0.0.0/16 and mapped/NAT64 public IPv4', () => {
  for (const address of ALLOWED) {
    assert.equal(isPublicIp(address), true, address);
    assert.doesNotThrow(() => assertPublicIp(address), address);
  }
});

test('assertPublicIp fails closed on anything that is not an IP address', () => {
  for (const value of NOT_ADDRESSES) {
    assert.equal(isPublicIp(value), false, value);
    assert.throws(() => assertPublicIp(value), /private or reserved/, value);
  }

  assert.equal(isPublicIp(undefined as unknown as string), false);
});

test('assertUrlIsSafe rejects alternative spellings of loopback and private hosts', async () => {
  const neverResolve: LookupFunction = (() => {
    throw new Error('lookup must not be called for these hosts');
  }) as unknown as LookupFunction;

  for (const url of [
    'http://2130706433/',
    'http://0x7f.1/',
    'http://0177.0.0.1/',
    'http://127.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]:2019/config/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::ffff:c0a8:101]/',
    'http://[::7f00:1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[2002:7f00:1::]/',
    'http://[fec0::1]/',
    'http://[::]/',
    'http://0.0.0.0/',
    'http://localhost./',
    'http://LOCALHOST/',
    'http://foo.localhost./',
    'http://host.docker.internal./'
  ]) {
    await assert.rejects(() => assertUrlIsSafe(new URL(url), { lookup: neverResolve }), /localhost|private or reserved/, url);
  }
});

test('assertUrlIsSafe resolves names with the injected lookup and rejects any private record', async () => {
  const lookupReturning = (addresses: string[]): LookupFunction =>
    ((_hostname: string, _options: unknown, callback: (...args: unknown[]) => void) => {
      callback(
        null,
        addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
      );
    }) as unknown as LookupFunction;

  await assert.doesNotReject(() =>
    assertUrlIsSafe(new URL('http://public.test/'), { lookup: lookupReturning(['93.184.216.34', '2606:2800:220:1::1']) })
  );
  await assert.rejects(
    () => assertUrlIsSafe(new URL('http://mixed.test/'), { lookup: lookupReturning(['93.184.216.34', '127.0.0.1']) }),
    /private or reserved IPv4/
  );
  await assert.rejects(
    () => assertUrlIsSafe(new URL('http://mapped.test/'), { lookup: lookupReturning(['::ffff:7f00:1']) }),
    /private or reserved IPv6/
  );
  await assert.rejects(
    () => assertUrlIsSafe(new URL('http://empty.test/'), { lookup: lookupReturning([]) }),
    /Could not resolve/
  );
});

test('isPublicIp refuses this machine\'s own addresses and the subnets they sit on', () => {
  const interfaces = {
    en0: [
      { address: '2601:600:9380:19a1:18c9:fb82:9746:a75d', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '', internal: false, cidr: '2601:600:9380:19a1:18c9:fb82:9746:a75d/64', scopeid: 0 },
      { address: '81.2.69.160', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '81.2.69.160/24' },
      // A suspiciously broad prefix blocks only the address itself.
      { address: '2a00:1450:4001::1', netmask: '::', family: 'IPv6', mac: '', internal: false, cidr: '2a00:1450:4001::1/0', scopeid: 0 }
    ]
  } as unknown as import('../src/utils/validators.js').NetworkInterfaces;

  for (const address of [
    '2601:600:9380:19a1:18c9:fb82:9746:a75d', // own address
    '2601:600:9380:19a1::1', // same /64: another LAN device
    '81.2.69.160',
    '81.2.69.1',
    '::ffff:81.2.69.1',
    '2a00:1450:4001::1'
  ]) {
    assert.equal(isPublicIp(address, { interfaces }), false, address);
  }

  for (const address of ['2601:600:9380:19a2::1', '81.2.70.1', '2a00:1450:4001::2', '8.8.8.8']) {
    assert.equal(isPublicIp(address, { interfaces }), true, address);
  }
});

test('assertPublicIp uses the real interfaces: this machine\'s global IPv6 addresses are refused', async (t) => {
  const os = await import('node:os');
  const own = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv6' && /^[23]/.test(entry.address));
  if (own.length === 0) {
    t.skip('no global IPv6 address on this machine');
    return;
  }

  for (const entry of own) {
    assert.throws(() => assertPublicIp(entry.address), /private or reserved IPv6/, entry.address);
  }
});
