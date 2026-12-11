// HashiCorp Vault Provider Tests
// SPDX-License-Identifier: Apache-2.0

import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  context as otelContext,
  SpanStatusCode,
  trace as otelTrace,
} from "npm:@opentelemetry/api@1.10.0";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "npm:@opentelemetry/sdk-trace-base@2.12.0";
import { AsyncLocalStorageContextManager } from "npm:@opentelemetry/context-async-hooks@2.12.0";
import { assertVaultExportConformance } from "@swamp-club/swamp-testing";
import { z } from "npm:zod@4.6.7";
import { vault } from "./hashicorp.ts";
import { defaultTokenPathFor } from "./_lib/cluster_dns.ts";

// ---------------------------------------------------------------------------
// Export conformance tests
// ---------------------------------------------------------------------------

Deno.test("vault export conforms to VaultProvider contract", () => {
  assertVaultExportConformance(vault, {
    validConfigs: [
      { address: "https://vault.example.com:8200", token: "hvs.xxx" },
      {
        address: "https://vault.example.com",
        token: "hvs.xxx",
        mount: "kv",
      },
      {
        address: "https://vault.example.com",
        token: "hvs.xxx",
        kvVersion: "1",
      },
      {
        address: "https://vault.example.com",
        token: "hvs.xxx",
        namespace: "admin",
      },
    ],
    invalidConfigs: [
      { address: "not-a-url", token: "hvs.xxx" }, // Invalid URL
      { address: "https://v.example.com", auth: { method: "kubernetes" } }, // No role
      { address: "https://v.example.com", auth: { method: "auto" } }, // No role
      { address: "https://v.example.com", auth: { method: "ldap" } }, // Unknown method
    ],
  });
});

Deno.test("createProvider throws on missing address", () => {
  const originalAddr = Deno.env.get("VAULT_ADDR");
  Deno.env.delete("VAULT_ADDR");
  try {
    assertThrows(
      () => vault.createProvider("bad-vault", { token: "hvs.xxx" }),
      Error,
      "No Vault address found",
    );
  } finally {
    if (originalAddr !== undefined) Deno.env.set("VAULT_ADDR", originalAddr);
  }
});

Deno.test("createProvider throws on missing token when no env or file", async () => {
  // HOME points at a nonexistent dir so ~/.vault-token won't be found.
  await withEnv(
    { VAULT_TOKEN: undefined, HOME: "/tmp/nonexistent-vault-test-dir" },
    () => {
      assertThrows(
        () =>
          vault.createProvider("bad-vault", {
            address: "https://vault.example.com",
          }),
        Error,
        "No Vault token found",
      );
      return Promise.resolve();
    },
  );
});

Deno.test("createProvider accepts valid config", () => {
  const provider = vault.createProvider("test-vault", {
    address: "https://vault.example.com:8200",
    token: "hvs.test-token",
  });
  assertEquals(provider.getName(), "test-vault");
});

// ---------------------------------------------------------------------------
// Mock Vault Server
// ---------------------------------------------------------------------------

interface MockVaultServer {
  url: string;
  server: Deno.HttpServer;
  secrets: Map<string, Record<string, unknown>>;
  lastHeaders: Headers | null;
}

function startMockVaultServer(kvVersion: "1" | "2" = "2"): MockVaultServer {
  const secrets = new Map<string, Record<string, unknown>>();
  let lastHeaders: Headers | null = null;

  const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
    lastHeaders = req.headers;
    const url = new URL(req.url);
    const path = url.pathname;

    // Verify token is present
    const token = req.headers.get("X-Vault-Token");
    if (!token) {
      return Response.json({ errors: ["missing client token"] }, {
        status: 403,
      });
    }

    // KV v2 paths: /v1/secret/data/<key> and /v1/secret/metadata/<key>
    // KV v1 paths: /v1/secret/<key>
    const dataMatch = path.match(/^\/v1\/secret\/data\/(.+)$/);
    const metadataMatch = path.match(/^\/v1\/secret\/metadata(?:\/(.*))?$/);
    const v1Match = path.match(/^\/v1\/secret\/([^/]+.*)$/);

    // Handle KV v2 data operations
    if (kvVersion === "2" && dataMatch) {
      const key = dataMatch[1];

      if (req.method === "GET") {
        const data = secrets.get(key);
        if (!data) {
          return Response.json({ errors: ["secret not found"] }, {
            status: 404,
          });
        }
        return Response.json({ data: { data } });
      }

      if (req.method === "POST") {
        const body = await req.json();
        secrets.set(key, body.data);
        return Response.json({ data: { version: 1 } });
      }
    }

    // Handle KV v2 list operations
    if (kvVersion === "2" && metadataMatch && req.method === "LIST") {
      const prefix = metadataMatch[1] || "";
      const keys: string[] = [];
      // Real Vault returns decoded names in a LIST response while matching on
      // the request path, which is encoded. Mirroring that is what makes the
      // recursion-encoding test meaningful.
      const decodeSegment = (segment: string): string => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      };

      for (const key of secrets.keys()) {
        if (prefix) {
          if (key.startsWith(prefix + "/")) {
            const remainder = key.slice(prefix.length + 1);
            const parts = remainder.split("/").map(decodeSegment);
            if (parts.length > 1) {
              const folder = parts[0] + "/";
              if (!keys.includes(folder)) keys.push(folder);
            } else {
              keys.push(parts[0]);
            }
          }
        } else {
          const parts = key.split("/").map(decodeSegment);
          if (parts.length > 1) {
            const folder = parts[0] + "/";
            if (!keys.includes(folder)) keys.push(folder);
          } else {
            keys.push(parts[0]);
          }
        }
      }

      if (keys.length === 0) {
        return Response.json({ errors: ["no secrets found"] }, { status: 404 });
      }

      return Response.json({ data: { keys } });
    }

    // Handle KV v1 operations
    if (kvVersion === "1" && v1Match) {
      const key = v1Match[1];

      if (req.method === "GET") {
        const data = secrets.get(key);
        if (!data) {
          return Response.json({ errors: ["secret not found"] }, {
            status: 404,
          });
        }
        return Response.json({ data });
      }

      if (req.method === "POST") {
        const body = await req.json();
        secrets.set(key, body);
        return Response.json({});
      }

      if (req.method === "LIST") {
        const keys = [...secrets.keys()].filter((k) =>
          k === key || k.startsWith(key + "/")
        );
        if (keys.length === 0) {
          return Response.json({ errors: ["no secrets found"] }, {
            status: 404,
          });
        }
        return Response.json({ data: { keys } });
      }
    }

    return Response.json({ errors: ["not found"] }, { status: 404 });
  });

  const addr = server.addr as Deno.NetAddr;
  return {
    url: `http://localhost:${addr.port}`,
    server,
    secrets,
    lastHeaders,
  };
}

// ---------------------------------------------------------------------------
// Behavioral tests - KV v2
// ---------------------------------------------------------------------------

Deno.test({
  name: "hashicorp vault: get returns stored secret (KV v2)",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      secrets.set("my-key", { value: "my-secret-value" });
      const result = await provider.get("my-key");
      assertEquals(result, "my-secret-value");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: get rejects for missing secret (KV v2)",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      await assertRejects(
        () => provider.get("nonexistent"),
        Error,
        "failed",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "hashicorp vault: a network-level failure names the operation and key, not just the raw fetch error",
  sanitizeResources: false,
  fn: async () => {
    // Bind and immediately close a port so the address is unreachable —
    // simulates a connection-refused / DNS-style failure below the HTTP layer.
    const probe = Deno.serve({ port: 0, onListen() {} }, () => new Response());
    const addr = probe.addr as Deno.NetAddr;
    const unreachableUrl = `http://localhost:${addr.port}`;
    await probe.shutdown();

    const provider = vault.createProvider("test", {
      address: unreachableUrl,
      token: "test-token",
      kvVersion: "2",
    });

    const err = await assertRejects(
      () => provider.get("my-key"),
      Error,
      "Vault get request failed (key: my-key)",
    );
    assertEquals(err.message.includes("could not reach"), true);
  },
});

Deno.test({
  name: "hashicorp vault: put stores secret (KV v2)",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      await provider.put("new-key", "new-value");
      assertEquals(secrets.get("new-key"), { value: "new-value" });
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: put stores JSON object (KV v2)",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      await provider.put("json-key", '{"user":"admin","pass":"secret"}');
      assertEquals(secrets.get("json-key"), { user: "admin", pass: "secret" });
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: get returns JSON for multi-field secrets (KV v2)",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      secrets.set("multi-key", { user: "admin", pass: "secret" });
      const result = await provider.get("multi-key");
      assertEquals(JSON.parse(result), { user: "admin", pass: "secret" });
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: list returns stored keys (KV v2)",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      secrets.set("key-a", { value: "a" });
      secrets.set("key-b", { value: "b" });

      const keys = await provider.list();
      assertEquals(keys.includes("key-a"), true);
      assertEquals(keys.includes("key-b"), true);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: list returns empty array for empty KV v2 mount",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      const keys = await provider.list();
      assertEquals(keys, []);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: list handles 200 with missing keys field (KV v2)",
  sanitizeResources: false,
  fn: async () => {
    // Simulates Vault returning 200 with {"data":{}} when ?list=true is used
    // on an empty KV v2 mount (Vault 1.19+ behavior)
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      if (req.method === "LIST") {
        return Response.json({
          request_id: "test",
          data: {},
          warnings: ["Endpoint ignored these unrecognized parameters: [list]"],
        });
      }
      return Response.json({ errors: ["not found"] }, { status: 404 });
    });

    const addr = server.addr as Deno.NetAddr;
    const url = `http://localhost:${addr.port}`;

    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        mount: "secret",
        kvVersion: "2",
      });

      const keys = await provider.list();
      assertEquals(keys, []);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: custom mount path is used",
  sanitizeResources: false,
  fn: async () => {
    // Create a server that checks the path includes the custom mount
    let requestedPath = "";
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      requestedPath = new URL(req.url).pathname;
      return Response.json({ data: { data: { value: "test" } } });
    });

    const addr = server.addr as Deno.NetAddr;
    const url = `http://localhost:${addr.port}`;

    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        mount: "custom-kv",
        kvVersion: "2",
      });

      await provider.get("test-key");
      assertEquals(requestedPath.includes("custom-kv"), true);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: namespace header is sent when configured",
  sanitizeResources: false,
  fn: async () => {
    let capturedHeaders: Headers | null = null;
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      capturedHeaders = req.headers;
      return Response.json({ data: { data: { value: "test" } } });
    });

    const addr = server.addr as Deno.NetAddr;
    const url = `http://localhost:${addr.port}`;

    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        namespace: "admin/team-a",
      });

      await provider.get("test-key");
      assertEquals(capturedHeaders!.get("X-Vault-Namespace"), "admin/team-a");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: getName returns vault name",
  fn: () => {
    const provider = vault.createProvider("my-hashi-vault", {
      address: "https://vault.example.com",
      token: "test",
    });
    assertEquals(provider.getName(), "my-hashi-vault");
  },
});

// ---------------------------------------------------------------------------
// Behavioral tests - KV v1
// ---------------------------------------------------------------------------

