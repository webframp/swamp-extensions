// SPDX-License-Identifier: Apache-2.0

import { assertEquals } from "jsr:@std/assert@1.0.19";
import { clusterDomainsFrom, isClusterLocalHost } from "./cluster_dns.ts";

/** Hostname as the URL parser produces it. */
const h = (address: string) => new URL(address).hostname;

const DEFAULT = new Set(["cluster.local"]);

Deno.test("clusterDomainsFrom: reads svc.<domain> entries from a pod's search line", () => {
  const conf = [
    "nameserver 10.96.0.10",
    "search team-a.svc.corp.internal svc.corp.internal corp.internal example.com",
    "options ndots:5",
  ].join("\n");
  assertEquals([...clusterDomainsFrom(conf)].sort(), ["corp.internal"]);
});

Deno.test("clusterDomainsFrom: a corporate search list adds nothing", () => {
  // A bare domain, and a label that merely ends in "svc", are not cluster
  // domains.
  const conf = "search example.com mysvc.example.com prod.svc-x.example.com\n";
  assertEquals(clusterDomainsFrom(conf).size, 0);
});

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
    "http://vault.",
    "http://vault.vault",
    "http://a.b.svc.evil.com",
    "http://vault.prod.svc.example.com",
    "http://evil.attacker.svc.com",
    "http://evil.svc.attacker.com",
    "http://x.cluster.local.evil.com",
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
