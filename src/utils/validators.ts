import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';

const MAX_URL_LENGTH = 4_096;
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'host.docker.internal'
]);

/** Callback-style `dns.lookup`; injectable so tests can control resolution without real DNS. */
export type LookupFunction = typeof dns.lookup;

export interface UrlSafetyOptions {
  readonly allowPrivateHosts?: boolean;
  readonly lookup?: LookupFunction;
}

export class UrlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UrlValidationError';
  }
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

export class HostResolutionError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'HostResolutionError';
  }
}

const IPV4_MESSAGE = 'Access to private or reserved IPv4 ranges is not allowed';
const IPV6_MESSAGE = 'Access to private or reserved IPv6 ranges is not allowed';

/** Every IPv4 range that is not ordinary public unicast. */
const BLOCKED_IPV4 = blockList('ipv4', [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, includes cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4] // reserved, includes broadcast
]);

/**
 * IPv6 is checked allow-first: only global unicast (2000::/3) can pass, so
 * loopback, unspecified, IPv4-compatible, ULA, link-/site-local, multicast,
 * discard and any future non-global range fail closed. These are the
 * non-public blocks inside 2000::/3.
 */
const IPV6_GLOBAL_UNICAST = blockList('ipv6', [['2000::', 3]]);
const BLOCKED_IPV6_GLOBAL = blockList('ipv6', [
  ['2001::', 32], // Teredo (embeds an arbitrary IPv4 address)
  ['2001:2::', 48], // benchmarking
  ['2001:10::', 28], // ORCHID
  ['2001:20::', 28], // ORCHIDv2
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (embeds an arbitrary IPv4 address)
  ['3fff::', 20] // documentation
]);

export function validateUrlInput(urlValue: string): URL {
  if (typeof urlValue !== 'string' || urlValue.trim().length === 0) {
    throw new UrlValidationError('A non-empty URL is required');
  }

  if (urlValue.length > MAX_URL_LENGTH) {
    throw new UrlValidationError(`URL exceeds the maximum supported length of ${MAX_URL_LENGTH} characters`);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlValue);
  } catch {
    throw new UrlValidationError('URL is not valid');
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new UrlValidationError('Only HTTP and HTTPS URLs are supported');
  }

  if (parsedUrl.username || parsedUrl.password) {
    throw new UrlValidationError('URLs with embedded credentials are not allowed');
  }

  return parsedUrl;
}

/**
 * Pre-request check: refuses blocked names, IP-literal hosts in non-public
 * ranges, and names any of whose current DNS records is non-public. It does
 * not by itself stop DNS rebinding; the connect-time guard in
 * guarded-fetch.ts does that.
 */
export async function assertUrlIsSafe(parsedUrl: URL, options: UrlSafetyOptions = {}): Promise<void> {
  if (options.allowPrivateHosts) {
    return;
  }

  // The WHATWG parser has already normalised numeric IPv4 spellings
  // (2130706433, 0x7f.1, 0177.0.0.1, 127.1) to dotted form.
  const hostname = stripIpv6Brackets(parsedUrl.hostname).toLowerCase().replace(/\.+$/, '');
  if (hostname.length === 0) {
    throw new UnsafeUrlError('URL hostname is required');
  }

  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
    throw new UnsafeUrlError('Access to localhost is not allowed');
  }

  if (net.isIP(hostname) !== 0) {
    assertPublicIp(hostname);
    return;
  }

  const lookupAll = promisify(options.lookup ?? dns.lookup) as (
    hostname: string,
    options: dns.LookupAllOptions
  ) => Promise<dns.LookupAddress[]>;

  let records: dns.LookupAddress[];
  try {
    records = await lookupAll(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw new HostResolutionError(`Could not resolve hostname: ${hostname}`, { cause: error });
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new HostResolutionError(`Could not resolve hostname: ${hostname}`);
  }

  for (const record of records) {
    assertPublicIp(record.address);
  }
}

/** Throws UnsafeUrlError unless `ipAddress` is a public unicast address. Anything unparseable is refused. */
export function assertPublicIp(ipAddress: string): void {
  if (!isPublicIp(ipAddress)) {
    throw new UnsafeUrlError(net.isIPv4(stripIpv6Brackets(String(ipAddress))) ? IPV4_MESSAGE : IPV6_MESSAGE);
  }
}

export type NetworkInterfaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>;

export interface PublicIpOptions {
  /** Test seam; defaults to os.networkInterfaces(), read on every call. */
  readonly interfaces?: NetworkInterfaces;
}