Deno.test({
  name: "hashicorp vault: get returns stored secret (KV v1)",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("1");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "1",
      });

      secrets.set("my-key", { value: "my-v1-secret" });
      const result = await provider.get("my-key");
      assertEquals(result, "my-v1-secret");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: put stores secret (KV v1)",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("1");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "1",
      });

      await provider.put("v1-key", "v1-value");
      assertEquals(secrets.get("v1-key"), { value: "v1-value" });
    } finally {
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Hardening: key validation and path encoding
// ---------------------------------------------------------------------------

Deno.test({
  name: "hashicorp vault: keys containing .. are rejected",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      // Without validation these reach a different mount, or a different
      // Vault API entirely: secret/data/../../sys is not a secret.
      for (const key of ["../../sys/health", "a/../../b", ".."]) {
        await assertRejects(() => provider.get(key), Error, "path segments");
        await assertRejects(
          () => provider.put(key, "x"),
          Error,
          "path segments",
        );
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: absolute and empty keys are rejected",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });
      await assertRejects(() => provider.get("/absolute"), Error, "relative");
      await assertRejects(() => provider.get(""), Error, "empty");
      for (const key of ["a//b", "trailing/"]) {
        await assertRejects(
          () => provider.get(key),
          Error,
          "empty path segment",
        );
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: list encodes directory names when recursing",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      // A `?` in a directory name ends the path and starts a query string when
      // it is interpolated raw, so everything under that directory goes
      // missing from the listing.
      await provider.put("dir?x/inner", "v");
      assertEquals(await provider.list(), ["dir?x/inner"]);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "hashicorp vault: key segments are percent-encoded, separators kept",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const provider = vault.createProvider("test", {
        address: url,
        token: "test-token",
        kvVersion: "2",
      });

      // A space and a question mark would otherwise change the request path
      // or start a query string. The nested path must still nest.
      const key = "team a/db?prod";
      await provider.put(key, "encoded-secret");
      assertEquals(await provider.get(key), "encoded-secret");
      // The mock keys off the raw request path, so this shows the segments
      // were percent-encoded while the separator stayed a separator.
      assertEquals(secrets.has("team%20a/db%3Fprod"), true);
      assertEquals(secrets.has(key), false);
    } finally {
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// OpenTelemetry spans
//
// These tests assert two things that matter equally: the spans carry enough to
// be useful, and they carry nothing that could expose a secret. The absence
// assertions are the point — a span that reports success while leaking a token
// is worse than no span.
// ---------------------------------------------------------------------------

/**
 * Runs `fn` with a TracerProvider installed and returns the spans it produced.
 *
 * The flush-then-yield before teardown is not decoration: InMemorySpanExporter
 * defers its export callback through a timer, and Deno's test sanitizer reports
 * that timer as a leak if the provider is torn down first.
 */
async function withSpans(
  fn: (exporter: InMemorySpanExporter) => Promise<void>,
): Promise<ReadableSpan[]> {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const ctxManager = new AsyncLocalStorageContextManager().enable();
  otelContext.setGlobalContextManager(ctxManager);
  otelTrace.setGlobalTracerProvider(provider);
  try {
    await fn(exporter);
    await provider.forceFlush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return exporter.getFinishedSpans();
  } finally {
    await provider.forceFlush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    otelTrace.disable();
    otelContext.disable();
    ctxManager.disable();
    await provider.shutdown();
  }
}

/** Attribute keys on a span, sorted, for exact-set comparison. */
function attrKeys(span: ReadableSpan): string[] {
  return Object.keys(span.attributes).sort();
}

function spanNamed(spans: ReadableSpan[], name: string): ReadableSpan {
  const found = spans.find((s) => s.name === name);
  if (!found) {
    throw new Error(
      `no span named "${name}"; got ${spans.map((s) => s.name).join(", ")}`,
    );
  }
  return found;
}

/** Everything a span could carry, flattened for canary searching. */
function spanText(span: ReadableSpan): string {
  return JSON.stringify({
    name: span.name,
    attributes: span.attributes,
    status: span.status,
    events: span.events,
    links: span.links,
  });
}

const OTEL_VAULT_CONFIG = { token: "hvs.canary-token-4f21", kvVersion: "2" };

Deno.test({
  name: "otel: get emits a span with the documented attribute set",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("prod-secrets", {
          address: url,
          ...OTEL_VAULT_CONFIG,
        });
        secrets.set("db/password", { value: "s3cret" });
        assertEquals(await provider.get("db/password"), "s3cret");
      });

      const span = spanNamed(spans, "Vault get");
      assertEquals(span.instrumentationScope.name, "@webframp/hashicorp-vault");
      assertEquals(attrKeys(span), [
        "rpc.method",
        "rpc.service",
        "rpc.system",
        "vault.kv_version",
        "vault.name",
        "vault.secret_key",
      ]);
      assertEquals(span.attributes["vault.name"], "prod-secrets");
      assertEquals(span.attributes["vault.secret_key"], "db/password");
      assertEquals(span.attributes["rpc.method"], "get");
      assertEquals(span.attributes["rpc.system"], "vault");
      assertEquals(span.status.code, SpanStatusCode.UNSET);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "otel: put emits a span and never carries the value",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockVaultServer("2");
    try {
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("prod-secrets", {
          address: url,
          ...OTEL_VAULT_CONFIG,
        });
        await provider.put("db/password", "SECRET-CANARY-9b31");
      });

      const span = spanNamed(spans, "Vault put");
      assertEquals(span.attributes["rpc.method"], "put");
      assertEquals(span.attributes["vault.secret_key"], "db/password");
      for (const s of spans) {
        assertEquals(
          spanText(s).includes("SECRET-CANARY-9b31"),
          false,
          `secret value present in span "${s.name}"`,
        );
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "otel: list reports keys returned and emits one child span per request",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("prod-secrets", {
          address: url,
          ...OTEL_VAULT_CONFIG,
        });
        secrets.set("top", { value: "a" });
        secrets.set("nested/inner", { value: "b" });
        assertEquals(await provider.list(), ["nested/inner", "top"]);
      });

      const parent = spanNamed(spans, "Vault list");
      assertEquals(parent.attributes["vault.keys_returned"], 2);
      assertEquals(attrKeys(parent), [
        "rpc.method",
        "rpc.service",
        "rpc.system",
        "vault.keys_returned",
        "vault.kv_version",
        "vault.name",
        "vault.truncated",
      ]);
      assertEquals(parent.attributes["vault.truncated"], false);

      // One request at the root, one for the nested directory.
      const children = spans.filter((s) => s.name === "Vault LIST");
      assertEquals(children.length, 2);
      for (const child of children) {
        assertEquals(
          child.parentSpanContext?.spanId,
          parent.spanContext().spanId,
        );
      }
      assertEquals(
        children.map((c) => c.attributes["vault.list_depth"]).sort(),
        [0, 1],
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "otel: a failed get is marked ERROR with a type and no message",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockVaultServer("2");
    try {
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("prod-secrets", {
          address: url,
          ...OTEL_VAULT_CONFIG,
        });
        await assertRejects(() => provider.get("missing"), Error);
      });

      const span = spanNamed(spans, "Vault get");
      assertEquals(span.status.code, SpanStatusCode.ERROR);
      // No description: the host already publishes the thrown message, and a
      // vault error message is built from output this extension does not
      // control.
      assertEquals(span.status.message, undefined);
      assertEquals(span.attributes["error.type"], "Error");
      // recordException would publish exception.message and a stack trace.
      assertEquals(span.events.length, 0);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "otel: a Vault error echoing the submitted value does not leak it",
  sanitizeResources: false,
  fn: async () => {
    // A server that rejects the write and quotes the value back, which is the
    // shape that turns an error message into a secret disclosure.
    const secret = "SECRET-ECHOED-BY-SERVER-7c4d";
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      const body = await req.text();
      const echoed = JSON.parse(body).data.value;
      return Response.json(
        { errors: [`rejected value: ${echoed}`] },
        { status: 400 },
      );
    });
    const url = `http://localhost:${(server.addr as Deno.NetAddr).port}`;

    try {
      let thrown: Error | undefined;
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("prod-secrets", {
          address: url,
          ...OTEL_VAULT_CONFIG,
        });
        thrown = await assertRejects(
          () => provider.put("db/password", secret),
          Error,
        );
      });

      // The message the host will publish must not contain the secret.
      assertEquals(thrown?.message.includes(secret), false);
      assertEquals(thrown?.message.includes("[redacted]"), true);
      for (const s of spans) {
        assertEquals(
          spanText(s).includes(secret),
          false,
          `secret present in span "${s.name}"`,
        );
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "otel: no span field carries the Vault token",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, secrets } = startMockVaultServer("2");
    try {
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("prod-secrets", {
          address: url,
          ...OTEL_VAULT_CONFIG,
        });
        secrets.set("k", { value: "v" });
        await provider.get("k");
        await provider.put("k2", "another");
        await provider.list();
        await assertRejects(() => provider.get("nope"), Error);
      });

      assertEquals(spans.length > 0, true);
      for (const s of spans) {
        const text = spanText(s);
        assertEquals(
          text.includes("hvs.canary-token-4f21"),
          false,
          `token present in span "${s.name}"`,
        );
        assertEquals(
          text.includes("X-Vault-Token"),
          false,
          `header name present in span "${s.name}"`,
        );
        // The address is fine to record, the full URL is not — it would carry
        // the key path in a second, unaudited place.
        assertEquals(text.includes("/v1/secret/"), false);
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "otel: a JSON secret's field values are redacted, not just the wrapper",
  sanitizeResources: false,
  fn: async () => {
    // A JSON value is stored field by field, so a server that quotes a rejected
    // field back never mentions the string the caller passed.
    const fieldSecret = "FIELD-LEVEL-CANARY-5e88";
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      const body = await req.json();
      return Response.json(
        { errors: [`rejected password: ${body.data.password}`] },
        { status: 400 },
      );
    });
    const url = `http://localhost:${(server.addr as Deno.NetAddr).port}`;

    try {
      let thrown: Error | undefined;
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("prod-secrets", {
          address: url,
          ...OTEL_VAULT_CONFIG,
        });
        thrown = await assertRejects(
          () =>
            provider.put(
              "db/creds",
              JSON.stringify({ user: "svc", password: fieldSecret }),
            ),
          Error,
        );
      });

      assertEquals(thrown?.message.includes(fieldSecret), false);
      assertEquals(thrown?.message.includes("[redacted]"), true);
      for (const s of spans) {
        assertEquals(
          spanText(s).includes(fieldSecret),
          false,
          `secret present in span "${s.name}"`,
        );
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "otel: a listing cut short by the depth cap is marked truncated",
  sanitizeResources: false,
  fn: async () => {
    // A server that always reports one more directory, so the walk can only end
    // by hitting MAX_DEPTH.
    let requests = 0;
    const server = Deno.serve({ port: 0, onListen() {} }, () => {
      requests++;
      return Response.json({ data: { keys: ["deeper/"] } });
    });
    const url = `http://localhost:${(server.addr as Deno.NetAddr).port}`;

    try {
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("prod-secrets", {
          address: url,
          ...OTEL_VAULT_CONFIG,
        });
        assertEquals(await provider.list(), []);
      });

      const parent = spanNamed(spans, "Vault list");
      // Without the flag this span would report zero keys and look like an
      // empty mount rather than a walk that gave up.
      assertEquals(parent.attributes["vault.truncated"], true);
      assertEquals(parent.attributes["vault.keys_returned"], 0);
      // Ten levels of recursion, ten requests — the cap held.
      assertEquals(requests, 10);
    } finally {
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Kubernetes and JWT login
//
// `sanitizeResources: false` throughout this section, as in the rest of the
// file: fetch keeps HTTP connections to the local test servers alive past the
// end of a test, which the resource sanitizer reports as a leak.
//
// Every test logs in as a unique role. The login cache is module-scoped and
// keyed by address and role, and a test server's port can be reused by a later
// test, so a shared role could hand one test another test's token.
// ---------------------------------------------------------------------------

const TEST_TMP_ROOT = ".test-tmp";

/** A temp dir under the one path the test task may read and write. */
async function makeTestDir(): Promise<string> {
  await Deno.mkdir(TEST_TMP_ROOT, { recursive: true });
  return await Deno.makeTempDir({ dir: TEST_TMP_ROOT });
}

/** Sets (or, for `undefined`, deletes) env vars around `fn`, restoring them after. */
async function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    saved.set(k, Deno.env.get(k));
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

/** Shifts `Date.now` forward by `offsetMs` around `fn`. */
async function withClockOffset<T>(
  offsetMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const realNow = Date.now;
  Date.now = () => realNow() + offsetMs;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

/** Resolves once `cond` holds, polling briefly; throws after two seconds. */
async function waitFor(cond: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * Lets a background login's response be processed after the server saw it.
 * Generous, because a slow CI runner is the only thing that can make it short.
 */
async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 200));
}

