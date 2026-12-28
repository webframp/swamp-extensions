// SPDX-License-Identifier: Apache-2.0

import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  type ClusterDns,
  clusterDns,
  clusterDnsFrom,
  isClusterLocalHost,
  isDefaultTokenPath,
  isPrivateNameserver,
} from "./cluster_dns.ts";

/** Hostname as the URL parser produces it. */
const h = (address: string) => new URL(address).hostname;

/** A pod resolving through cluster DNS with the default domain. */
const CLUSTER: ClusterDns = { domain: "cluster.local" };

/** A pod whose resolv.conf is the node's, or unreadable. */
const NO_CLUSTER: ClusterDns = {};

/** The resolv.conf the kubelet writes for namespace `ns`, plus extra search. */
const KUBELET = (d: string, extraSearch = "", nameserver = "10.96.0.10") =>
  [
    `nameserver ${nameserver}`,
    `search ns.svc.${d} svc.${d} ${d}${extraSearch ? ` ${extraSearch}` : ""}`,
    "options ndots:5",
  ].join("\n");

/** A temp dir under the one path the test task may read and write. */
async function makeTestDir(): Promise<string> {
  await Deno.mkdir(".test-tmp", { recursive: true });
  return await Deno.makeTempDir({ dir: ".test-tmp" });
}

/** Runs a command with a clean environment (Nix shells set LD_LIBRARY_PATH). */
function command(cmd: string, args: string[]): Deno.Command {
  return new Deno.Command(cmd, {
    args,
    clearEnv: true,
    env: { PATH: Deno.env.get("PATH") ?? "" },
    stdout: "null",
    stderr: "null",
  });
}

// -- clusterDnsFrom ---------------------------------------------------------

Deno.test("clusterDnsFrom: kubelet resolv.confs from common platforms prove their domain", () => {
  const cases: [string, string][] = [
    [KUBELET("cluster.local"), "cluster.local"],
    [KUBELET("cluster.local", "ec2.internal", "172.20.0.10"), "cluster.local"], // EKS
    [
      KUBELET("cluster.local", "c.proj.internal google.internal", "10.0.0.10"),
      "cluster.local",
    ], // GKE
    [
      KUBELET("cluster.local", "abc.internal.cloudapp.net", "10.0.0.10"),
      "cluster.local",
    ], // AKS
    [KUBELET("corp.internal"), "corp.internal"], // custom clusterDomain
    [KUBELET("cluster.local", "", "169.254.20.10"), "cluster.local"], // NodeLocal DNSCache
  ];
  for (const [conf, domain] of cases) {
    assertEquals(clusterDnsFrom(conf), { domain }, conf);
  }
});

Deno.test("clusterDnsFrom: tabs, case, CRLF and trailing dots parse", () => {
  const conf =
    "nameserver 10.96.0.10\r\nsearch\tNS.SVC.K8S.LAN.\tSVC.K8S.LAN.\tK8S.LAN.\r\n";
  assertEquals(clusterDnsFrom(conf), { domain: "k8s.lan" });
});

Deno.test("clusterDnsFrom: anything but the kubelet's leading entries proves nothing", () => {
  const ns = "nameserver 10.96.0.10\n";
  const cases = [
    "search svc.cluster.local cluster.local", // no <ns>.svc.D
    "search ns.svc.cluster.local svc.cluster.local", // no D
    "search corp.com ns.svc.cluster.local svc.cluster.local cluster.local", // not leading
    "search ns.svc.a.lan svc.b.lan b.lan", // mismatched domains
    "search ns.svc.com svc.com com", // single-label domain
    "search ns.svc..x svc..x .x", // empty label
    "domain svc.cluster.local",
    "# search ns.svc.cluster.local svc.cluster.local cluster.local",
    "  search ns.svc.cluster.local svc.cluster.local cluster.local", // indented
    "search example.com",
  ];
  for (const search of cases) {
    assertEquals(clusterDnsFrom(ns + search), {}, search);
  }
});

