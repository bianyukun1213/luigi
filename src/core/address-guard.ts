import { isIP } from 'node:net';

/**
 * Which addresses a request is allowed to reach.
 *
 * The Webmention specification's sender rules exist because the endpoint and the
 * target are both chosen by whoever wrote a document, so an unchecked sender is a
 * probe into the operator's own network. A public address is the only one worth
 * reaching: no receiver advertises an endpoint on a private one.
 */

/** IPv4 blocks that are not globally reachable, per IANA's special-purpose registry. */
const IPV4_BLOCKS: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, including cloud metadata at 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, including the broadcast address
];

function ipv4Value(address: string): number {
  const octets = address.split('.').map(Number);
  return (
    (((octets[0] ?? 0) << 24) | ((octets[1] ?? 0) << 16) | ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)) >>> 0
  );
}

function isInIpv4Block(address: string, network: string, prefixBits: number): boolean {
  const mask = prefixBits === 0 ? 0 : (0xffffffff << (32 - prefixBits)) >>> 0;
  return (ipv4Value(address) & mask) === (ipv4Value(network) & mask);
}

/** Whether one IPv4 address is globally reachable. */
export function isPublicIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  return !IPV4_BLOCKS.some(([network, bits]) => isInIpv4Block(address, network, bits));
}

/**
 * Whether one address is on the loopback interface.
 *
 * Not the shipped policy, which is `isPublicAddress`: a test that needs a real
 * socket needs an address the machine actually has, and loopback is the one an
 * isolated test can rely on.
 */
export function isLoopbackAddress(address: string): boolean {
  if (isIP(address) === 4) return isInIpv4Block(address, '127.0.0.0', 8);
  const normalized = address.toLowerCase().split('%')[0] ?? '';
  return normalized === '::1';
}

/**
 * Whether one address literal is an unspecified wildcard: `0.0.0.0` or `::`.
 * A listener bound to one accepts connections on every interface.
 */
export function isUnspecifiedAddress(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0] ?? '';
  if (isIP(normalized) === 4) return normalized === '0.0.0.0';
  if (isIP(normalized) !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (mapped?.[1] !== undefined) return isUnspecifiedAddress(mapped[1]);
  const groups = expandIpv6(normalized);
  return groups !== null && groups.every((group) => group === 0);
}

/**
 * Whether one IPv6 address is globally reachable.
 *
 * An IPv4-mapped address is decided by the IPv4 it carries, so `::ffff:127.0.0.1`
 * is refused for the same reason `127.0.0.1` is.
 */
export function isPublicIpv6(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0] ?? '';
  if (isIP(normalized) !== 6) return false;

  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (mapped?.[1] !== undefined) return isPublicIpv4(mapped[1]);

  const groups = expandIpv6(normalized);
  if (groups === null) return false;

  const [first, second] = groups;
  // 0:0:0:0:0:0:0:0/96 covers the unspecified address, loopback, and the
  // deprecated IPv4-compatible range.
  if (first === 0 && second === 0) return false;
  if (((first ?? 0) & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if (((first ?? 0) & 0xffc0) === 0xfec0) return false; // site-local (deprecated) fec0::/10
  if (((first ?? 0) & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if (((first ?? 0) & 0xff00) === 0xff00) return false; // multicast ff00::/8
  if ((first ?? 0) === 0x2001 && (second ?? 0) === 0x0db8) return false; // documentation 2001:db8::/32
  return true;
}

/** Whether one address literal, of either family, is globally reachable. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

function expandIpv6(address: string): number[] | null {
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = (halves[0] ?? '') === '' ? [] : (halves[0] ?? '').split(':');
  const tail = halves.length === 2 ? ((halves[1] ?? '') === '' ? [] : (halves[1] ?? '').split(':')) : [];
  if (halves.length === 1 && head.length !== 8) return null;

  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 && fill < 0) return null;

  const groups = [...head, ...Array.from({ length: fill }, () => '0'), ...tail].map((group) =>
    Number.parseInt(group, 16),
  );
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : null;
}