/** Env with no token anywhere, so the token chain can only fail. */
const NO_TOKEN_ENV = {
  VAULT_TOKEN: undefined,
  HOME: "/tmp/nonexistent-vault-test-dir",
  KUBERNETES_SERVICE_HOST: undefined,
};

interface LoginRecord {
  path: string;
  method: string;
  namespace: string | null;
  body: { role?: string; jwt?: string };
}

interface DataRecord {
  method: string;
  path: string;
  token: string | null;
  namespace: string | null;
  body: string;
}

interface LoginServer {
  url: string;
  server: Deno.HttpServer;
  logins: LoginRecord[];
  data: DataRecord[];
}

interface LoginServerOptions {
  /** Response to the Nth login (0-based). Defaults to issuing `token-N`. */
  login?: (n: number, body: LoginRecord["body"]) => Response;
  /** Response to a data request. Defaults to a stored `value` for any token. */
  data?: (record: DataRecord) => Response;
}

const LEASE_SECONDS = 600;

function startLoginServer(opts: LoginServerOptions = {}): LoginServer {
  const logins: LoginRecord[] = [];
  const data: DataRecord[] = [];
  const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/v1/auth/")) {
      const body = await req.json();
      const n = logins.length;
      logins.push({
        path,
        method: req.method,
        namespace: req.headers.get("X-Vault-Namespace"),
        body,
      });
      return opts.login?.(n, body) ??
        Response.json({
          auth: {
            client_token: `token-${n}`,
            lease_duration: LEASE_SECONDS,
            renewable: false,
          },
        });
    }
    const record: DataRecord = {
      method: req.method,
      path,
      token: req.headers.get("X-Vault-Token"),
      namespace: req.headers.get("X-Vault-Namespace"),
      body: await req.text(),
    };
    data.push(record);
    if (opts.data) return opts.data(record);
    if (req.method === "LIST") {
      return Response.json({ data: { keys: ["a"] } });
    }
    return Response.json({ data: { data: { value: "the-secret" } } });
  });
  const addr = server.addr as Deno.NetAddr;
  return { url: `http://localhost:${addr.port}`, server, logins, data };
}

/** Writes a JWT file and returns its path. */
async function writeJwt(dir: string, jwt: string): Promise<string> {
  const path = `${dir}/token`;
  await Deno.writeTextFile(path, jwt);
  return path;
}

/** A kubernetes-auth config for `url` with a unique role. */
function k8sConfig(
  url: string,
  tokenPath: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    address: url,
    auth: {
      method: "kubernetes",
      role: `role-${crypto.randomUUID()}`,
      tokenPath,
      ...extra,
    },
  };
}

/** Runs `fn` against a login server and a JWT file, cleaning up both. */
async function withLoginServer(
  opts: LoginServerOptions,
  jwt: string,
  fn: (server: LoginServer, tokenPath: string, dir: string) => Promise<void>,
): Promise<void> {
  const server = startLoginServer(opts);
  const dir = await makeTestDir();
  try {
    await fn(server, await writeJwt(dir, jwt), dir);
  } finally {
    await server.server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
}

// -- Schema -----------------------------------------------------------------

Deno.test("auth schema: rejects invalid login configs", () => {
  const base = { address: "https://vault.example.com" };
  const invalid: Record<string, unknown>[] = [
    { ...base, auth: { method: "kubernetes" } },
    { ...base, auth: { method: "jwt", role: "" } },
    { ...base, auth: { method: "auto" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "/abs" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "a/../sys" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "a//b" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "." } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "" } },
    { ...base, token: "t", auth: { method: "kubernetes", role: "r" } },
    { ...base, token: "t", auth: { method: "jwt", role: "r" } },
    { ...base, token: "t", auth: { method: "auto", role: "r" } },
    // Each of these passes a "." / ".." segment check but is URL structure.
    { ...base, auth: { method: "kubernetes", role: "r", mount: "%2e%2e/sys" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "%2E%2e/x" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "a\\..\\sys" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "k8s?x=" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "k8s#" } },
    { ...base, auth: { method: "kubernetes", role: "r", mount: "k 8s" } },
    // A misspelled field must not be dropped in favour of the default.
    {
      ...base,
      auth: { method: "kubernetes", role: "r", tokenpath: "/var/run/x" },
    },
    {
      ...base,
      auth: { method: "kubernetes", role: "r", loginTimeoutSeconds: 0 },
    },
  ];
  for (const config of invalid) {
    assertEquals(
      vault.configSchema.safeParse(config).success,
      false,
      `expected rejection: ${JSON.stringify(config)}`,
    );
  }
});

Deno.test("auth schema: accepts valid login configs", () => {
  const base = { address: "https://vault.example.com" };
  const valid: Record<string, unknown>[] = [
    { ...base, token: "t", auth: { method: "token" } },
    { ...base, auth: { method: "kubernetes", role: "r" } },
    { ...base, auth: { method: "jwt", role: "r", mount: "jwt/k8s-prod" } },
    { ...base, auth: { method: "jwt", role: "r", mount: "oidc_v1.2-x" } },
    // Switching a login config to "token" only needs `method` changed.
    {
      ...base,
      auth: { method: "token", role: "r", tokenPath: "/x", mount: "k8s" },
    },
    {
      ...base,
      namespace: "admin/team-a",
      auth: { method: "auto", role: "r", namespace: "admin" },
    },
  ];
  for (const config of valid) {
    assertEquals(
      vault.configSchema.safeParse(config).success,
      true,
      `expected acceptance: ${JSON.stringify(config)}`,
    );
  }
});

// -- Login request ----------------------------------------------------------

Deno.test({
  name: "kubernetes login: sends role and JWT, then uses the issued token",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-abc-123\n", async (s, tokenPath) => {
      const config = k8sConfig(s.url, tokenPath);
      const role = (config.auth as { role: string }).role;
      const provider = vault.createProvider("k8s", config);
      // No request leaves createProvider: the login waits for first use.
      assertEquals(s.logins.length, 0);

      assertEquals(await provider.get("app/db"), "the-secret");
      assertEquals(s.logins.length, 1);
      assertEquals(s.logins[0].method, "POST");
      assertEquals(s.logins[0].path, "/v1/auth/kubernetes/login");
      // The file's trailing newline is not part of the JWT.
      assertEquals(s.logins[0].body, { role, jwt: "jwt-abc-123" });
      assertEquals(s.logins[0].namespace, null);
      assertEquals(s.data[0].token, "token-0");
    });
  },
});

Deno.test({
  name: "jwt login: defaults to the jwt mount, and an explicit mount wins",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-x", async (s, tokenPath) => {
      const viaDefault = vault.createProvider("jwt", {
        address: s.url,
        auth: { method: "jwt", role: `r-${crypto.randomUUID()}`, tokenPath },
      });
      await viaDefault.get("k");
      const viaMount = vault.createProvider("jwt2", {
        address: s.url,
        auth: {
          method: "jwt",
          role: `r-${crypto.randomUUID()}`,
          tokenPath,
          mount: "jwt/k8s-prod",
        },
      });
      await viaMount.get("k");
      assertEquals(s.logins.map((l) => l.path), [
        "/v1/auth/jwt/login",
        "/v1/auth/jwt/k8s-prod/login",
      ]);
    });
  },
});

Deno.test({
  name:
    "kubernetes login: auth.namespace goes on the login, namespace on the data request",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-ns", async (s, tokenPath) => {
      const provider = vault.createProvider("ns", {
        ...k8sConfig(s.url, tokenPath, { namespace: "admin" }),
        namespace: "admin/team-a",
      });
      await provider.get("k");
      assertEquals(s.logins[0].namespace, "admin");
      assertEquals(s.data[0].namespace, "admin/team-a");

      // Without auth.namespace, the login inherits the top-level namespace.
      const inherited = vault.createProvider("ns2", {
        ...k8sConfig(s.url, tokenPath),
        namespace: "team-b",
      });
      await inherited.get("k");
      assertEquals(s.logins[1].namespace, "team-b");
    });
  },
});

// -- Lifecycle --------------------------------------------------------------

Deno.test({
  name: "kubernetes login: concurrent requests share one login",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-sf", async (s, tokenPath) => {
      const provider = vault.createProvider("sf", k8sConfig(s.url, tokenPath));
      await Promise.all(
        Array.from({ length: 8 }, (_, i) => provider.get(`k${i}`)),
      );
      assertEquals(s.logins.length, 1);
      assertEquals(s.data.length, 8);
    });
  },
});

Deno.test({
  name: "kubernetes login: providers for the same identity share a token",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-share", async (s, tokenPath) => {
      const config = k8sConfig(s.url, tokenPath);
      await vault.createProvider("a", config).get("k");
      await vault.createProvider("b", config).get("k");
      assertEquals(s.logins.length, 1);
    });
  },
});

Deno.test({
  name: "kubernetes login: a failed login is not cached",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      login: (n) =>
        n === 0
          ? Response.json({ errors: ["temporarily unavailable"] }, {
            status: 500,
          })
          : Response.json({
            auth: { client_token: "good", lease_duration: LEASE_SECONDS },
          }),
    };
    await withLoginServer(opts, "jwt-retry", async (s, tokenPath) => {
      const provider = vault.createProvider(
        "f",
        k8sConfig(s.url, tokenPath),
      );
      await assertRejects(
        () => provider.get("k"),
        Error,
        "temporarily unavailable",
      );
      assertEquals(await provider.get("k"), "the-secret");
      assertEquals(s.logins.length, 2);
      assertEquals(s.data.map((d) => d.token), ["good"]);
    });
  },
});

Deno.test({
  name: "kubernetes login: the JWT file is re-read on every login",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-v1", async (s, tokenPath) => {
      const provider = vault.createProvider("rot", k8sConfig(s.url, tokenPath));
      await provider.get("k");
      await Deno.writeTextFile(tokenPath, "jwt-v2");
      // Past the refresh point of the first token.
      await withClockOffset(LEASE_SECONDS * 1000, () => provider.get("k"));
      assertEquals(s.logins.map((l) => l.body.jwt), ["jwt-v1", "jwt-v2"]);
    });
  },
});

Deno.test({
  name:
    "kubernetes login: a token is replaced a minute before expiry, not sooner",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-exp", async (s, tokenPath) => {
      const provider = vault.createProvider("exp", k8sConfig(s.url, tokenPath));
      await provider.get("k");
      await withClockOffset(
        (LEASE_SECONDS - 61) * 1000,
        () => provider.get("k"),
      );
      assertEquals(s.logins.length, 1);
      await withClockOffset(
        (LEASE_SECONDS - 59) * 1000,
        () => provider.get("k"),
      );
      await waitFor(() => s.logins.length === 2);
      assertEquals(s.logins.length, 2);
    });
  },
});