Deno.test("clusterDnsFrom: the effective search list follows glibc", () => {
  const kube = KUBELET("a.lan");
  assertEquals(clusterDnsFrom(`${kube}\nsearch b.com\n`), {}); // later search wins
  assertEquals(clusterDnsFrom(`search b.com\n${kube}\n`), { domain: "a.lan" });
  assertEquals(clusterDnsFrom(`${kube}\nsearch  \n`), { domain: "a.lan" }); // empty skipped
  assertEquals(clusterDnsFrom(`${kube}\ndomain corp.com\n`), {}); // domain replaces
  assertEquals(clusterDnsFrom(kube, "corp.com"), {}); // LOCALDOMAIN replaces
  assertEquals(clusterDnsFrom(kube, "  "), {}); // blank LOCALDOMAIN empties it
});

Deno.test("clusterDnsFrom: a public or missing nameserver proves nothing", () => {
  assertEquals(clusterDnsFrom(KUBELET("cluster.local", "", "8.8.8.8")), {});
  const mixed = KUBELET("cluster.local") + "\nnameserver 1.1.1.1\n";
  assertEquals(clusterDnsFrom(mixed), {});
  const none = "search ns.svc.cluster.local svc.cluster.local cluster.local\n";
  assertEquals(clusterDnsFrom(none), {});
});

Deno.test("isPrivateNameserver: private, link-local and loopback only", () => {
  const priv = [
    "10.96.0.10",
    "172.16.0.10",
    "172.31.255.1",
    "192.168.1.1",
    "169.254.20.10",
    "127.0.0.53",
    "10.0.0.0",
    "::1",
    "fd00:10:96::a",
    "fc00::1",
    "fe80::1%eth0",
  ];
  for (const a of priv) assertEquals(isPrivateNameserver(a), true, a);
  const pub = [
    "8.8.8.8",
    "172.32.0.1",
    "100.64.0.10", // shared address space, e.g. Tailscale's resolver
    "100.100.100.100",
    "010.0.0.10", // inet_aton: octal, so 8.0.0.10
    "0127.0.0.1", // 87.0.0.1
    "0172.16.0.1",
    "10.0.0.256",
    "10.0.10",
    "0x0a.0.0.10",
    "2001:4860:4860::8888",
    "dns.example.com",
  ];
  for (const a of pub) assertEquals(isPrivateNameserver(a), false, a);
});

// -- clusterDns (file read) -------------------------------------------------

