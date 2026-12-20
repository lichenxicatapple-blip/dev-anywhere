import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8);
loopback.addAddress("::1", "ipv6");

const unroutable = new BlockList();
unroutable.addAddress("0.0.0.0");
unroutable.addAddress("::", "ipv6");
unroutable.addSubnet("169.254.0.0", 16);
unroutable.addSubnet("fe80::", 10, "ipv6");

// Use only the configured hostname. A DNS outage must not disable the AC assertion.
export function isRemoteRelay(url: string): boolean {
  const host = URL.parse(url)
    ?.hostname.replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
  if (!host || host === "localhost") return false;
  const family = isIP(host);
  return family === 0 || !loopback.check(host, family === 6 ? "ipv6" : "ipv4");
}

// Keep private, ULA and tunnel addresses. Empty and unavailable have distinct meanings.
export function networkFingerprint(read = networkInterfaces): string | undefined {
  try {
    const addresses = new Set<string>();
    for (const entries of Object.values(read())) {
      for (const { internal, address, family } of entries ?? []) {
        if (internal) continue;
        const type = family === "IPv6" ? "ipv6" : "ipv4";
        if (!loopback.check(address, type) && !unroutable.check(address, type)) {
          addresses.add(address);
        }
      }
    }
    return [...addresses].sort().join(",");
  } catch {
    return undefined;
  }
}