Deno.test({
  name:
    "kubernetes login: a very short lease is used for most of its life, not once",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      login: (n) =>
        Response.json({ auth: { client_token: `t${n}`, lease_duration: 1 } }),
    };
    await withLoginServer(opts, "jwt-short", async (s, tokenPath) => {
      const provider = vault.createProvider(
        "short",
        k8sConfig(s.url, tokenPath),
      );
      for (let i = 0; i < 5; i++) await provider.get("k");
      await withClockOffset(700, () => provider.get("k"));
      assertEquals(s.logins.length, 1);
      // A 1s lease is refreshed 0.2s early, not on every call.
      await withClockOffset(850, () => provider.get("k"));
      await waitFor(() => s.logins.length === 2);
      assertEquals(s.logins.length, 2);
    });
  },
});

Deno.test({
  name: "kubernetes login: a lease_duration of 0 never expires",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      login: () =>
        Response.json({ auth: { client_token: "forever", lease_duration: 0 } }),
    };
    await withLoginServer(opts, "jwt-zero", async (s, tokenPath) => {
      const provider = vault.createProvider(
        "zero",
        k8sConfig(s.url, tokenPath),
      );
      await provider.get("k");
      await withClockOffset(
        10 * 365 * 86_400_000,
        () => provider.get("k"),
      );
      assertEquals(s.logins.length, 1);
    });
  },
});

// -- 403 retry --------------------------------------------------------------

const DENIED = () =>
  Response.json({ errors: ["permission denied"] }, { status: 403 });

Deno.test({
  name: "403 retry: a rejected login token logs in again and retries once",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      data: (r) =>
        r.token === "token-0"
          ? DENIED()
          : Response.json({ data: { data: { value: "after-relogin" } } }),
    };
    await withLoginServer(opts, "jwt-403", async (s, tokenPath) => {
      const spans = await withSpans(async () => {
        const provider = vault.createProvider(
          "r",
          k8sConfig(s.url, tokenPath),
        );
        assertEquals(await provider.get("k"), "after-relogin");
      });
      assertEquals(s.logins.length, 2);
      assertEquals(s.data.map((d) => d.token), ["token-0", "token-1"]);
      assertEquals(
        spanNamed(spans, "Vault get").attributes[
          "vault.auth_relogin"
        ],
        true,
      );
    });
  },
});

Deno.test({
  name: "403 retry: a second 403 is thrown, with no further retry",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer(
      { data: DENIED },
      "jwt-403b",
      async (s, tokenPath) => {
        const provider = vault.createProvider(
          "r",
          k8sConfig(s.url, tokenPath),
        );
        await assertRejects(
          () => provider.get("k"),
          Error,
          "Vault get failed: permission denied (key: k)",
        );
        assertEquals(s.logins.length, 2);
        assertEquals(s.data.length, 2);
      },
    );
  },
});

Deno.test({
  name: "403 retry: a static token's 403 is thrown without a login",
  sanitizeResources: false,
  fn: async () => {
    const s = startLoginServer({ data: DENIED });
    try {
      const provider = vault.createProvider("static", {
        address: s.url,
        token: "static-token",
      });
      await assertRejects(() => provider.get("k"), Error, "permission denied");
      assertEquals(s.logins.length, 0);
      assertEquals(s.data.length, 1);
    } finally {
      await s.server.shutdown();
    }
  },
});

Deno.test({
  name: "403 retry: put replays the same body",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      data: (r) =>
        r.token === "token-0" ? DENIED() : Response.json({ data: {} }),
    };
    await withLoginServer(opts, "jwt-put", async (s, tokenPath) => {
      const provider = vault.createProvider("p", k8sConfig(s.url, tokenPath));
      await provider.put("k", JSON.stringify({ a: "1", b: "2" }));
      assertEquals(s.data.length, 2);
      assertEquals(s.data[0].body, s.data[1].body);
      assertEquals(JSON.parse(s.data[1].body), { data: { a: "1", b: "2" } });
    });
  },
});

Deno.test({
  name: "403 retry: list refreshes the token mid-walk",
  sanitizeResources: false,
  fn: async () => {
    // The first token works for the root listing, then is revoked.
    const opts: LoginServerOptions = {
      data: (r) => {
        if (r.path.endsWith("/metadata")) {
          return Response.json({ data: { keys: ["dir/"] } });
        }
        return r.token === "token-0"
          ? DENIED()
          : Response.json({ data: { keys: ["leaf"] } });
      },
    };
    await withLoginServer(opts, "jwt-list", async (s, tokenPath) => {
      const provider = vault.createProvider("l", k8sConfig(s.url, tokenPath));
      assertEquals(await provider.list(), ["dir/leaf"]);
      assertEquals(s.logins.length, 2);
    });
  },
});

Deno.test({
  name:
    "403 retry: concurrent 403s on the same token cause one re-login, not one each",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      data: (r) =>
        r.token === "token-0"
          ? DENIED()
          : Response.json({ data: { data: { value: "v" } } }),
    };
    await withLoginServer(opts, "jwt-cc", async (s, tokenPath) => {
      const provider = vault.createProvider("cc", k8sConfig(s.url, tokenPath));
      // Both calls share the first login and are both denied. Whichever
      // invalidates second finds a newer login in flight or cached and keeps it.
      await Promise.all([provider.get("a"), provider.get("b")]);
      assertEquals(s.logins.length, 2);
      assertEquals(s.data.filter((d) => d.token === "token-1").length, 2);
    });
  },
});

// -- auto -------------------------------------------------------------------

Deno.test({
  name: "auto: logs in through kubernetes inside a pod",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-auto", async (s, tokenPath) => {
      await withEnv(
        { ...NO_TOKEN_ENV, KUBERNETES_SERVICE_HOST: "10.0.0.1" },
        async () => {
          const provider = vault.createProvider("auto", {
            address: s.url,
            auth: {
              method: "auto",
              role: `r-${crypto.randomUUID()}`,
              tokenPath,
            },
          });
          await provider.get("k");
          assertEquals(s.logins[0].path, "/v1/auth/kubernetes/login");
          assertEquals(s.data[0].token, "token-0");
        },
      );
    });
  },
});

Deno.test({
  name: "auto: uses the token chain outside a pod or without a token file",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-auto2", async (s, tokenPath, dir) => {
      const cases: [string | undefined, string][] = [
        [undefined, tokenPath], // not in a pod
        ["10.0.0.1", `${dir}/missing`], // in a pod, no mounted token
      ];
      for (const [host, path] of cases) {
        await withEnv(
          {
            ...NO_TOKEN_ENV,
            VAULT_TOKEN: "chain-token",
            KUBERNETES_SERVICE_HOST: host,
          },
          async () => {
            const provider = vault.createProvider("auto", {
              address: s.url,
              auth: {
                method: "auto",
                role: `r-${crypto.randomUUID()}`,
                tokenPath: path,
              },
            });
            await provider.get("k");
          },
        );
      }
      assertEquals(s.logins.length, 0);
      assertEquals(s.data.map((d) => d.token), ["chain-token", "chain-token"]);
    });
  },
});

Deno.test({
  name: "auto: a failed kubernetes login does not fall back to the token chain",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      login: () =>
        Response.json({ errors: ["service account not authorized"] }, {
          status: 403,
        }),
    };
    await withLoginServer(opts, "jwt-auto3", async (s, tokenPath) => {
      await withEnv(
        {
          ...NO_TOKEN_ENV,
          VAULT_TOKEN: "chain-token",
          KUBERNETES_SERVICE_HOST: "10.0.0.1",
        },
        async () => {
          const provider = vault.createProvider("auto", {
            address: s.url,
            auth: {
              method: "auto",
              role: `r-${crypto.randomUUID()}`,
              tokenPath,
            },
          });
          const err = await assertRejects(() => provider.get("k"), Error);
          assertEquals(
            err.message.includes("service account not authorized"),
            true,
          );
          // The hint for a dev workspace running in Kubernetes.
          assertEquals(err.message.includes("set auth.method to token"), true);
          assertEquals(s.data.length, 0);
        },
      );
    });
  },
});

Deno.test({
  name: "kubernetes: VAULT_TOKEN and ~/.vault-token are never consulted",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-noenv", async (s, tokenPath, dir) => {
      await Deno.writeTextFile(`${dir}/.vault-token`, "stale-file-token");
      await withEnv({ VAULT_TOKEN: "stale-env-token", HOME: dir }, async () => {
        const provider = vault.createProvider(
          "k",
          k8sConfig(s.url, tokenPath),
        );
        await provider.get("k");
        assertEquals(s.data[0].token, "token-0");
      });
    });
  },
});

// -- Client-side errors -----------------------------------------------------

Deno.test({
  name: "kubernetes: a missing token file fails before any request",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "unused", async (s, _tokenPath, dir) => {
      const missing = `${dir}/no-such-token`;
      const provider = vault.createProvider("m", k8sConfig(s.url, missing));
      const err = await assertRejects(() => provider.get("k"), Error);
      assertEquals(err.message.includes(missing), true);
      assertEquals(err.message.includes("automountServiceAccountToken"), true);
      assertEquals(s.logins.length + s.data.length, 0);
    });
  },
});

Deno.test({
  name: "kubernetes: a login response without client_token is a clear error",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      login: () => Response.json({ auth: null, warnings: ["odd"] }),
    };
    await withLoginServer(opts, "jwt-notoken", async (s, tokenPath) => {
      const provider = vault.createProvider("n", k8sConfig(s.url, tokenPath));
      await assertRejects(
        () => provider.get("k"),
        Error,
        "returned no auth.client_token",
      );
      assertEquals(s.data.length, 0);
    });
  },
});

// -- Redaction and spans ----------------------------------------------------

Deno.test({
  name: "otel: a login error echoing the JWT does not leak it",
  sanitizeResources: false,
  fn: async () => {
    const jwt = "SA-JWT-CANARY-91ab";
    const opts: LoginServerOptions = {
      login: (_n, body) =>
        Response.json({ errors: [`invalid jwt ${body.jwt}`] }, { status: 400 }),
    };
    await withLoginServer(opts, jwt, async (s, tokenPath) => {
      let thrown: Error | undefined;
      const config = k8sConfig(s.url, tokenPath);
      const role = (config.auth as { role: string }).role;
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("red", config);
        thrown = await assertRejects(() => provider.get("k"), Error);
      });
      assertEquals(thrown?.message.includes(jwt), false);
      assertEquals(
        thrown?.message.startsWith(
          `Vault kubernetes login failed (role: ${role}, mount: kubernetes): ` +
            "invalid jwt [redacted]",
        ),
        true,
      );
      for (const sp of spans) {
        assertEquals(spanText(sp).includes(jwt), false);
      }
    });
  },
});

Deno.test({
  name:
    "otel: the login span nests under the operation, with allow-listed attributes only",
  sanitizeResources: false,
  fn: async () => {
    const jwt = "SA-JWT-CANARY-span";
    const opts: LoginServerOptions = {
      login: () =>
        Response.json({
          auth: {
            client_token: "CLIENT-TOKEN-CANARY",
            accessor: "ACCESSOR-CANARY",
            lease_duration: LEASE_SECONDS,
          },
        }),
    };
    await withLoginServer(opts, jwt, async (s, tokenPath) => {
      const config = k8sConfig(s.url, tokenPath);
      const role = (config.auth as { role: string }).role;
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("spans", config);
        await provider.get("k");
        await provider.get("k2");
      });
      const logins = spans.filter((sp) => sp.name === "Vault login");
      // The second get hits the cache, which emits no span.
      assertEquals(logins.length, 1);
      const login = logins[0];
      assertEquals(attrKeys(login), [
        "rpc.method",
        "rpc.service",
        "rpc.system",
        "vault.auth_method",
        "vault.auth_mount",
        "vault.auth_role",
        "vault.name",
      ]);
      assertEquals(login.attributes["vault.auth_method"], "kubernetes");
      assertEquals(login.attributes["vault.auth_mount"], "kubernetes");
      assertEquals(login.attributes["vault.auth_role"], role);
      const get = spans.find((sp) =>
        sp.name === "Vault get" && sp.attributes["vault.secret_key"] === "k"
      );
      assertEquals(
        login.parentSpanContext?.spanId,
        get?.spanContext().spanId,
      );
      for (const sp of spans) {
        const text = spanText(sp);
        for (const canary of [jwt, "CLIENT-TOKEN-CANARY", "ACCESSOR-CANARY"]) {
          assertEquals(text.includes(canary), false, `${canary} in ${sp.name}`);
        }
      }
    });
  },
});

