/**
 * Classifies a Vault address as inside or outside the Kubernetes cluster, and
 * recognizes the kubelet's default token path, for the warning about sending
 * the pod's default service-account token over plain HTTP.
 *
 * Every decision errs towards "remote" and "default token": a spurious warning
 * is harmless, a missed one sends a cluster credential in cleartext unnoticed.
 * So the rule is strict. Only loopback, or an absolute name under the cluster
 * domain this pod's resolv.conf proves, counts as local. A relative name can
 * always end in a query outside the cluster: the kubelet's `ndots:5` sends it
 * through every search suffix first, node domains included, and a name no
 * suffix answers is finally looked up as written, upstream.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

/** Where the kubelet mounts a pod's service-account token by default. */
export const DEFAULT_SA_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";

/** Largest resolv.conf this will read; a real one is a few hundred bytes. */
const MAX_RESOLV_CONF_BYTES = 64 * 1024;

/** True when `name` is a dotted name of at least two non-empty labels. */
function isMultiLabelName(name: string): boolean {
  const labels = name.split(".");
  return labels.length >= 2 && labels.every((l) => l !== "");
}

/**
 * True when `address` is a private (10/8, 172.16/12, 192.168/16, fc00::/7),
 * link-local (169.254/16, fe80::/10) or loopback IP: where a cluster's DNS
 * Service or a node-local DNS cache lives. A public resolver such as 8.8.8.8
 * does not answer cluster names.
 */
export function isPrivateNameserver(address: string): boolean {
  // Plain decimal octets only. glibc parses nameservers with inet_aton, which
  // reads a leading zero as octal (`010.0.0.10` is 8.0.0.10), so any other
  // spelling is treated as not private.
  const octet = "(0|[1-9]\\d{0,2})";
  const v4 = address.match(
    new RegExp(`^${octet}\\.${octet}\\.${octet}\\.${octet}$`),
  );
  if (/^[\d.]+$/.test(address)) {
    if (!v4) return false;
    const octets = v4.slice(1, 5).map(Number);
    if (octets.some((o) => o > 255)) return false;
    const [a, b] = octets;
    return a === 10 || a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254);
  }
  const v6 = address.toLowerCase().replace(/%.*$/, "");
  if (!v6.includes(":")) return false;
  return v6 === "::1" || /^f[cd][0-9a-f]{2}:/.test(v6) ||
    /^fe[89ab][0-9a-f]:/.test(v6);
}

/** What a pod's resolv.conf says about cluster DNS. */
export interface ClusterDns {
  /**
   * The cluster domain the kubelet wrote into the search list, when the pod
   * resolves through cluster DNS; otherwise undefined.
   */
  domain?: string;
}

/** Keyword lines glibc reads: the keyword at the start of the line only. */
function keywordLines(
  resolvConf: string,
): { keyword: string; values: string[] }[] {
  const lines: { keyword: string; values: string[] }[] = [];
  for (const raw of resolvConf.split("\n")) {
    const match = raw.replace(/\r$/, "").match(/^([a-z]+)[ \t]+(.*)$/);
    if (!match) continue;
    const values = match[2].trim().split(/\s+/).filter((v) => v !== "");
    // glibc skips a keyword with nothing after it.
    if (values.length > 0) lines.push({ keyword: match[1], values });
  }
  return lines;
}

/**
 * Reads cluster DNS facts from resolv.conf text and the `LOCALDOMAIN`
 * environment value.
 *
 * The pod resolves through cluster DNS when:
 *
 * - the effective search list (the last `search` or `domain` line, or
 *   `LOCALDOMAIN`, as glibc reads them) starts with the kubelet's
 *   `<namespace>.svc.D svc.D` and also contains `D`, where `D` has at least
 *   two labels; and
 * - every `nameserver` is a private, link-local or loopback address.
 *
 * Only that `D` is then a cluster domain. `cluster.local` gets no special
 * trust: in a cluster with another domain, CoreDNS forwards it upstream.
 */
