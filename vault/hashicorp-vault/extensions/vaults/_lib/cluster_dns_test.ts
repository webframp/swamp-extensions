// SPDX-License-Identifier: Apache-2.0

import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  clusterDomains,
  clusterDomainsFrom,
  isClusterLocalHost,
  isDefaultTokenPath,
} from "./cluster_dns.ts";

/** Hostname as the URL parser produces it. */
const h = (address: string) => new URL(address).hostname;

const DEFAULT = new Set(["cluster.local"]);

/** A temp dir under the one path the test task may read and write. */
async function makeTestDir(): Promise<string> {
  await Deno.mkdir(".test-tmp", { recursive: true });
  return await Deno.makeTempDir({ dir: ".test-tmp" });
}

// -- clusterDomainsFrom -----------------------------------------------------

Deno.test("clusterDomainsFrom: trusts the domain of a kubelet search line", () => {
  const conf = [
    "nameserver 10.96.0.10",
    "search team-a.svc.corp.internal svc.corp.internal corp.internal example.com",
    "options ndots:5",
  ].join("\n");
  assertEquals([...clusterDomainsFrom(conf)], ["corp.internal"]);
});

Deno.test("clusterDomainsFrom: tabs, case and trailing dots parse", () => {
  const conf = "search\tA.SVC.K8S.LAN.\tSVC.K8S.LAN.\tK8S.LAN.\r\n";
  assertEquals([...clusterDomainsFrom(conf)], ["k8s.lan"]);
});

Deno.test("clusterDomainsFrom: entries that are not a kubelet pair add nothing", () => {
  const cases = [
    "search svc.example.com", // svc.D without D: a corporate subdomain
    "search example.com mysvc.example.com svc-x.example.com",
    "search svc.com com", // single-label domain
    "search svc..x .x", // empty label
    "domain svc.corp.internal", // not a search line
    "# search svc.corp.internal corp.internal",
  ];
  for (const conf of cases) {
    assertEquals(clusterDomainsFrom(conf).size, 0, conf);
  }
});

Deno.test("clusterDomainsFrom: only the last search line counts", () => {
  const conf = "search svc.a.com a.com\nsearch b.com\n";
  assertEquals(clusterDomainsFrom(conf).size, 0);
  const later = "search b.com\nsearch svc.a.com a.com\n";
  assertEquals([...clusterDomainsFrom(later)], ["a.com"]);
});

// -- clusterDomains (file read) ---------------------------------------------

Deno.test("clusterDomains: reads a resolv.conf file, and ignores a missing one", async () => {
  const dir = await makeTestDir();
  try {
    const path = `${dir}/resolv.conf`;
    await Deno.writeTextFile(
      path,
      "search ns.svc.corp.internal svc.corp.internal corp.internal\n",
    );
    assertEquals([...clusterDomains(path)].sort(), [
      "cluster.local",
      "corp.internal",
    ]);
    assertEquals([...clusterDomains(`${dir}/missing`)], ["cluster.local"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("clusterDomains: an oversized or non-regular file is not read", async () => {
  const dir = await makeTestDir();
  try {
    const big = `${dir}/big.conf`;
    await Deno.writeTextFile(
      big,
      "search ns.svc.big.lan svc.big.lan big.lan\n" + "#".repeat(70 * 1024),
    );
    assertEquals([...clusterDomains(big)], ["cluster.local"]);
    assertEquals([...clusterDomains(dir)], ["cluster.local"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// -- isClusterLocalHost -----------------------------------------------------

Deno.test("isClusterLocalHost: in-cluster names are local", () => {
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
    assertEquals(isClusterLocalHost(h(a), DEFAULT), true, a);
  }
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
    assertEquals(isClusterLocalHost(h(a), DEFAULT), false, a);
  }
});

Deno.test("isClusterLocalHost: a custom domain counts only when trusted", () => {
  const host = h("http://vault.vault.svc.corp.internal:8200");
  assertEquals(isClusterLocalHost(host, DEFAULT), false);
  const trusted = new Set(["cluster.local", "corp.internal"]);
  assertEquals(isClusterLocalHost(host, trusted), true);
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
    // permission, and the test task grants only .test-tmp.
    const ln = await new Deno.Command("ln", {
      // Relative to the link's directory, as the kubelet writes it.
      args: ["-s", "..2026_12_11/token", defaultPath],
      clearEnv: true,
      env: { PATH: Deno.env.get("PATH") ?? "" },
    }).output();
    assertEquals(ln.success, true);
    await Deno.writeTextFile(`${dir}/other`, "jwt");
    assertEquals(isDefaultTokenPath(target, defaultPath), true);
    assertEquals(isDefaultTokenPath(`${dir}/other`, defaultPath), false);
    assertEquals(isDefaultTokenPath(`${dir}/missing`, defaultPath), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