// -- Address and TLS --------------------------------------------------------

Deno.test({
  name: "address: VAULT_ADDR is used when address is unset",
  sanitizeResources: false,
  fn: async () => {
    const s = startLoginServer();
    try {
      await withEnv({ VAULT_ADDR: `${s.url}/` }, async () => {
        const provider = vault.createProvider("env", { token: "t" });
        assertEquals(await provider.get("k"), "the-secret");
      });
      assertEquals(s.data[0].path, "/v1/secret/data/k");
    } finally {
      await s.server.shutdown();
    }
  },
});

Deno.test("address: config address wins over VAULT_ADDR", async () => {
  await withEnv({ VAULT_ADDR: "not a url" }, () => {
    // Would throw if VAULT_ADDR were consulted.
    vault.createProvider("cfg", {
      address: "https://vault.example.com",
      token: "t",
    });
    return Promise.resolve();
  });
});

Deno.test("address: an invalid VAULT_ADDR is rejected", async () => {
  await withEnv({ VAULT_ADDR: "not a url" }, () => {
    assertThrows(
      () => vault.createProvider("bad", { token: "t" }),
      Error,
      "VAULT_ADDR is not a valid http:// or https:// URL",
    );
    return Promise.resolve();
  });
});

Deno.test("caCertPath: an unreadable file fails at createProvider", () => {
  assertThrows(
    () =>
      vault.createProvider("ca", {
        address: "https://vault.example.com",
        token: "t",
        caCertPath: ".test-tmp/does-not-exist.pem",
      }),
    Error,
    'Cannot read caCertPath ".test-tmp/does-not-exist.pem"',
  );
});

/** Generates a CA and a localhost leaf certificate signed by it. */
async function generateCerts(dir: string): Promise<void> {
  const run = async (args: string[]) => {
    const out = await new Deno.Command("openssl", {
      args,
      cwd: dir,
      // A clean env: Deno refuses to spawn with an inherited LD_LIBRARY_PATH
      // (Nix shells set it) unless --allow-run is unscoped.
      clearEnv: true,
      env: { PATH: Deno.env.get("PATH") ?? "" },
      stdout: "null",
      stderr: "piped",
    }).output();
    if (!out.success) {
      throw new Error(
        `openssl ${args[0]} failed: ${new TextDecoder().decode(out.stderr)}`,
      );
    }
  };
  await run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-days",
    "1",
    "-subj",
    "/CN=test-ca",
  ]);
  await run([
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "leaf.key",
    "-out",
    "leaf.csr",
    "-subj",
    "/CN=localhost",
  ]);
  await Deno.writeTextFile(
    `${dir}/ext.cnf`,
    "subjectAltName=DNS:localhost\n",
  );
  await run([
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "leaf.pem",
    "-days",
    "1",
    "-extfile",
    "ext.cnf",
  ]);
}

Deno.test({
  name: "caCertPath: login and data requests trust the private CA",
  sanitizeResources: false,
  fn: async () => {
    const dir = await makeTestDir();
    let server: Deno.HttpServer | undefined;
    try {
      await generateCerts(dir);
      const tokenPath = await writeJwt(dir, "jwt-tls");
      let logins = 0;
      server = Deno.serve({
        port: 0,
        onListen() {},
        cert: await Deno.readTextFile(`${dir}/leaf.pem`),
        key: await Deno.readTextFile(`${dir}/leaf.key`),
      }, (req) => {
        if (new URL(req.url).pathname.startsWith("/v1/auth/")) {
          logins++;
          return Response.json({
            auth: { client_token: "tls-token", lease_duration: LEASE_SECONDS },
          });
        }
        return Response.json({ data: { data: { value: "over-tls" } } });
      });
      const url = `https://localhost:${(server.addr as Deno.NetAddr).port}`;
      const withoutCa = vault.createProvider(
        "tls0",
        k8sConfig(url, tokenPath),
      );
      await assertRejects(
        () => withoutCa.get("k"),
        Error,
        "Vault login request failed",
      );

      const provider = vault.createProvider("tls", {
        ...k8sConfig(url, tokenPath),
        caCertPath: `${dir}/ca.pem`,
      });
      assertEquals(await provider.get("k"), "over-tls");
      assertEquals(logins, 1);
    } finally {
      await server?.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

// -- Review hardening -------------------------------------------------------

Deno.test({
  name:
    "kubernetes login: a login that never answers times out and is not cached",
  sanitizeResources: false,
  fn: async () => {
    let release!: () => void;
    const hang = new Promise<void>((r) => release = r);
    let logins = 0;
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      if (new URL(req.url).pathname.startsWith("/v1/auth/")) {
        logins++;
        if (logins === 1) {
          await hang;
          return new Response("late", { status: 500 });
        }
        return Response.json({
          auth: { client_token: "second", lease_duration: LEASE_SECONDS },
        });
      }
      return Response.json({ data: { data: { value: "v" } } });
    });
    const url = `http://localhost:${(server.addr as Deno.NetAddr).port}`;
    const dir = await makeTestDir();
    try {
      const tokenPath = await writeJwt(dir, "jwt-hang");
      const provider = vault.createProvider(
        "hang",
        k8sConfig(url, tokenPath, { loginTimeoutSeconds: 0.2 }),
      );
      await assertRejects(() => provider.get("k"), Error, "did not complete");
      assertEquals(await provider.get("k"), "v");
      assertEquals(logins, 2);
    } finally {
      release();
      await server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "kubernetes login: a failed refresh keeps using the old token until it expires",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      login: (n) =>
        n === 0
          ? Response.json({
            auth: { client_token: "token-0", lease_duration: LEASE_SECONDS },
          })
          : Response.json({ errors: ["vault sealed"] }, { status: 503 }),
    };
    await withLoginServer(opts, "jwt-fallback", async (s, tokenPath) => {
      const provider = vault.createProvider(
        "fb",
        k8sConfig(s.url, tokenPath),
      );
      await provider.get("k");
      // Inside the refresh window: the refresh fails, the old token works.
      // The clock stays shifted until the background refresh has settled, so
      // its failure handler sees the same time as the reads.
      await withSpans(async (exporter) => {
        await withClockOffset((LEASE_SECONDS - 30) * 1000, async () => {
          assertEquals(await provider.get("k"), "the-secret");
          // The login span ends with ERROR before the rejection reaches the
          // failure handler, which then runs in the same microtask drain. So
          // once the span is visible from a timer, the handler has run, and
          // the read below cannot pass by joining the refresh still in flight.
          await waitFor(() =>
            exporter.getFinishedSpans().some((sp) =>
              sp.name === "Vault login" &&
              sp.status.code === SpanStatusCode.ERROR
            )
          );
          await new Promise((r) => setTimeout(r, 0));
          // The old token was put back: no login within the retry backoff.
          await provider.get("k");
          assertEquals(s.logins.length, 2);
        });
      });
      assertEquals(s.data.map((d) => d.token), [
        "token-0",
        "token-0",
        "token-0",
      ]);
      // After the five-second backoff, still before expiry: another
      // background attempt, and the old token is still served.
      await withClockOffset((LEASE_SECONDS - 24) * 1000, async () => {
        // Poll with reads rather than sleeping: until the first refresh's
        // failure has been handled, a read joins it and starts no login.
        const deadline = performance.now() + 2000;
        while (s.logins.length < 3) {
          if (performance.now() > deadline) throw new Error("no third login");
          await provider.get("k");
          await new Promise((r) => setTimeout(r, 5));
        }
        await settle();
      });
      assertEquals(s.data.at(-1)?.token, "token-0");
      // Past expiry there is nothing to fall back to.
      await withClockOffset(
        (LEASE_SECONDS + 1) * 1000,
        () => assertRejects(() => provider.get("k"), Error, "vault sealed"),
      );
    });
  },
});

Deno.test({
  name: "kubernetes login: a token Vault rejected is not reused as a fallback",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      login: (n) =>
        n === 0
          ? Response.json({
            auth: { client_token: "token-0", lease_duration: LEASE_SECONDS },
          })
          : Response.json({ errors: ["vault sealed"] }, { status: 503 }),
      data: DENIED,
    };
    await withLoginServer(opts, "jwt-nofb", async (s, tokenPath) => {
      const provider = vault.createProvider(
        "nofb",
        k8sConfig(s.url, tokenPath),
      );
      await assertRejects(() => provider.get("k"), Error, "vault sealed");
      // One request with token-0, then the re-login failed: no retry with
      // the refused token.
      assertEquals(s.data.length, 1);
    });
  },
});

Deno.test({
  name:
    "kubernetes login: a non-numeric or negative lease_duration is rejected",
  sanitizeResources: false,
  fn: async () => {
    for (const lease of ["3600", -1, null]) {
      const opts: LoginServerOptions = {
        login: () =>
          Response.json({ auth: { client_token: "t", lease_duration: lease } }),
      };
      await withLoginServer(opts, "jwt-lease", async (s, tokenPath) => {
        const provider = vault.createProvider(
          "lease",
          k8sConfig(s.url, tokenPath),
        );
        await assertRejects(
          () => provider.get("k"),
          Error,
          "invalid auth.lease_duration",
        );
        assertEquals(s.data.length, 0);
      });
    }
  },
});

Deno.test({
  name: "kubernetes: a token path that is not a regular file is refused",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "unused", async (s, _tokenPath, dir) => {
      const provider = vault.createProvider("dir", k8sConfig(s.url, dir));
      await assertRejects(
        () => provider.get("k"),
        Error,
        "not a regular file",
      );
      assertEquals(s.logins.length, 0);
    });
  },
});

Deno.test({
  name: "kubernetes: an empty token file is refused before any request",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "  \n", async (s, tokenPath) => {
      const provider = vault.createProvider(
        "empty",
        k8sConfig(s.url, tokenPath),
      );
      await assertRejects(() => provider.get("k"), Error, "is empty");
      assertEquals(s.logins.length, 0);
    });
  },
});

Deno.test({
  name: "kubernetes login: identities that differ only around a | do not share",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-pipe", async (s, tokenPath) => {
      // Joined with "|", both are "<url>|x|m|q|<id>|y|<path>|jwt".
      const id = crypto.randomUUID();
      await vault.createProvider("a", {
        address: s.url,
        auth: {
          method: "jwt",
          role: `${id}|y`,
          tokenPath,
          namespace: "x|m",
          mount: "q",
        },
      }).get("k");
      await vault.createProvider("b", {
        address: s.url,
        auth: {
          method: "jwt",
          role: `q|${id}|y`,
          tokenPath,
          namespace: "x",
          mount: "m",
        },
      }).get("k");
      assertEquals(s.logins.length, 2);
    });
  },
});

