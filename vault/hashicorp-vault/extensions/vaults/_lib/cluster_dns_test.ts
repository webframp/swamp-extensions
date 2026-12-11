// SPDX-License-Identifier: Apache-2.0

import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  type ClusterDns,
  clusterDns,
  clusterDnsFrom,
  isClusterLocalHost,
  isDefaultTokenPath,
} from "./cluster_dns.ts";

/** Hostname as the URL parser produces it. */
const h = (address: string) => new URL(address).hostname;

/** A pod using cluster DNS with only the kubelet's search entries. */
const CLUSTER_FIRST: ClusterDns = {
  domains: new Set(["cluster.local"]),
  clusterFirst: true,
  searchConfined: true,
};

/** A pod using cluster DNS whose search list also has the node's domains. */
const CLUSTER_FIRST_NODE_SEARCH: ClusterDns = {
  ...CLUSTER_FIRST,
  searchConfined: false,
};

/** A pod whose resolv.conf is the node's (dnsPolicy: Default, hostNetwork). */
const NODE_DNS: ClusterDns = {
  domains: new Set(["cluster.local"]),
  clusterFirst: false,
  searchConfined: false,
};

/** The search line the kubelet writes for namespace `ns`. */
const KUBELET = (d: string) => `search ns.svc.${d} svc.${d} ${d}`;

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

Deno.test("clusterDnsFrom: a kubelet search line trusts its domain and proves cluster DNS", () => {
  const conf = [
    "nameserver 10.96.0.10",
    `${KUBELET("corp.internal")} example.com`,
    "options ndots:5",
  ].join("\n");
  const dns = clusterDnsFrom(conf);
  assertEquals([...dns.domains].sort(), ["cluster.local", "corp.internal"]);
  assertEquals(dns.clusterFirst, true);
  // example.com is a node search domain appended after the kubelet's.
  assertEquals(dns.searchConfined, false);
  const plain = clusterDnsFrom(KUBELET("cluster.local"));
  assertEquals(plain.clusterFirst, true);
  assertEquals(plain.searchConfined, true);
});

Deno.test("clusterDnsFrom: svc.D alone does not prove cluster DNS", () => {
  // Without <namespace>.svc.D a bare name never reaches a Service.
  for (const conf of ["search svc.cluster.local", "domain svc.cluster.local"]) {
    assertEquals(clusterDnsFrom(conf).clusterFirst, false, conf);
  }
});

Deno.test("clusterDnsFrom: an indented keyword is ignored, as in glibc", () => {
  const conf = `search corp.com\n  ${KUBELET("cluster.local")}\n`;
  assertEquals(clusterDnsFrom(conf).clusterFirst, false);
});

Deno.test("clusterDnsFrom: LOCALDOMAIN replaces the search list", () => {
  const conf = `${KUBELET("cluster.local")}\n`;
  assertEquals(clusterDnsFrom(conf, "corp.com").clusterFirst, false);
  assertEquals(clusterDnsFrom(conf, "  ").clusterFirst, true);
  assertEquals(clusterDnsFrom(conf, undefined).clusterFirst, true);
});

Deno.test("clusterDnsFrom: tabs, case and trailing dots parse", () => {
  const conf = "search\tA.SVC.K8S.LAN.\tSVC.K8S.LAN.\tK8S.LAN.\r\n";
  assertEquals(clusterDnsFrom(conf).domains.has("k8s.lan"), true);
});

Deno.test("clusterDnsFrom: entries that are not a kubelet pair add nothing", () => {
  const cases = [
    "search svc.example.com", // svc.D without D: a corporate subdomain
    "search example.com mysvc.example.com svc-x.example.com",
    "search svc.com com", // single-label domain
    "search svc.local local",
    "search svc..x .x", // empty label
    "domain svc.corp.internal", // a domain line is a one-entry search list
    "# search svc.corp.internal corp.internal",
  ];
  for (const conf of cases) {
    const dns = clusterDnsFrom(conf);
    assertEquals([...dns.domains], ["cluster.local"], conf);
    assertEquals(dns.clusterFirst, false, conf);
  }
});

Deno.test("clusterDnsFrom: the effective search list is the last one, as in glibc", () => {
  // A later search line replaces an earlier one.
  assertEquals(
    clusterDnsFrom(`${KUBELET("a.com")}\nsearch b.com\n`).domains.has("a.com"),
    false,
  );
  assertEquals(
    clusterDnsFrom(`search b.com\n${KUBELET("a.com")}\n`).domains.has("a.com"),
    true,
  );
  // An empty search line is skipped, not a reset.
  assertEquals(
    clusterDnsFrom(`${KUBELET("a.com")}\nsearch  \n`).domains.has("a.com"),
    true,
  );
  // A later domain line replaces the search list.
  const replaced = clusterDnsFrom(`${KUBELET("a.com")}\ndomain corp.com\n`);
  assertEquals(replaced.domains.has("a.com"), false);
  assertEquals(replaced.clusterFirst, false);
});

