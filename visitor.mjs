// Whom a rate limit counts: an IPv4 address, or the /64 network of an IPv6 address. A host is usually
// given a whole /64, so counted per address one visitor could rotate through 2^64 budgets.
import { isIPv6, SocketAddress } from "node:net";

/** `203.0.113.7` → itself; `2001:db8:1:2::7` and `2001:db8:1:2:ab:cd:ef:1` → `2001:db8:1:2::/64`. */
export function visitorOf(ip) {
  if (!isIPv6(ip)) return ip;
  // One spelling for each address: lower case, no leading zeros or zone, an IPv4 tail in hex, but an
  // IPv4-mapped address as `::ffff:203.0.113.7`. (A tail left in dots has zeros before it: no /64 changes.)
  const address = new SocketAddress({ address: ip.split("%")[0], family: "ipv6" }).address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  if (mapped) return mapped;
  const [head, tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    groups.push(...Array(8 - groups.length - rest.length).fill("0"), ...rest);
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