Deno.test("caCertPath: a file with no PEM certificate is refused", async () => {
  const dir = await makeTestDir();
  try {
    await Deno.writeTextFile(`${dir}/junk.pem`, "not a certificate");
    assertThrows(
      () =>
        vault.createProvider("ca", {
          address: "https://vault.example.com",
          token: "t",
          caCertPath: `${dir}/junk.pem`,
        }),
      Error,
      "holds no PEM certificate",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name:
    "kubernetes login: callers use the old token while a refresh is pending",
  sanitizeResources: false,
  fn: async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => release = r);
    let logins = 0;
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      if (new URL(req.url).pathname.startsWith("/v1/auth/")) {
        const n = logins++;
        // Hold the refresh open until the test releases it.
        if (n === 1) await gate;
        return Response.json({
          auth: { client_token: `token-${n}`, lease_duration: LEASE_SECONDS },
        });
      }
      return Response.json({
        data: { data: { value: req.headers.get("X-Vault-Token") } },
      });
    });
    const url = `http://localhost:${(server.addr as Deno.NetAddr).port}`;
    const dir = await makeTestDir();
    try {
      const tokenPath = await writeJwt(dir, "jwt-swr");
      const provider = vault.createProvider("swr", k8sConfig(url, tokenPath));
      assertEquals(await provider.get("k"), "token-0");
      await withClockOffset((LEASE_SECONDS - 30) * 1000, async () => {
        // The refresh hangs, yet both reads answer at once with token-0.
        assertEquals(await provider.get("k"), "token-0");
        assertEquals(await provider.get("k"), "token-0");
        assertEquals(logins, 2);
        release();
        await waitFor(() => logins === 2);
        await settle();
        assertEquals(await provider.get("k"), "token-1");
      });
    } finally {
      release();
      await server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

/**
 * A server for the invalidate-during-refresh cases: login 0 issues token-0,
 * login 1 (the refresh) waits until a data request with token-0 has been
 * refused, then answers with `refresh`.
 */
function startRefreshRaceServer(refresh: () => Response): {
  url: string;
  server: Deno.HttpServer;
  logins: () => number;
  tokensSeen: string[];
} {
  let denied!: () => void;
  const deniedOnce = new Promise<void>((r) => denied = r);
  let logins = 0;
  const tokensSeen: string[] = [];
  const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
    if (new URL(req.url).pathname.startsWith("/v1/auth/")) {
      const n = logins++;
      if (n === 0) {
        return Response.json({
          auth: { client_token: "token-0", lease_duration: LEASE_SECONDS },
        });
      }
      if (n === 1) {
        await deniedOnce;
        return refresh();
      }
      return Response.json({
        auth: { client_token: `token-${n}`, lease_duration: LEASE_SECONDS },
      });
    }
    const token = req.headers.get("X-Vault-Token") ?? "";
    tokensSeen.push(token);
    if (token === "token-0" && new URL(req.url).pathname.endsWith("/slow")) {
      denied();
      return DENIED();
    }
    return Response.json({ data: { data: { value: token } } });
  });
  return {
    url: `http://localhost:${(server.addr as Deno.NetAddr).port}`,
    server,
    logins: () => logins,
    tokensSeen,
  };
}