Deno.test("clusterDns: reads a resolv.conf file, and ignores a missing one", async () => {
  const dir = await makeTestDir();
  try {
    const path = `${dir}/resolv.conf`;
    await Deno.writeTextFile(path, KUBELET("corp.internal"));
    assertEquals(clusterDns(path), { domain: "corp.internal" });
    assertEquals(clusterDns(`${dir}/missing`), {});
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("clusterDns: an oversized file is not read", async () => {
  const dir = await makeTestDir();
  try {
    const big = `${dir}/big.conf`;
    await Deno.writeTextFile(
      big,
      `${KUBELET("big.lan")}\n` + "#".repeat(70 * 1024),
    );
    assertEquals(clusterDns(big), {});
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("clusterDns: a FIFO is not read", async () => {
  const dir = await makeTestDir();
  const fifo = `${dir}/resolv.fifo`;
  let writer: Deno.ChildProcess | undefined;
  try {
    assertEquals((await command("mkfifo", [fifo]).output()).success, true);
    // `dd` waits to open the FIFO for writing, with the content already in its
    // stdin. Without the regular-file check, the synchronous read opens the
    // FIFO, dd writes, and the content is trusted. With the check, nothing
    // opens it and dd is killed still waiting.
    writer = new Deno.Command("dd", {
      args: [`of=${fifo}`],
      clearEnv: true,
      env: { PATH: Deno.env.get("PATH") ?? "" },
      stdin: "piped",
      stdout: "null",
      stderr: "null",
    }).spawn();
    const stdin = writer.stdin.getWriter();
    await stdin.write(new TextEncoder().encode(`${KUBELET("fifo.lan")}\n`));
    await stdin.close();
    assertEquals(clusterDns(fifo), {});
  } finally {
    try {
      writer?.kill();
    } catch {
      // Already exited.
    }
    await writer?.status;
    await Deno.remove(dir, { recursive: true });
  }
});

// -- isClusterLocalHost -----------------------------------------------------

Deno.test("isClusterLocalHost: loopback, and absolute names under the proven domain, are local", () => {
  const local = [
    "http://vault.vault.svc.cluster.local.:8200",
    "http://x.cluster.local.:8200",
    "http://localhost:8200",
    "http://127.0.0.1:8200",
    "http://2130706433:8200",
    "http://[::1]:8200",
    "http://[0:0:0:0:0:0:0:1]:8200",
  ];
  for (const a of local) {
    assertEquals(isClusterLocalHost(h(a), CLUSTER), true, a);
  }
});

Deno.test("isClusterLocalHost: every relative name is remote, even with cluster DNS", () => {
  // ndots:5 sends each through the node's search suffixes first, and a name
  // nothing answers ends in an upstream query as written.
  const relative = [
    "http://vault:8200",
    "http://vault.vault.svc:8200",
    "http://vault.vault.svc.cluster.local:8200",
    "http://x.cluster.local:8200",
  ];
  for (const a of relative) {
    assertEquals(isClusterLocalHost(h(a), CLUSTER), false, a);
  }
});

Deno.test("isClusterLocalHost: without cluster DNS, only loopback is local", () => {
  assertEquals(
    isClusterLocalHost(
      h("http://vault.vault.svc.cluster.local.:8200"),
      NO_CLUSTER,
    ),
    false,
  );
  for (const a of ["http://localhost:8200", "http://[::1]:8200"]) {
    assertEquals(isClusterLocalHost(h(a), NO_CLUSTER), true, a);
  }
});

Deno.test("isClusterLocalHost: cluster.local is not trusted in a cluster with another domain", () => {
  const custom: ClusterDns = { domain: "corp.internal" };
  assertEquals(
    isClusterLocalHost(h("http://vault.vault.svc.cluster.local.:8200"), custom),
    false,
  );
  assertEquals(
    isClusterLocalHost(h("http://vault.vault.svc.corp.internal.:8200"), custom),
    true,
  );
});

Deno.test("isClusterLocalHost: remote names are remote", () => {
  const remote = [
    "http://vault.example.com.",
    "http://localhost.", // skips /etc/hosts, so it is a DNS query
    "http://vault.",
    "http://vault.vault.svc.",
    "http://cluster.local.", // the domain itself is not a name under it
    "http://xcluster.local.",
    "http://x.cluster.local.evil.com.",
    "http://a..cluster.local.", // empty label
    "http://127.attacker.com",
    "http://[2001:db8::1]",
    "http://[::ffff:127.0.0.1]",
    "http://0.0.0.0",
  ];
  for (const a of remote) {
    assertEquals(isClusterLocalHost(h(a), CLUSTER), false, a);
  }
});

// -- isDefaultTokenPath -----------------------------------------------------

Deno.test("isDefaultTokenPath: spellings of the default path match", () => {
  const spellings = [
    "/var/run/secrets/kubernetes.io/serviceaccount/token",
    "/run/secrets/kubernetes.io/serviceaccount/token",
    "/var/run/secrets/kubernetes.io/serviceaccount/..data/token",
    "/var/run//secrets/kubernetes.io/serviceaccount/token",
    "/var/run/./secrets/kubernetes.io/serviceaccount/./token",
  ];
  for (const p of spellings) assertEquals(isDefaultTokenPath(p), true, p);
  assertEquals(isDefaultTokenPath("/var/run/secrets/vault/token"), false);
});

Deno.test("isDefaultTokenPath: a symlink to the default token matches", async () => {
  // A stand-in for the kubelet layout: the "default" path is a symlink into a
  // timestamped directory, and the user points tokenPath at the target.
  const dir = await makeTestDir();
  try {
    await Deno.mkdir(`${dir}/..2026_12_11`);
    const target = `${dir}/..2026_12_11/token`;
    await Deno.writeTextFile(target, "jwt");
    const defaultPath = `${dir}/token`;
    // `ln`, not Deno.symlink: the latter needs unscoped read and write
    // permission, and the test task grants only .test-tmp. The target is
    // relative to the link's directory, as the kubelet writes it.
    const ln = await command("ln", ["-s", "..2026_12_11/token", defaultPath])
      .output();
    assertEquals(ln.success, true);
    await Deno.writeTextFile(`${dir}/other`, "jwt");
    assertEquals(isDefaultTokenPath(target, defaultPath), true);
    assertEquals(isDefaultTokenPath(`${dir}/other`, defaultPath), false);
    assertEquals(isDefaultTokenPath(`${dir}/missing`, defaultPath), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