export function clusterDnsFrom(
  resolvConf: string,
  localDomain?: string,
): ClusterDns {
  const lines = keywordLines(resolvConf);
  let entries: string[] = [];
  for (const { keyword, values } of lines) {
    if (keyword === "search") entries = values;
    else if (keyword === "domain") entries = [values[0]];
  }
  // A set LOCALDOMAIN replaces the file's list, even when blank, as in glibc.
  if (localDomain !== undefined) {
    entries = localDomain.trim().split(/\s+/).filter((e) => e !== "");
  }
  entries = entries.map((e) => e.toLowerCase().replace(/\.$/, ""));

  const nameservers = lines.filter((l) => l.keyword === "nameserver")
    .map((l) => l.values[0]);
  if (nameservers.length === 0 || !nameservers.every(isPrivateNameserver)) {
    return {};
  }

  const [first, second] = entries;
  if (!first || !second?.startsWith("svc.")) return {};
  const domain = second.slice("svc.".length);
  const namespaced = first.match(/^[^.]+\.svc\.(.+)$/);
  if (
    !namespaced || namespaced[1] !== domain || !isMultiLabelName(domain) ||
    !entries.includes(domain)
  ) {
    return {};
  }
  return { domain };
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
  let dns: ClusterDns = {};
  try {
    const info = Deno.statSync(resolvConfPath);
    if (info.isFile && info.size <= MAX_RESOLV_CONF_BYTES) {
      dns = clusterDnsFrom(
        Deno.readTextFileSync(resolvConfPath),
        Deno.env.get("LOCALDOMAIN"),
      );
    }
  } catch {
    // No resolv.conf, or not readable: no cluster DNS.
  }
  clusterDnsCache.set(resolvConfPath, dns);
  return dns;
}

/**
 * True when `hostname` resolves inside the cluster or the machine:
 * `localhost`, a `127.x.x.x` address, `[::1]`, or, when the pod resolves
 * through cluster DNS, an absolute name (trailing dot) under its cluster
 * domain, such as `vault.vault.svc.cluster.local.`.
 *
 * Every relative name is remote, `vault` and `vault.vault.svc.cluster.local`
 * included; see the module comment for why.
 *
 * `hostname` is a WHATWG URL hostname: lowercased, IPv6 in brackets, and every
 * numeric IPv4 form (`2130706433`, `0x7f.1`) normalized to a dotted quad.
 */
export function isClusterLocalHost(
  hostname: string,
  dns: ClusterDns,
): boolean {
  if (hostname.startsWith("[")) return hostname === "[::1]";
  // `localhost` resolves from /etc/hosts. `localhost.` does not match there and
  // becomes a DNS query, which can be forwarded upstream, so it is remote.
  if (hostname === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(hostname)) {
    return true;
  }
  const absolute = hostname.endsWith(".");
  const host = absolute ? hostname.slice(0, -1) : hostname;
  if (host.split(".").some((l) => l === "")) return false;
  return absolute && dns.domain !== undefined &&
    host.endsWith(`.${dns.domain}`);
}

/**
 * The default token path the plain-http warning compares against. Always
 * {@link DEFAULT_SA_TOKEN_PATH} in use; a test points it at a fixture to reach
 * the `auto`-in-pod branch, which needs that file to exist. Not part of the
 * vault provider's interface.
 */
export const defaultTokenPathFor = { warning: DEFAULT_SA_TOKEN_PATH };

/**
 * True when `tokenPath` names the kubelet's default token: as written, through
 * `/run` (which `/var/run` usually links to), through the `..data` directory
 * the kubelet's symlinks point into, or with redundant `//` and `/./`
 * segments. When both files exist, resolving symlinks settles any other
 * spelling. `realPathSync` does not open the file, so a FIFO cannot block it.
 */
export function isDefaultTokenPath(
  tokenPath: string,
  defaultPath = defaultTokenPathFor.warning,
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
