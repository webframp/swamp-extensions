/**
 * Classifies a Vault address as inside or outside the Kubernetes cluster, for
 * the warning about sending the pod's default service-account token over plain
 * HTTP.
 *
 * The classification errs towards "remote": a spurious warning is harmless,
 * a missed one sends a cluster credential in cleartext without notice.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

/** The cluster domain Kubernetes uses unless the cluster was set up otherwise. */
const DEFAULT_CLUSTER_DOMAIN = "cluster.local";

/** Largest resolv.conf this will read; a real one is a few hundred bytes. */
const MAX_RESOLV_CONF_BYTES = 64 * 1024;

/**
 * Cluster domains named in a resolv.conf `search` line.
 *
 * The kubelet writes `<namespace>.svc.<domain> svc.<domain> <domain>` into a
 * pod's search list, so every `svc.<domain>` entry names a cluster domain. Only
 * that entry is trusted: a bare `<domain>` entry is indistinguishable from an
 * ordinary corporate search domain.
 */
export function clusterDomainsFrom(resolvConf: string): Set<string> {
  const domains = new Set<string>();
  for (const line of resolvConf.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== "search") continue;
    for (const entry of fields.slice(1)) {
      const name = entry.toLowerCase().replace(/\.$/, "");
      const at = name.indexOf("svc.");
      // `svc.<domain>` itself, or `<namespace>.svc.<domain>`.
      if (at === 0 || (at > 0 && name[at - 1] === ".")) {
        const domain = name.slice(at + "svc.".length);
        if (domain) domains.add(domain);
      }
    }
  }
  return domains;
}

/**
 * Cluster domains this process can trust: `cluster.local`, plus any the pod's
 * /etc/resolv.conf names. Read once; a missing or odd file adds nothing.
 */
let localClusterDomains: Set<string> | undefined;

export function clusterDomains(): Set<string> {
  if (localClusterDomains) return localClusterDomains;
  const domains = new Set([DEFAULT_CLUSTER_DOMAIN]);
  try {
    const info = Deno.statSync("/etc/resolv.conf");
    if (info.isFile && info.size <= MAX_RESOLV_CONF_BYTES) {
      for (
        const d of clusterDomainsFrom(Deno.readTextFileSync("/etc/resolv.conf"))
      ) {
        domains.add(d);
      }
    }
  } catch {
    // No resolv.conf, or not readable: only the default domain is trusted.
  }
  localClusterDomains = domains;
  return domains;
}

/**
 * True when `hostname` resolves inside the cluster or the machine:
 *
 * - a bare Service name in the pod's own namespace (`vault`);
 * - `<service>.<namespace>.svc`, or that followed by a trusted cluster domain;
 * - any name under a trusted cluster domain;
 * - `localhost`, a `127.x.x.x` address, or `[::1]`.
 *
 * `hostname` is a WHATWG URL hostname: lowercased, IPv6 in brackets, and every
 * numeric IPv4 form (`2130706433`, `0x7f.1`) normalized to a dotted quad.
 */
export function isClusterLocalHost(
  hostname: string,
  domains: Set<string>,
): boolean {
  // IPv6 has no Service names; only the loopback address is local.
  if (hostname.startsWith("[")) return hostname === "[::1]";
  // A trailing dot makes a name absolute. `vault.` is then the TLD "vault",
  // not a Service, so only multi-label names lose the dot.
  const absolute = hostname.endsWith(".");
  const host = absolute ? hostname.slice(0, -1) : hostname;
  if (host === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  const labels = host.split(".");
  if (labels.length === 1) {
    return !absolute && host !== "";
  }
  if (labels.length === 3 && labels[2] === "svc") return true;
  for (const domain of domains) {
    if (host.endsWith(`.${domain}`)) return true;
  }
  return false;
}
