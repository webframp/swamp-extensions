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

/** What a pod's resolv.conf says about cluster DNS. */
export interface ClusterDns {
  /** Domains whose names resolve inside the cluster. Always has `cluster.local`. */
  domains: Set<string>;
  /**
   * True when the pod resolves through cluster DNS: its effective search list
   * starts the way the kubelet writes it for ClusterFirst DNS, with
   * `<namespace>.svc.D` and `svc.D` for a trusted `D`. False with
   * `dnsPolicy: Default`, host networking, or no readable resolv.conf: then
   * the node's resolver answers every name, cluster domains included.
   */
  clusterFirst: boolean;
  /**
   * True when every search entry lies under a trusted cluster domain. Only then
   * does a relative name stay inside the cluster: the kubelet appends the
   * node's search domains after its own, so a missing Service `vault` would
   * otherwise fall through to `vault.<node domain>`.
   */
  searchConfined: boolean;
}

/** The search list glibc would use, lowercased and without trailing dots. */
function effectiveSearchList(
  resolvConf: string,
  localDomain: string | undefined,
): string[] {
  let entries: string[] = [];
  for (const line of resolvConf.split("\n")) {
    // glibc matches the keyword at the start of the line only, and skips a
    // keyword with nothing after it. The last search or domain line wins, and
    // domain contributes its first word.
    const match = line.replace(/\r$/, "").match(/^(search|domain)[ \t]+(.*)$/);
    if (!match) continue;
    const values = match[2].trim().split(/\s+/).filter((v) => v !== "");
    if (values.length === 0) continue;
    entries = match[1] === "search" ? values : [values[0]];
  }
  // LOCALDOMAIN replaces the file's search list, as in glibc.
  if (localDomain !== undefined && localDomain.trim() !== "") {
    entries = localDomain.trim().split(/\s+/);
  }
  return entries.map((e) => e.toLowerCase().replace(/\.$/, ""));
}

/**
 * Reads cluster DNS facts from resolv.conf text and the `LOCALDOMAIN`
 * environment value.
 *
 * A domain `D` other than `cluster.local` is trusted only when the effective
 * search list has both `svc.D` and `D`, the pair the kubelet writes, and `D`
 * has at least two labels. A lone `svc.example.com` entry on a corporate
 * machine is not enough, and `com` is never a cluster domain.
 */
export function clusterDnsFrom(
  resolvConf: string,
  localDomain?: string,
): ClusterDns {
  const entries = effectiveSearchList(resolvConf, localDomain);
  const present = new Set(entries);
  const domains = new Set([DEFAULT_CLUSTER_DOMAIN]);
  for (const entry of entries) {
    if (!entry.startsWith("svc.")) continue;
    const domain = entry.slice("svc.".length);
    if (isMultiLabelName(domain) && present.has(domain)) domains.add(domain);
  }
  const underTrusted = (name: string) =>
    [...domains].some((d) => name === d || name.endsWith(`.${d}`));
  const clusterFirst = [...domains].some((d) =>
    present.has(`svc.${d}`) &&
    entries.some((e) => /^[^.]+\.svc\./.test(e) && e.endsWith(`.svc.${d}`))
  );
  const searchConfined = entries.length > 0 && entries.every(underTrusted);
  return { domains, clusterFirst, searchConfined };
}

/** Cluster DNS facts per resolv.conf path, read once per process. */
const clusterDnsCache = new Map<string, ClusterDns>();

/**
 * Cluster DNS facts for this process, from `resolvConfPath` and `LOCALDOMAIN`.
 * A missing, oversized, unreadable or non-regular file (a FIFO would block)
 * yields no cluster DNS. The file does not change during a pod's life, so it
 * is read once.
 */
export function clusterDns(resolvConfPath = "/etc/resolv.conf"): ClusterDns {
  const cached = clusterDnsCache.get(resolvConfPath);
  if (cached) return cached;
  let dns: ClusterDns = {
    domains: new Set([DEFAULT_CLUSTER_DOMAIN]),
    clusterFirst: false,
    searchConfined: false,
  };
  try {
    const info = Deno.statSync(resolvConfPath);
    if (info.isFile && info.size <= MAX_RESOLV_CONF_BYTES) {
      dns = clusterDnsFrom(
        Deno.readTextFileSync(resolvConfPath),
        Deno.env.get("LOCALDOMAIN"),
      );
    }
  } catch {
    // No resolv.conf, or not readable: keep the defaults.
  }
  clusterDnsCache.set(resolvConfPath, dns);
  return dns;
}

/**
 * True when `hostname` resolves inside the cluster or the machine:
 *
 * - `localhost`, a `127.x.x.x` address, or `[::1]`;
 * - with cluster DNS, any name under a trusted cluster domain;
 * - with cluster DNS and a search list confined to cluster domains, a bare
 *   Service name (`vault`) or `<service>.<namespace>.svc`.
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
  dns: ClusterDns,
): boolean {
  // IPv6 has no Service names; only the loopback address is local.
  if (hostname.startsWith("[")) return hostname === "[::1]";
  const absolute = hostname.endsWith(".");
  const host = absolute ? hostname.slice(0, -1) : hostname;
  const labels = host.split(".");
  if (labels.some((l) => l === "")) return false;
  if (host === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  // Without cluster DNS the node's resolver answers, even for cluster.local.
  if (!dns.clusterFirst) return false;
  if (!absolute && dns.searchConfined) {
    if (labels.length === 1) return true;
    if (labels.length === 3 && labels[2] === "svc") return true;
  }
  // Fully qualified under a cluster domain, with or without the trailing dot.
  for (const domain of dns.domains) {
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