// -- clusterDns (file read) -------------------------------------------------

Deno.test("clusterDns: reads a resolv.conf file, and ignores a missing one", async () => {
  const dir = await makeTestDir();
  try {
    const path = `${dir}/resolv.conf`;
    await Deno.writeTextFile(path, `${KUBELET("corp.internal")}\n`);
    const dns = clusterDns(path);
    assertEquals([...dns.domains].sort(), ["cluster.local", "corp.internal"]);
    assertEquals(dns.clusterFirst, true);
    assertEquals(clusterDns(`${dir}/missing`).clusterFirst, false);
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
    assertEquals([...clusterDns(big).domains], ["cluster.local"]);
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
    const dns = clusterDns(fifo);
    assertEquals(dns.domains.has("fifo.lan"), false);
    assertEquals(dns.clusterFirst, false);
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

Deno.test("isClusterLocalHost: in-cluster names are local with cluster DNS", () => {
  const local = [
    "http://vault:8200",
    "http://vault.vault.svc:8200",
    "http://vault.vault.svc.cluster.local:8200",
    "http://vault.vault.svc.cluster.local.:8200",
    "http://x.cluster.local:8200",
    "http://x.cluster.local.:8200",
    "http://localhost:8200",
    "http://localhost.:8200",
    "http://127.0.0.1:8200",
    "http://2130706433:8200",
    "http://[::1]:8200",
    "http://[0:0:0:0:0:0:0:1]:8200",
  ];
  for (const a of local) {
    assertEquals(isClusterLocalHost(h(a), CLUSTER_FIRST), true, a);
  }
});

Deno.test("isClusterLocalHost: without cluster DNS, only loopback is local", () => {
  // The node's resolver answers every name, cluster.local included, and its
  // search list would turn `vault` into `vault.corp.com`.
  const remote = [
    "http://vault:8200",
    "http://vault.vault.svc:8200",
    "http://vault.vault.svc.cluster.local:8200",
  ];
  for (const a of remote) {
    assertEquals(isClusterLocalHost(h(a), NODE_DNS), false, a);
  }
  for (const a of ["http://localhost:8200", "http://[::1]:8200"]) {
    assertEquals(isClusterLocalHost(h(a), NODE_DNS), true, a);
  }
});

Deno.test("isClusterLocalHost: node search domains after the kubelet's make relative names remote", () => {
  // A missing Service `vault` would fall through to vault.corp.example.com.
  const dns = clusterDnsFrom(`${KUBELET("cluster.local")} corp.example.com`);
  assertEquals(dns, CLUSTER_FIRST_NODE_SEARCH);
  for (const a of ["http://vault:8200", "http://vault.vault.svc:8200"]) {
    assertEquals(isClusterLocalHost(h(a), dns), false, a);
  }
  // A fully qualified cluster name does not use the search list.
  assertEquals(
    isClusterLocalHost(h("http://vault.vault.svc.cluster.local:8200"), dns),
    true,
  );
});

Deno.test("isClusterLocalHost: remote names are remote", () => {
  const remote = [
    "http://vault.example.com",
    "http://vault.example.com.",
    "http://vault.", // absolute: the TLD "vault"
    "http://vault.vault.svc.", // absolute: skips the search list
    "http://vault.vault",
    "http://a.b.svc.evil.com",
    "http://vault.prod.svc.example.com",
    "http://evil.attacker.svc.com",
    "http://evil.svc.attacker.com",
    "http://x.cluster.local.evil.com",
    "http://xcluster.local",
    "http://cluster.local",
    "http://a..svc", // empty label
    "http://a..cluster.local",
    "http://127.attacker.com",
    "http://[2001:db8::1]",
    "http://[::ffff:127.0.0.1]",
    "http://0.0.0.0",
  ];
  for (const a of remote) {
    assertEquals(isClusterLocalHost(h(a), CLUSTER_FIRST), false, a);
  }
});

Deno.test("isClusterLocalHost: a custom domain counts only when trusted", () => {
  const host = h("http://vault.vault.svc.corp.internal:8200");
  assertEquals(isClusterLocalHost(host, CLUSTER_FIRST), false);
  assertEquals(
    isClusterLocalHost(host, clusterDnsFrom(KUBELET("corp.internal"))),
    true,
  );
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