/**
 * True only for a public unicast address that is not on this machine's own
 * networks. A globally routable address can still be local: the host's own
 * IPv6 address (GUA) and the rest of its /64 are public by range but reach
 * this laptop and the devices on its LAN.
 */
export function isPublicIp(ipAddress: string, options: PublicIpOptions = {}): boolean {
  if (typeof ipAddress !== 'string') {
    return false;
  }

  const address = stripIpv6Brackets(ipAddress).toLowerCase();
  // A zone id ("fe80::1%en0") only appears on scoped, non-global addresses.
  if (address.includes('%')) {
    return false;
  }

  let ipv4: string | undefined;
  switch (net.isIP(address)) {
    case 4:
      ipv4 = address;
      break;
    case 6: {
      const bytes = ipv6ToBytes(address);
      if (!bytes) {
        return false;
      }

      ipv4 = extractTranslatedIpv4(bytes);
      if (ipv4 === undefined) {
        if (!IPV6_GLOBAL_UNICAST.check(address, 'ipv6') || BLOCKED_IPV6_GLOBAL.check(address, 'ipv6')) {
          return false;
        }

        return !localNetworks(options.interfaces).check(address, 'ipv6');
      }
      break;
    }
    default:
      return false;
  }

  return !BLOCKED_IPV4.check(ipv4, 'ipv4') && !localNetworks(options.interfaces).check(ipv4, 'ipv4');
}

/** Minimum prefix lengths trusted from an interface; anything broader blocks just the address itself. */
const MIN_LOCAL_PREFIX = { IPv4: 16, IPv6: 48 } as const;

/**
 * This machine's interface addresses and the subnets they sit on. Rebuilt on
 * each call because addresses change (Wi-Fi networks, rotating IPv6 privacy
 * addresses); the interface list is small.
 */
function localNetworks(interfaces: NetworkInterfaces = safeNetworkInterfaces()): net.BlockList {
  const list = new net.BlockList();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const family = entry.family === 'IPv6' ? 'ipv6' : 'ipv4';
      const address = entry.address.split('%')[0];
      if (net.isIP(address) === 0) {
        continue;
      }

      list.addAddress(address, family);
      const prefix = entry.cidr ? Number.parseInt(entry.cidr.split('/')[1] ?? '', 10) : Number.NaN;
      if (Number.isInteger(prefix) && prefix >= MIN_LOCAL_PREFIX[entry.family === 'IPv6' ? 'IPv6' : 'IPv4']) {
        list.addSubnet(address, prefix, family);
      }
    }
  }

  return list;
}

function safeNetworkInterfaces(): NetworkInterfaces {
  try {
    return os.networkInterfaces();
  } catch {
    return {};
  }
}

/**
 * IPv6 forms whose traffic is delivered to an embedded IPv4 address and which
 * are therefore judged by the IPv4 rules: IPv4-mapped (::ffff:0:0/96),
 * IPv4-translated (::ffff:0:0:0/96) and well-known NAT64 (64:ff9b::/96), so
 * DNS64 networks keep working while 64:ff9b::7f00:1 is refused.
 */
function extractTranslatedIpv4(bytes: Uint8Array): string | undefined {
  const isZero = (from: number, to: number) => bytes.subarray(from, to).every((byte) => byte === 0);
  const mapped = isZero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff;
  const translated = isZero(0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && isZero(10, 12);
  const nat64 = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && isZero(4, 12);

  return mapped || translated || nat64 ? Array.from(bytes.subarray(12, 16)).join('.') : undefined;
}

/** Expands a string already accepted by net.isIPv6 (no zone id) to 16 bytes. */
function ipv6ToBytes(address: string): Uint8Array | undefined {
  let text = address;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) {
      return undefined;
    }

    const [a, b, c, d] = tail.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) {
    return undefined;
  }

  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if ((halves.length === 2 && missing < 1) || (halves.length === 1 && missing !== 0)) {
    return undefined;
  }

  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const bytes = new Uint8Array(16);
  for (const [index, group] of groups.entries()) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return undefined;
    }

    const value = Number.parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }

  return bytes;
}

function blockList(family: 'ipv4' | 'ipv6', subnets: ReadonlyArray<readonly [string, number]>): net.BlockList {
  const list = new net.BlockList();
  for (const [network, prefix] of subnets) {
    list.addSubnet(network, prefix, family);
  }

  return list;
}

function stripIpv6Brackets(value: string): string {
  return value.replace(/^\[/, '').replace(/\]$/, '');
}
