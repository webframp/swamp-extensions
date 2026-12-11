/**
 * Classifies a Vault address as inside or outside the Kubernetes cluster, and
 * recognizes the kubelet's default token path, for the warning about sending
 * the pod's default service-account token over plain HTTP.
 *
 * Every decision errs towards "remote" and "default token": a spurious warning
 * is harmless, a missed one sends a cluster credential in cleartext unnoticed.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

/** Where the kubelet mounts a pod's service-account token by default. */
export const DEFAULT_SA_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";

/** The cluster domain Kubernetes uses unless the cluster was set up otherwise. */
const DEFAULT_CLUSTER_DOMAIN = "cluster.local";

/** Largest resolv.conf this will read; a real one is a few hundred bytes. */
const MAX_RESOLV_CONF_BYTES = 64 * 1024;

/** True when `name` is a dotted name of at least two non-empty labels. */
function isMultiLabelName(name: string): boolean {
  const labels = name.split(".");
  return labels.length >= 2 && labels.every((l) => l !== "");
}

/**
 * Cluster domains named in a resolv.conf.
 *
 * Only the last `search` line counts, as it does for the resolver. Within it,
 * a domain `D` is trusted only when the line has both `svc.D` and `D`, the
 * pair the kubelet writes (after `<namespace>.svc.D`). A lone `svc.example.com`
 * entry on a corporate machine is not enough, and a single-label `D` such as
 * `com` is never trusted.
 */
export function clusterDomainsFrom(resolvConf: string): Set<string> {
  let entries: string[] = [];
  for (const line of resolvConf.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] === "search") {
      entries = fields.slice(1).map((e) => e.toLowerCase().replace(/\.$/, ""));
    }
  }
  const present = new Set(entries);
  const domains = new Set<string>();
  for (const entry of entries) {
    if (!entry.startsWith("svc.")) continue;
    const domain = entry.slice("svc.".length);
    if (isMultiLabelName(domain) && present.has(domain)) domains.add(domain);
  }
  return domains;
}

/** Trusted cluster domains per resolv.conf path, read once per process. */
const clusterDomainCache = new Map<string, Set<string>>();

/**
 * Cluster domains this process can trust: `cluster.local`, plus any that
 * `resolvConfPath` names. A missing, oversized or unreadable file adds
 * nothing. The file does not change during a pod's life, so it is read once.
 */
export function clusterDomains(
  resolvConfPath = "/etc/resolv.conf",
): Set<string> {
  const cached = clusterDomainCache.get(resolvConfPath);
  if (cached) return cached;
  const domains = new Set([DEFAULT_CLUSTER_DOMAIN]);
  try {
    const info = Deno.statSync(resolvConfPath);
    if (info.isFile && info.size <= MAX_RESOLV_CONF_BYTES) {
      const text = Deno.readTextFileSync(resolvConfPath);
      for (const d of clusterDomainsFrom(text)) domains.add(d);
    }
  } catch {
    // No resolv.conf, or not readable: only the default domain is trusted.
  }
  clusterDomainCache.set(resolvConfPath, domains);
  return domains;
}

/**
 * True when `hostname` resolves inside the cluster or the machine:
 *
 * - a bare Service name in the pod's own namespace (`vault`);
 * - `<service>.<namespace>.svc`, which the pod's search list expands;
 * - any name under a trusted cluster domain;
 * - `localhost`, a `127.x.x.x` address, or `[::1]`.
 *
 * A trailing dot makes a name absolute, which skips the search list: `vault.`
 * is the TLD "vault" and `vault.vault.svc.` is looked up as written, possibly
 * upstream, so neither is local. A name with an empty label is never local.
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
  const absolute = hostname.endsWith(".");
  const host = absolute ? hostname.slice(0, -1) : hostname;
  const labels = host.split(".");
  if (labels.some((l) => l === "")) return false;
  if (host === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  // Relative names only: these rely on the search list.
  if (!absolute && labels.length === 1) return true;
  if (!absolute && labels.length === 3 && labels[2] === "svc") return true;
  // Fully qualified under a cluster domain, with or without the trailing dot.
  for (const domain of domains) {
    if (host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

/**
 * True when `tokenPath` names the kubelet's default token: as written, through
 * `/run` (which `/var/run` usually links to), through the `..data` directory
 * the kubelet's symlinks point into, or with redundant `//` and `/./`
 * segments. When both files exist, resolving symlinks settles any other
 * spelling. `realPathSync` does not open the file, so a FIFO cannot block it.
 */
export function isDefaultTokenPath(
  tokenPath: string,
  defaultPath = DEFAULT_SA_TOKEN_PATH,
): boolean {
  const normalize = (p: string) =>
    p.replace(/\/{2,}/g, "/")
      .replace(/\/(\.\/)+/g, "/")
      .replace(/\/\.$/, "")
      .replace(/^\/run\//, "/var/run/")
      .replace(/\/\.\.data\/token$/, "/token");
  if (normalize(tokenPath) === normalize(defaultPath)) return true;
  try {
    return Deno.realPathSync(tokenPath) === Deno.realPathSync(defaultPath);
  } catch {
    return false;
  }
}
