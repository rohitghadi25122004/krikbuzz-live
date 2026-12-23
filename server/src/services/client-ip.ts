import { isIP } from 'node:net';
import type { Request } from 'express';

/** The eight 16-bit groups of a valid IPv6 address. */
function groups(ip: string): number[] {
  const hex = ip.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_all, a, b, c, d) =>
    `${(Number(a) * 256 + Number(b)).toString(16)}:${(Number(c) * 256 + Number(d)).toString(16)}`);
  const [head = '', tail] = hex.split('::');
  const read = (part: string): number[] => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const start = read(head);
  const end = read(tail ?? '');
  return [...start, ...Array<number>(8 - start.length - end.length).fill(0), ...end];
}

function keyFor(address: string): string {
  // Some proxies add a port, and link-local addresses carry a zone.
  const ip = address.trim().replace(/^\[([^\]]*)\](?::\d+)?$/, '$1').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1').replace(/%.*$/, '');
  const version = isIP(ip);
  if (version === 4) return ip;
  if (version !== 6) return 'unknown';
  const g = groups(ip);
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) {
    return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join('.');
  }
  // One customer usually gets a whole /64, so counting single addresses would limit nobody.
  return `${g.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64`;
}

/** Rate-limit key for a raw request. Picks the same address as Express does with `trust proxy` = trustedHops. */
export function clientKeyFrom(remoteAddress: string | undefined, forwardedFor: string | undefined, trustedHops: number): string {
  // Nearest first: each proxy appends the address it saw, so only the last `trustedHops` entries can be believed.
  const chain = [remoteAddress ?? '', ...(forwardedFor ?? '').split(',').map((a) => a.trim()).filter(Boolean).reverse()];
  return keyFor(chain[Math.min(trustedHops, chain.length - 1)]!);
}

/** Rate-limit key for an Express request; app.ts has already set `trust proxy`. */
export function clientKey(req: Request): string {
  return keyFor(req.ip ?? '');
}