Deno.test({
  name:
    "kubernetes login: a token refused during a refresh is dropped, and the retry waits for the refresh",
  sanitizeResources: false,
  fn: async () => {
    const r = startRefreshRaceServer(() =>
      Response.json({
        auth: { client_token: "token-1", lease_duration: LEASE_SECONDS },
      })
    );
    const dir = await makeTestDir();
    try {
      const tokenPath = await writeJwt(dir, "jwt-race-ok");
      const provider = vault.createProvider(
        "race",
        k8sConfig(r.url, tokenPath),
      );
      await provider.get("warm");
      await withClockOffset((LEASE_SECONDS - 30) * 1000, async () => {
        // Starts the refresh, is served token-0, is refused, then joins the
        // refresh in flight rather than starting a login of its own.
        assertEquals(await provider.get("slow"), "token-1");
      });
      assertEquals(r.logins(), 2);
      assertEquals(r.tokensSeen, ["token-0", "token-0", "token-1"]);
    } finally {
      await r.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "kubernetes login: a token refused during a failed refresh is not reused",
  sanitizeResources: false,
  fn: async () => {
    const r = startRefreshRaceServer(() =>
      Response.json({ errors: ["vault sealed"] }, { status: 503 })
    );
    const dir = await makeTestDir();
    try {
      const tokenPath = await writeJwt(dir, "jwt-race-fail");
      const provider = vault.createProvider(
        "race",
        k8sConfig(r.url, tokenPath),
      );
      await provider.get("warm");
      await withClockOffset((LEASE_SECONDS - 30) * 1000, async () => {
        await assertRejects(
          () => provider.get("slow"),
          Error,
          "vault sealed",
        );
      });
      // token-0 was refused once and never sent again.
      assertEquals(r.tokensSeen, ["token-0", "token-0"]);
      assertEquals(r.logins(), 2);
    } finally {
      await r.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "kubernetes login: a client_token with a control character is refused",
  sanitizeResources: false,
  fn: async () => {
    const opts: LoginServerOptions = {
      login: () =>
        Response.json({
          auth: { client_token: "TOKEN-CANARY\u0000x", lease_duration: 60 },
        }),
    };
    await withLoginServer(opts, "jwt-ctl", async (s, tokenPath) => {
      const provider = vault.createProvider("ctl", k8sConfig(s.url, tokenPath));
      const err = await assertRejects(
        () => provider.get("k"),
        Error,
        "returned no auth.client_token",
      );
      assertEquals(err.message.includes("TOKEN-CANARY"), false);
      assertEquals(s.data.length, 0);
    });
  },
});

Deno.test("caCertPath: a path that is not a regular file is refused", async () => {
  const dir = await makeTestDir();
  try {
    assertThrows(
      () =>
        vault.createProvider("ca", {
          address: "https://vault.example.com",
          token: "t",
          caCertPath: dir,
        }),
      Error,
      "not a regular file",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "kubernetes login: entries that differ in timeout do not share a login",
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-to", async (s, tokenPath) => {
      const config = k8sConfig(s.url, tokenPath);
      const auth = config.auth as Record<string, unknown>;
      await vault.createProvider("a", config).get("k");
      await vault.createProvider("b", {
        ...config,
        auth: { ...auth, loginTimeoutSeconds: 5 },
      }).get("k");
      assertEquals(s.logins.length, 2);
    });
  },
});

Deno.test(
  "auth schema: a token conflict is reported alongside other errors",
  () => {
    const result = vault.configSchema.safeParse({
      address: "https://vault.example.com",
      token: "t",
      auth: { method: "kubernetes" },
    });
    assertEquals(result.success, false);
    const paths = result.error!.issues.map((i) => i.path.join("."));
    assertEquals(paths.includes("token"), true);
    assertEquals(paths.includes("auth.role"), true);
  },
);

Deno.test({
  name: 'kubernetes login: auth.namespace "" logs in at the root namespace',
  sanitizeResources: false,
  fn: async () => {
    await withLoginServer({}, "jwt-root", async (s, tokenPath) => {
      const provider = vault.createProvider("root", {
        ...k8sConfig(s.url, tokenPath, { namespace: "" }),
        namespace: "team-a",
      });
      await provider.get("k");
      assertEquals(s.logins[0].namespace, null);
      assertEquals(s.data[0].namespace, "team-a");
    });
  },
});

// -- Plain-HTTP warning and sensitive token ---------------------------------

/** Captures console.warn around `fn`. */
function captureWarnings(fn: () => void): string[] {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return warnings;
}

Deno.test("plain-http warning: the default token over http to a remote host warns once", () => {
  // A unique host per test run: the warning is deduplicated per process.
  const address = `http://vault-${crypto.randomUUID()}.example.com:8200`;
  const config = {
    address,
    auth: { method: "kubernetes", role: "r" },
  };
  const warnings = captureWarnings(() => {
    vault.createProvider("w1", config);
    vault.createProvider("w2", config);
  });
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0].includes("plain http"), true);
  assertEquals(warnings[0].includes('audience "vault"'), true);
});

Deno.test("plain-http warning: remote hosts that look local still warn", () => {
  // Each address is made unique so the per-address dedup cannot hide a miss.
  const id = crypto.randomUUID().slice(0, 8);
  const addresses = [
    `http://[2001:db8::${id.slice(0, 4)}]:8200`, // IPv6 has no Service names
    `http://[::ffff:8.8.${parseInt(id.slice(0, 2), 16)}.8]`, // mapped IPv4
    `http://127.${id}.example.com`, // starts with 127. but is a DNS name
    `http://127.0.0.1.${id}.nip.io`,
    `http://evil.svc.${id}.com`, // "svc" not in the namespace position
    `http://vault.prod.svc.${id}.example.com`, // untrusted domain after svc
    `http://x.cluster.local.${id}.com`,
  ];
  const warnings = captureWarnings(() => {
    for (const address of addresses) {
      vault.createProvider("remote", {
        address,
        auth: { method: "jwt", role: "r" },
      });
    }
  });
  assertEquals(warnings.length, addresses.length);
});

Deno.test("plain-http warning: other spellings of the default token path warn", () => {
  const spellings = [
    "/run/secrets/kubernetes.io/serviceaccount/token",
    "/var/run/secrets/kubernetes.io/serviceaccount/..data/token",
    "/var/run//secrets/kubernetes.io/serviceaccount/token",
    "/var/run/./secrets/kubernetes.io/serviceaccount/token",
  ];
  const warnings = captureWarnings(() => {
    for (const tokenPath of spellings) {
      vault.createProvider("run", {
        address: `http://vault-${crypto.randomUUID()}.example.com`,
        auth: { method: "kubernetes", role: "r", tokenPath },
      });
    }
  });
  assertEquals(warnings.length, spellings.length);
});

Deno.test("plain-http warning: no warning for https, loopback, or a projected token", async () => {
  await withEnv(NO_PROXY_ENV, () => {
    const cases: Record<string, unknown>[] = [
      { address: "https://vault.example.com", tokenPath: undefined },
      // Cluster names count as local only when the pod's resolv.conf shows
      // cluster DNS, and the test task cannot read /etc/resolv.conf, so they
      // are covered in _lib/cluster_dns_test.ts. Loopback never depends on it.
      { address: "http://127.0.0.1:8200", tokenPath: undefined },
      { address: "http://2130706433:8200", tokenPath: undefined }, // 127.0.0.1
      { address: "http://[::1]:8200", tokenPath: undefined },
      { address: "http://localhost:8200", tokenPath: undefined },
      {
        address: `http://remote-${crypto.randomUUID()}.example.com`,
        tokenPath: "/var/run/secrets/vault/token",
      },
    ];
    const warnings = captureWarnings(() => {
      for (const c of cases) {
        vault.createProvider("nw", {
          address: c.address,
          auth: {
            method: "jwt",
            role: "r",
            ...(c.tokenPath ? { tokenPath: c.tokenPath } : {}),
          },
        });
      }
    });
    assertEquals(warnings, []);
    return Promise.resolve();
  });
});

Deno.test("plain-http warning: auto inside a pod warns for the default token", async () => {
  // The kubelet's token file cannot exist here, so a fixture stands in for it:
  // `auto` needs the file to choose a login, and the warning needs the path to
  // be the default one.
  const dir = await makeTestDir();
  const saved = defaultTokenPathFor.warning;
  try {
    const tokenPath = await writeJwt(dir, "jwt-auto-pod");
    defaultTokenPathFor.warning = tokenPath;
    await withEnv(
      { ...NO_PROXY_ENV, KUBERNETES_SERVICE_HOST: "10.0.0.1" },
      () => {
        const config = {
          address: `http://vault-${crypto.randomUUID()}.example.com`,
          auth: { method: "auto", role: "r", tokenPath },
        };
        const warnings = captureWarnings(() => {
          vault.createProvider("auto-pod", config);
        });
        assertEquals(warnings.length, 1);
        // Outside a pod the same config uses the token chain: no warning.
        return withEnv(
          { KUBERNETES_SERVICE_HOST: undefined, VAULT_TOKEN: "t" },
          () => {
            const outside = captureWarnings(() => {
              vault.createProvider("auto-out", {
                ...config,
                address: `http://vault-${crypto.randomUUID()}.example.com`,
              });
            });
            assertEquals(outside, []);
            return Promise.resolve();
          },
        );
      },
    );
  } finally {
    defaultTokenPathFor.warning = saved;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("plain-http warning: the token chain never warns", async () => {
  await withEnv(
    { KUBERNETES_SERVICE_HOST: undefined, VAULT_TOKEN: "t" },
    () => {
      const warnings = captureWarnings(() => {
        vault.createProvider("tok", {
          address: `http://remote-${crypto.randomUUID()}.example.com`,
          token: "t",
        });
        // auto outside a pod falls back to the token chain.
        vault.createProvider("auto", {
          address: `http://remote-${crypto.randomUUID()}.example.com`,
          auth: { method: "auto", role: "r" },
        });
      });
      assertEquals(warnings.filter((w) => w.includes("plain http")), []);
      return Promise.resolve();
    },
  );
});

Deno.test("config schema: token is deprecated, not falsely marked sensitive", () => {
  // swamp stores vault configs as plain text by design, so `sensitive` there
  // would protect nothing; the description says the field is deprecated.
  const schema = z.toJSONSchema(vault.configSchema, { io: "input" }) as {
    properties: Record<string, { sensitive?: boolean; description?: string }>;
  };
  assertEquals(schema.properties.token.sensitive, undefined);
  assertEquals(
    schema.properties.token.description?.startsWith("Deprecated"),
    true,
  );
});

// -- tokenFile and the deprecated token field --------------------------------

Deno.test("deprecated token: warns once per vault, never with the value", () => {
  const name = `dep-${crypto.randomUUID()}`;
  const config = {
    address: "https://vault.example.com",
    token: "TOKEN-VALUE-CANARY",
  };
  const warnings = captureWarnings(() => {
    vault.createProvider(name, config);
    vault.createProvider(name, config);
  });
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0].includes("deprecated"), true);
  assertEquals(warnings[0].includes(name), true);
  assertEquals(warnings[0].includes("TOKEN-VALUE-CANARY"), false);
});

Deno.test("deprecated token: no warning when token is unset", async () => {
  await withEnv({ VAULT_TOKEN: "env-token" }, () => {
    const warnings = captureWarnings(() => {
      vault.createProvider(`nodep-${crypto.randomUUID()}`, {
        address: "https://vault.example.com",
      });
    });
    assertEquals(warnings, []);
    return Promise.resolve();
  });
});

Deno.test("tokenFile: schema rejects it alongside token or a login method", () => {
  const base = { address: "https://vault.example.com", tokenFile: "/x" };
  const invalid: Record<string, unknown>[] = [
    { ...base, token: "t" },
    { ...base, auth: { method: "kubernetes", role: "r" } },
    { ...base, auth: { method: "jwt", role: "r" } },
    { ...base, auth: { method: "auto", role: "r" } },
    { ...base, tokenFile: "" },
  ];
  for (const config of invalid) {
    assertEquals(
      vault.configSchema.safeParse(config).success,
      false,
      JSON.stringify(config),
    );
  }
  assertEquals(vault.configSchema.safeParse(base).success, true);
  assertEquals(
    vault.configSchema.safeParse({ ...base, auth: { method: "token" } })
      .success,
    true,
  );
});

Deno.test({
  name: "tokenFile: is read on every request and wins over VAULT_TOKEN",
  sanitizeResources: false,
  fn: async () => {
    const s = startLoginServer();
    const dir = await makeTestDir();
    try {
      const tokenFile = `${dir}/agent-sink`;
      await Deno.writeTextFile(tokenFile, "sink-token-1\n");
      await withEnv({ VAULT_TOKEN: "env-token" }, async () => {
        const provider = vault.createProvider("tf", {
          address: s.url,
          tokenFile,
        });
        await provider.get("k");
        // The agent rotates the token; the next request uses the new one.
        await Deno.writeTextFile(tokenFile, "sink-token-2");
        await provider.get("k");
      });
      assertEquals(s.data.map((d) => d.token), [
        "sink-token-1",
        "sink-token-2",
      ]);
      assertEquals(s.logins.length, 0);
    } finally {
      await s.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "tokenFile: a 403 re-reads the file and retries once",
  sanitizeResources: false,
  fn: async () => {
    const dir = await makeTestDir();
    const tokenFile = `${dir}/agent-sink`;
    // The first request is refused; the agent has rotated by then.
    const s = startLoginServer({
      data: (r) => {
        if (r.token === "old-token") {
          Deno.writeTextFileSync(tokenFile, "new-token");
          return DENIED();
        }
        return Response.json({ data: { data: { value: "v" } } });
      },
    });
    try {
      await Deno.writeTextFile(tokenFile, "old-token");
      const provider = vault.createProvider("tf403", {
        address: s.url,
        tokenFile,
      });
      assertEquals(await provider.get("k"), "v");
      assertEquals(s.data.map((d) => d.token), ["old-token", "new-token"]);
    } finally {
      await s.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("tokenFile: a missing, empty or non-regular file fails at createProvider", async () => {
  const dir = await makeTestDir();
  try {
    await Deno.writeTextFile(`${dir}/empty`, "  \n");
    const cases: [string, string][] = [
      [`${dir}/missing`, "Cannot read tokenFile"],
      [`${dir}/empty`, "the file is empty"],
      [dir, "not a regular file"],
    ];
    for (const [tokenFile, message] of cases) {
      assertThrows(
        () =>
          vault.createProvider("tfbad", {
            address: "https://vault.example.com",
            tokenFile,
          }),
        Error,
        message,
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// -- Redirects --------------------------------------------------------------

/** A server that answers every request with a redirect to `to(req)`. */
function startRedirector(
  to: (url: URL) => string,
  status = 307,
): { url: string; server: Deno.HttpServer; hits: () => number } {
  let hits = 0;
  const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
    hits++;
    return new Response(null, {
      status,
      headers: { Location: to(new URL(req.url)) },
    });
  });
  return {
    url: `http://localhost:${(server.addr as Deno.NetAddr).port}`,
    server,
    hits: () => hits,
  };
}

Deno.test({
  name: "redirects: a standby's 307 is followed with method, token and body",
  sanitizeResources: false,
  fn: async () => {
    const active = startLoginServer();
    const standby = startRedirector((u) =>
      `${active.url}${u.pathname}${u.search}`
    );
    try {
      const provider = vault.createProvider("ha", {
        address: standby.url,
        token: "static-token",
      });
      assertEquals(await provider.get("k"), "the-secret");
      await provider.put("k", "v");
      assertEquals(active.data.map((d) => [d.method, d.token]), [
        ["GET", "static-token"],
        ["POST", "static-token"],
      ]);
      assertEquals(JSON.parse(active.data[1].body), { data: { value: "v" } });
      assertEquals(standby.hits(), 2);
    } finally {
      await standby.server.shutdown();
      await active.server.shutdown();
    }
  },
});

Deno.test({
  name: "redirects: more than three are refused",
  sanitizeResources: false,
  fn: async () => {
    const loop = startRedirector((u) => u.href);
    try {
      const provider = vault.createProvider("loop", {
        address: loop.url,
        token: "t",
      });
      await assertRejects(
        () => provider.get("k"),
        Error,
        "more than 3 redirects",
      );
      assertEquals(loop.hits(), 4);
    } finally {
      await loop.server.shutdown();
    }
  },
});

Deno.test({
  name: "redirects: a non-http location is refused",
  sanitizeResources: false,
  fn: async () => {
    const r = startRedirector(() => "file:///etc/passwd");
    try {
      const provider = vault.createProvider("file", {
        address: r.url,
        token: "t",
      });
      await assertRejects(
        () => provider.get("k"),
        Error,
        "redirect to a file:",
      );
    } finally {
      await r.server.shutdown();
    }
  },
});

Deno.test({
  name: "redirects: login is refused when sent to another host over plain http",
  sanitizeResources: false,
  fn: async () => {
    const elsewhere = startLoginServer();
    // 127.0.0.1 is a different origin from localhost.
    const port = new URL(elsewhere.url).port;
    const r = startRedirector((u) => `http://127.0.0.1:${port}${u.pathname}`);
    const dir = await makeTestDir();
    try {
      const tokenPath = await writeJwt(dir, "JWT-REDIRECT-CANARY");
      const provider = vault.createProvider("lr", k8sConfig(r.url, tokenPath));
      const err = await assertRejects(() => provider.get("k"), Error);
      assertEquals(err.message.includes("over plain http"), true);
      assertEquals(err.message.includes("JWT-REDIRECT-CANARY"), false);
      assertEquals(elsewhere.logins.length, 0);
    } finally {
      await r.server.shutdown();
      await elsewhere.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "redirects: login follows a redirect within the same origin",
  sanitizeResources: false,
  fn: async () => {
    // One server: the first login path redirects to a second path on itself.
    let logins = 0;
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/v1/auth/kubernetes/login") {
        return new Response(null, {
          status: 307,
          headers: { Location: "/v1/auth/kubernetes/login-active" },
        });
      }
      if (path === "/v1/auth/kubernetes/login-active") {
        logins++;
        return Response.json({
          auth: { client_token: "same-origin", lease_duration: LEASE_SECONDS },
        });
      }
      return Response.json({ data: { data: { value: "v" } } });
    });
    const url = `http://localhost:${(server.addr as Deno.NetAddr).port}`;
    const dir = await makeTestDir();
    try {
      const tokenPath = await writeJwt(dir, "jwt-same");
      const provider = vault.createProvider("so", k8sConfig(url, tokenPath));
      assertEquals(await provider.get("k"), "v");
      assertEquals(logins, 1);
    } finally {
      await server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "redirects: https to plain http is refused, for data and login",
  sanitizeResources: false,
  fn: async () => {
    const dir = await makeTestDir();
    const plain = startLoginServer();
    let server: Deno.HttpServer | undefined;
    try {
      await generateCerts(dir);
      server = Deno.serve({
        port: 0,
        onListen() {},
        cert: await Deno.readTextFile(`${dir}/leaf.pem`),
        key: await Deno.readTextFile(`${dir}/leaf.key`),
      }, (req) =>
        new Response(null, {
          status: 307,
          headers: { Location: `${plain.url}${new URL(req.url).pathname}` },
        }));
      const url = `https://localhost:${(server.addr as Deno.NetAddr).port}`;
      const tokenPath = await writeJwt(dir, "jwt-downgrade");

      const data = vault.createProvider("dg", {
        address: url,
        token: "TOKEN-DOWNGRADE-CANARY",
        caCertPath: `${dir}/ca.pem`,
      });
      await assertRejects(
        () => data.get("k"),
        Error,
        "redirected to plain http",
      );

      const login = vault.createProvider("dgl", {
        ...k8sConfig(url, tokenPath),
        caCertPath: `${dir}/ca.pem`,
      });
      await assertRejects(
        () => login.get("k"),
        Error,
        "redirected to plain http",
      );

      assertEquals(plain.data.length + plain.logins.length, 0);
    } finally {
      await server?.shutdown();
      await plain.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

// -- Proxy ------------------------------------------------------------------

/** Every proxy variable unset, so a runner's own proxy cannot change a result. */
const NO_PROXY_ENV = {
  HTTP_PROXY: undefined,
  http_proxy: undefined,
  ALL_PROXY: undefined,
  all_proxy: undefined,
};

Deno.test("plain-http warning: a proxy variable makes even loopback warn", async () => {
  const variables = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
  for (const [i, variable] of variables.entries()) {
    await withEnv(
      { ...NO_PROXY_ENV, [variable]: "http://proxy.example.com:3128" },
      () => {
        const warnings = captureWarnings(() => {
          vault.createProvider("px", {
            // Unique per variable: the warning is deduplicated per address.
            address: `http://127.0.0.${200 + i}:8200`,
            auth: { method: "jwt", role: "r" },
          });
        });
        assertEquals(warnings.length, 1, variable);
        assertEquals(
          warnings[0].includes(`through the proxy in ${variable}`),
          true,
        );
        return Promise.resolve();
      },
    );
  }
});

Deno.test("address: a non-http scheme is rejected, in config and VAULT_ADDR", async () => {
  // `vault.internal:8200` parses as a URL with the scheme "vault.internal:".
  for (const address of ["vault.internal:8200", "ftp://vault.example.com"]) {
    assertEquals(
      vault.configSchema.safeParse({ address, token: "t" }).success,
      false,
      address,
    );
  }
  await withEnv({ VAULT_ADDR: "vault.internal:8200" }, () => {
    assertThrows(
      () => vault.createProvider("bad", { token: "t" }),
      Error,
      "not a valid http:// or https:// URL",
    );
    return Promise.resolve();
  });
});

Deno.test({
  name:
    "redirects: 301, 302 and 303 are not followed, so a write is never replayed elsewhere",
  sanitizeResources: false,
  fn: async () => {
    const target = startLoginServer();
    try {
      for (const status of [301, 302, 303]) {
        const r = startRedirector(
          () => `${target.url}/v1/secret/data/k`,
          status,
        );
        try {
          const provider = vault.createProvider("r3", {
            address: r.url,
            token: "t",
          });
          await assertRejects(
            () => provider.put("k", "secret-body"),
            Error,
            `${status} redirect to ${target.url} not followed`,
          );
        } finally {
          await r.server.shutdown();
        }
      }
      assertEquals(target.data.length, 0);
    } finally {
      await target.server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redirects: on a plain-http address, a data request follows a redirect to another plain-http origin",
  sanitizeResources: false,
  fn: async () => {
    // Pinned, documented behaviour: only https protects the token in transit.
    const other = startLoginServer();
    const port = new URL(other.url).port;
    const r = startRedirector((u) => `http://127.0.0.1:${port}${u.pathname}`);
    try {
      const provider = vault.createProvider("ph", {
        address: r.url,
        token: "static-token",
      });
      assertEquals(await provider.get("k"), "the-secret");
      assertEquals(other.data[0].token, "static-token");
    } finally {
      await r.server.shutdown();
      await other.server.shutdown();
    }
  },
});

Deno.test({
  name: "redirects: a 302 on login or list is reported, without the JWT",
  sanitizeResources: false,
  fn: async () => {
    const r = startRedirector(
      () => "https://vault.example.com/elsewhere?secret=LOCATION-QUERY",
      302,
    );
    const dir = await makeTestDir();
    try {
      const tokenPath = await writeJwt(dir, "JWT-302-CANARY");
      const login = vault.createProvider("l302", k8sConfig(r.url, tokenPath));
      const err = await assertRejects(() => login.get("k"), Error);
      assertEquals(
        err.message.includes(
          "302 redirect to https://vault.example.com not followed",
        ),
        true,
      );
      assertEquals(err.message.includes("JWT-302-CANARY"), false);
      assertEquals(err.message.includes("LOCATION-QUERY"), false);

      // A list must report the redirect, not treat it as an empty listing.
      const data = vault.createProvider("d302", {
        address: r.url,
        token: "t",
      });
      await assertRejects(() => data.list(), Error, "302 redirect");
    } finally {
      await r.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "redirects: the 30x message names a usable target and hints only for a same-host http to https move",
  sanitizeResources: false,
  fn: async () => {
    const cases: [string, string, boolean][] = [
      // Same host, http to https: the hint names host and port, not a path.
      ["https://localhost/vault/v1/x", "https://localhost", true],
      ["https://localhost:8443/v1/x", "https://localhost:8443", true],
      // Another host over plain http could be injected: named, not endorsed.
      ["https://vault.example.com/v1/x", "https://vault.example.com", false],
      ["javascript:alert(1)", "another location", false],
      ["/v1/secret/data/k/", "", false], // same origin: no https hint
    ];
    for (const [location, target, hint] of cases) {
      const r = startRedirector(() => location, 301);
      try {
        const provider = vault.createProvider("hint", {
          address: r.url,
          token: "t",
        });
        const err = await assertRejects(() => provider.get("k"), Error);
        const named = target || r.url;
        assertEquals(
          err.message.includes(`301 redirect to ${named} not followed`),
          true,
          `${location}: ${err.message}`,
        );
        assertEquals(err.message.includes("null"), false, location);
        assertEquals(
          err.message.includes(`change address (or VAULT_ADDR) to ${target},`),
          hint,
          location,
        );
        assertEquals(err.message.includes("/vault/v1"), false, location);
      } finally {
        await r.server.shutdown();
      }
    }
  },
});

Deno.test({
  name: "redirects: no https hint for a 301 that starts on https",
  sanitizeResources: false,
  fn: async () => {
    const dir = await makeTestDir();
    let server: Deno.HttpServer | undefined;
    try {
      await generateCerts(dir);
      server = Deno.serve({
        port: 0,
        onListen() {},
        cert: await Deno.readTextFile(`${dir}/leaf.pem`),
        key: await Deno.readTextFile(`${dir}/leaf.key`),
      }, () =>
        new Response(null, {
          status: 301,
          headers: { Location: "https://localhost/elsewhere" },
        }));
      const provider = vault.createProvider("h301", {
        address: `https://localhost:${(server.addr as Deno.NetAddr).port}`,
        token: "t",
        caCertPath: `${dir}/ca.pem`,
      });
      const err = await assertRejects(() => provider.get("k"), Error);
      assertEquals(
        err.message.includes("301 redirect to https://localhost"),
        true,
      );
      assertEquals(err.message.includes("change address"), false);
    } finally {
      await server?.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

// -- Token values and config field names ------------------------------------

Deno.test({
  name:
    "tokens: one with whitespace or control characters inside is never sent or quoted",
  sanitizeResources: false,
  fn: async () => {
    const s = startLoginServer();
    const dir = await makeTestDir();
    const bad = "TOKEN-CANARY\nINNER";
    try {
      await Deno.writeTextFile(`${dir}/sink`, `${bad}\r\n`);
      await Deno.writeTextFile(`${dir}/.vault-token`, bad);
      const attempts: [string, () => unknown][] = [
        [
          "tokenFile",
          () =>
            vault.createProvider("b1", {
              address: s.url,
              tokenFile: `${dir}/sink`,
            }),
        ],
        [
          "config token",
          () => vault.createProvider("b2", { address: s.url, token: bad }),
        ],
      ];
      for (const [label, attempt] of attempts) {
        const err = assertThrows(attempt, Error, "whitespace or control");
        assertEquals(err.message.includes("TOKEN-CANARY"), false, label);
      }
      await withEnv({ VAULT_TOKEN: bad }, () => {
        const err = assertThrows(
          () => vault.createProvider("b3", { address: s.url }),
          Error,
          "VAULT_TOKEN holds a token",
        );
        assertEquals(err.message.includes("TOKEN-CANARY"), false);
        return Promise.resolve();
      });
      await withEnv({ VAULT_TOKEN: undefined, HOME: dir }, () => {
        const err = assertThrows(
          () => vault.createProvider("b4", { address: s.url }),
          Error,
          "~/.vault-token holds a token",
        );
        assertEquals(err.message.includes("TOKEN-CANARY"), false);
        return Promise.resolve();
      });
      assertEquals(s.data.length, 0);
    } finally {
      await s.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "tokens: a rejected header value is never quoted, as a backstop",
  sanitizeResources: false,
  fn: async () => {
    // Tokens are checked before sending; the namespace header is not, so it
    // stands in for any header Deno refuses.
    const s = startLoginServer();
    try {
      const provider = vault.createProvider("hdr", {
        address: s.url,
        token: "t",
        namespace: "team-a\nHEADER-CANARY",
      });
      const err = await assertRejects(() => provider.get("k"), Error);
      assertEquals(err.message.includes("request header was rejected"), true);
      assertEquals(err.message.includes("HEADER-CANARY"), false);
      assertEquals(err.cause, undefined);
    } finally {
      await s.server.shutdown();
    }
  },
});

Deno.test("config schema: a near miss of a known field is rejected, other extra keys are not", () => {
  const base = { address: "https://vault.example.com", token: "t" };
  for (
    const key of [
      "token_file",
      "TokenFile",
      "token-file",
      "ca_cert_path",
      "kv_version",
      "tokneFile", // transposed letters
      "tokenFiel",
      "adress",
      "tokenPath", // an auth field at the top level
      "token_path",
      "role",
    ]
  ) {
    const result = vault.configSchema.safeParse({ ...base, [key]: "x" });
    assertEquals(result.success, false, key);
    assertEquals(
      result.error?.issues.some((i) => i.message.includes("did you mean")),
      true,
      key,
    );
  }
  // Keys that look deliberate are still allowed.
  for (const key of ["comment", "owner", "tags", "description"]) {
    assertEquals(
      vault.configSchema.safeParse({ ...base, [key]: "x" }).success,
      true,
      key,
    );
  }
  const tokenPath = vault.configSchema.safeParse({ ...base, tokenPath: "/x" });
  assertEquals(
    tokenPath.error?.issues[0].message,
    'unknown field "tokenPath"; did you mean "auth.tokenPath" or "tokenFile"?',
  );
});

Deno.test("config schema: a login conflict is reported under the field that was set", () => {
  const auth = { method: "kubernetes", role: "r" };
  const paths = (config: Record<string, unknown>) =>
    vault.configSchema.safeParse(config).error?.issues.map((i) =>
      i.path.join(".")
    ) ?? [];
  assertEquals(
    paths({ address: "https://v.example.com", tokenFile: "/f", auth }),
    ["tokenFile"],
  );
  assertEquals(
    paths({ address: "https://v.example.com", token: "t", auth }),
    ["token"],
  );
});

Deno.test({
  name: "tokenFile: a 403 with an unchanged file is reported without resending",
  sanitizeResources: false,
  fn: async () => {
    const s = startLoginServer({ data: DENIED });
    const dir = await makeTestDir();
    try {
      await Deno.writeTextFile(`${dir}/sink`, "same-token");
      const spans = await withSpans(async () => {
        const provider = vault.createProvider("same403", {
          address: s.url,
          tokenFile: `${dir}/sink`,
        });
        await assertRejects(
          () => provider.get("k"),
          Error,
          "permission denied",
        );
      });
      assertEquals(s.data.length, 1);
      assertEquals(
        spanNamed(spans, "Vault get").attributes["vault.auth_relogin"],
        undefined,
      );
    } finally {
      await s.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "config token: surrounding whitespace is trimmed, as fetch always did",
  sanitizeResources: false,
  fn: async () => {
    const s = startLoginServer();
    try {
      // What a YAML block scalar (`token: |`) produces.
      const provider = vault.createProvider("trim", {
        address: s.url,
        token: "  block-token\n",
      });
      await provider.get("k");
      assertEquals(s.data[0].token, "block-token");
    } finally {
      await s.server.shutdown();
    }
  },
});
