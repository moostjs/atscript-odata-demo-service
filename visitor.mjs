// Whom a rate limit counts: an IPv4 address, or the /64 network of an IPv6 address. A host is usually
// given a whole /64, so counted per address one visitor could rotate through 2^64 budgets.
import { BlockList, isIP, isIPv6, SocketAddress } from "node:net";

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

/** The comma-separated addresses of `list` (TRUSTED_CLIENTS) as a BlockList, which matches each in any
 *  spelling, an IPv4 address also as IPv4-mapped IPv6. */
export function addressList(list = "") {
  const addresses = new BlockList();
  for (const entry of list.split(",").map((one) => one.trim()).filter(Boolean)) {
    addresses.addAddress(entry, isIPv6(entry) ? "ipv6" : "ipv4");
  }
  return addresses;
}

const LOOPBACK = addressList("127.0.0.1, ::1");
const holds = (list, ip) => isIP(ip) !== 0 && list.check(ip, isIPv6(ip) ? "ipv6" : "ipv4");

/**
 * The client a request from `peer` counts against, or undefined for a trusted client's own request.
 * A peer on this host (a reverse proxy) or in `trusted` (an addressList) may name the visitor as the
 * right-most entry of X-Forwarded-For (`header`); an entry that is not an IP address counts against
 * the peer. Any other peer's X-Forwarded-For is ignored. A trusted peer that sends none makes a
 * request of its own.
 */
export function clientOf(peer = "", header, trusted) {
  const own = holds(trusted, peer);
  const named = own || holds(LOOPBACK, peer) ? header?.split(",").pop().trim() : undefined;
  if (named === undefined) return own ? undefined : visitorOf(peer);
  return visitorOf(isIP(named) ? named : peer);
}
