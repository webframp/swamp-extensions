// GitLab Datastore Extension Tests
// SPDX-License-Identifier: Apache-2.0

import { assertEquals, assertExists } from "@std/assert";
import { datastore } from "./mod.ts";

// Helper to wrap content in Terraform state format (matching the implementation)
function wrapInTerraformState(content: string): string {
  const base64Content = btoa(content);
  return JSON.stringify({
    version: 4,
    terraform_version: "1.0.0",
    serial: 1,
    lineage: "5d2f7c99-7164-446d-8b5c-2a59991546cf",
    outputs: {},
    resources: [{
      type: "swamp_data",
      name: "content",
      provider: 'provider["swamp.club/swamp/data"]',
      instances: [{
        attributes: {
          data: base64Content,
        },
      }],
    }],
  });
}

// Helper to extract content from Terraform state format
function unwrapFromTerraformState(stateJson: string): string | null {
  const state = JSON.parse(stateJson);
  const resource = state.resources?.find(
    (r: { type: string }) => r.type === "swamp_data",
  );
  if (!resource?.instances?.[0]?.attributes?.data) {
    return null;
  }
  return atob(resource.instances[0].attributes.data);
}

/** The GitLab username the mock reports as a lock's `Who`, as GitLab does. */
const MOCK_GITLAB_USERNAME = "mock-user";

// Mock GitLab API server for testing
function createMockGitLabServer(): {
  server: Deno.HttpServer;
  port: number;
  states: Map<string, Uint8Array>;
  locks: Map<string, unknown>;
  /** path -> remaining 429 responses to return before falling through to normal routing. */
  rateLimitCounts: Map<string, number>;
  /** path -> `Retry-After` header value sent with each simulated 429 for that path. */
  rateLimitRetryAfter: Map<string, string>;
  /** path -> total requests received, counted regardless of rate limiting. */
  requestCounts: Map<string, number>;
  /** Behaviour knobs for the lock routes; tests mutate these. */
  lockHooks: {
    /** POST /lock calls to answer with 500 before doing anything. */
    failBeforeStore: number;
    /** POST /lock calls that store the lock and then answer 500. */
    failAfterStore: number;
    /** Offset (ms) of the mock's clock, sent as the 409's Date header. */
    clockOffsetMs: number;
  };
} {
  const states = new Map<string, Uint8Array>();
  const locks = new Map<string, unknown>();
  const rateLimitCounts = new Map<string, number>();
  const rateLimitRetryAfter = new Map<string, string>();
  const requestCounts = new Map<string, number>();
  const lockHooks = { failBeforeStore: 0, failAfterStore: 0, clockOffsetMs: 0 };

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    requestCounts.set(path, (requestCounts.get(path) ?? 0) + 1);

    const rateLimitRemaining = rateLimitCounts.get(path) ?? 0;
    if (rateLimitRemaining > 0) {
      rateLimitCounts.set(path, rateLimitRemaining - 1);
      const headers: Record<string, string> = {};
      const retryAfter = rateLimitRetryAfter.get(path);
      if (retryAfter !== undefined) headers["Retry-After"] = retryAfter;
      return new Response("Retry later", {
        status: 429,
        statusText: "Too Many Requests",
        headers,
      });
    }

    // Health check - project info
    if (path.match(/\/api\/v4\/projects\/[^/]+$/) && req.method === "GET") {
      return Response.json({ id: 123, name: "test-project" });
    }

    // GraphQL endpoint for listing states
    if (path === "/api/graphql" && req.method === "POST") {
      const stateList = Array.from(states.keys()).map((name) => ({ name }));
      return Response.json({
        data: {
          project: {
            terraformStates: {
              nodes: stateList,
            },
          },
        },
      });
    }

    // List states (REST - kept for compatibility)
    if (
      path.match(/\/api\/v4\/projects\/[^/]+\/terraform\/state$/) &&
      req.method === "GET"
    ) {
      const stateList = Array.from(states.keys()).map((name) => ({ name }));
      return Response.json(stateList);
    }

    // State operations
    const stateMatch = path.match(
      /\/api\/v4\/projects\/[^/]+\/terraform\/state\/([^/]+)$/,
    );
    if (stateMatch) {
      const stateName = decodeURIComponent(stateMatch[1]);

      if (req.method === "GET") {
        const content = states.get(stateName);
        if (!content) {
          return new Response(null, { status: 404 });
        }
        return new Response(new TextDecoder().decode(content), {
          headers: { "Content-Type": "application/json" },
        });
      }

      if (req.method === "POST") {
        const body = new Uint8Array(await req.arrayBuffer());
        states.set(stateName, body);
        return new Response(null, { status: 200 });
      }

      if (req.method === "DELETE") {
        states.delete(stateName);
        return new Response(null, { status: 200 });
      }
    }

    // Lock operations
    const lockMatch = path.match(
      /\/api\/v4\/projects\/[^/]+\/terraform\/state\/([^/]+)\/lock$/,
    );
    if (lockMatch) {
      const stateName = decodeURIComponent(lockMatch[1]);

      // GitLab has no GET /lock route: a GET falls through to the 404 below.
      // Like GitLab, POST and DELETE answer from the stored lock (ID, Who,
      // Created) and echo Operation/Info/Version/Path from the request,
      // because GitLab stores nothing else.
      if (req.method === "POST") {
        const requested = await req.json() as Record<string, string>;
        if (lockHooks.failBeforeStore > 0) {
          lockHooks.failBeforeStore--;
          return new Response("boom", { status: 500 });
        }
        const serverNow = () => new Date(Date.now() + lockHooks.clockOffsetMs);
        const echo = (held: { ID: string; Who: string; Created: string }) => ({
          Operation: requested.Operation,
          Info: requested.Info,
          Version: requested.Version,
          Path: requested.Path,
          ID: held.ID,
          Who: held.Who,
          Created: held.Created,
        });
        const held = locks.get(stateName) as
          | { ID: string; Who: string; Created: string }
          | undefined;
        if (held) {
          return Response.json(echo(held), {
            status: 409,
            headers: { Date: serverNow().toUTCString() },
          });
        }
        const taken = {
          ID: requested.ID,
          Who: MOCK_GITLAB_USERNAME,
          Created: serverNow().toISOString(),
        };
        locks.set(stateName, taken);
        if (lockHooks.failAfterStore > 0) {
          lockHooks.failAfterStore--;
          return new Response("boom", { status: 502 });
        }
        return Response.json(echo(taken), { status: 200 });
      }

      if (req.method === "DELETE") {
        const providedInfo = await req.json();
        const existingLock = locks.get(stateName) as
          | { ID: string }
          | undefined;

        // GitLab compares the given ID with the stored one, so an ID sent to
        // an unlocked state is a mismatch (409), not a 404.
        if (!existingLock || existingLock.ID !== providedInfo.ID) {
          return new Response(null, { status: 409 });
        }

        locks.delete(stateName);
        return new Response(null, { status: 200 });
      }
    }

    return new Response(null, { status: 404 });
  };

  const server = Deno.serve({ port: 0, onListen() {} }, handler);
  const addr = server.addr as Deno.NetAddr;

  return {
    server,
    port: addr.port,
    states,
    locks,
    rateLimitCounts,
    rateLimitRetryAfter,
    requestCounts,
    lockHooks,
  };
}

Deno.test("datastore export has required fields", () => {
  assertExists(datastore.type);
  assertExists(datastore.name);
  assertExists(datastore.description);
  assertExists(datastore.configSchema);
  assertExists(datastore.createProvider);

  assertEquals(datastore.type, "@webframp/gitlab-datastore");
  assertEquals(datastore.name, "GitLab Datastore");
});

Deno.test("config schema validates required fields", () => {
  // Valid config
  const validConfig = {
    projectId: "123",
    token: "glpat-xxxx",
  };
  const parsed = datastore.configSchema.parse(validConfig);
  assertEquals(parsed.projectId, "123");
  assertEquals(parsed.baseUrl, "https://gitlab.com");
  assertEquals(parsed.statePrefix, "swamp");

  // Invalid - missing projectId
  let threw = false;
  try {
    datastore.configSchema.parse({ token: "glpat-xxxx" });
  } catch {
    threw = true;
  }
  assertEquals(threw, true);

  // Invalid - missing token
  threw = false;
  try {
    datastore.configSchema.parse({ projectId: "123" });
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test("createProvider returns DatastoreProvider", () => {
  const provider = datastore.createProvider({
    projectId: "123",
    token: "glpat-xxxx",
  });

  assertExists(provider.createLock);
  assertExists(provider.createVerifier);
  assertExists(provider.createSyncService);
  assertExists(provider.resolveDatastorePath);
  assertExists(provider.resolveCachePath);
});

Deno.test("resolveDatastorePath returns logical URI", () => {
  const provider = datastore.createProvider({
    projectId: "123",
    token: "glpat-xxxx",
  });

  const path = provider.resolveDatastorePath("/repo");
  assertEquals(path, "gitlab://123/swamp");
});

Deno.test("resolveCachePath returns undefined for XDG standard", () => {
  const provider = datastore.createProvider({
    projectId: "123",
    token: "glpat-xxxx",
  });

  const path = provider.resolveCachePath!("/repo");
  assertEquals(path, undefined);
});

Deno.test({
  name: "verifier reports healthy when API accessible",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const verifier = provider.createVerifier();
      const result = await verifier.verify();

      assertEquals(result.healthy, true);
      assertEquals(result.message, "OK");
      assertEquals(result.datastoreType, "@webframp/gitlab-datastore");
      assertExists(result.latencyMs);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "lock acquire and release",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const lock = provider.createLock("/test/path", {
        ttlMs: 5000,
        retryIntervalMs: 100,
        maxWaitMs: 1000,
      });

      // Should be able to acquire
      await lock.acquire();

      // Should have lock info
      const info = await lock.inspect();
      assertExists(info);
      assertExists(info!.nonce);

      // Should be able to release
      await lock.release();

      // Should be no lock after release
      const afterRelease = await lock.inspect();
      assertEquals(afterRelease, null);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "lock withLock executes function",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const lock = provider.createLock("/test/path", {
        ttlMs: 5000,
        retryIntervalMs: 100,
        maxWaitMs: 1000,
      });

      let executed = false;
      const result = await lock.withLock(() => {
        executed = true;
        return Promise.resolve("result");
      });

      assertEquals(executed, true);
      assertEquals(result, "result");

      // Lock should be released
      const info = await lock.inspect();
      assertEquals(info, null);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "lock forceRelease with correct nonce",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const lock = provider.createLock("/test/path", {
        ttlMs: 5000,
        retryIntervalMs: 100,
        maxWaitMs: 1000,
      });

      await lock.acquire();
      const info = await lock.inspect();
      assertExists(info);

      // Force release with correct nonce
      const released = await lock.forceRelease(info!.nonce!);
      assertEquals(released, true);

      // Lock should be gone
      const afterRelease = await lock.inspect();
      assertEquals(afterRelease, null);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "lock forceRelease with wrong nonce fails",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const lock = provider.createLock("/test/path", {
        ttlMs: 5000,
        retryIntervalMs: 100,
        maxWaitMs: 1000,
      });

      await lock.acquire();

      // Force release with wrong nonce
      const released = await lock.forceRelease("wrong-nonce");
      assertEquals(released, false);

      // Lock should still be held
      const info = await lock.inspect();
      assertExists(info);

      // Clean up
      await lock.release();
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "sync service has markDirty method that does not throw",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      // markDirty must exist and not throw
      await syncService.markDirty();
      await syncService.markDirty({ relPath: "data/test/v1/raw" });
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "sync service pulls states to local cache",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      // Pre-populate mock with Terraform-state-wrapped data
      const wrappedData = wrapInTerraformState('{"test": "data"}');
      mock.states.set(
        "swamp--data--test.json",
        new TextEncoder().encode(wrappedData),
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      const count = await syncService.pullChanged();

      assertEquals(count, 1);

      // Verify file was created
      const content = await Deno.readTextFile(`${tempDir}/data/test.json`);
      assertEquals(content, '{"test": "data"}');
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "sync service pushes local files to states",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      // Create a local file
      await Deno.mkdir(`${tempDir}/models`, { recursive: true });
      await Deno.writeTextFile(
        `${tempDir}/models/test.yaml`,
        "name: test",
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      const count = await syncService.pushChanged();

      assertEquals(count, 1);

      // Verify state was created (wrapped in Terraform state format)
      const state = mock.states.get("swamp--models--test.yaml");
      assertExists(state);
      const unwrapped = unwrapFromTerraformState(
        new TextDecoder().decode(state),
      );
      assertEquals(unwrapped, "name: test");
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "sync service advertises scopedSync and lazyHydration capabilities",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      const caps = syncService.capabilities!();
      assertEquals(caps.scopedSync, true);
      assertEquals(caps.lazyHydration, true);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "scoped pull only downloads states matching context.models",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      // Populate mock with states for two different models
      const wrap = (s: string) =>
        new TextEncoder().encode(wrapInTerraformState(s));
      mock.states.set(
        "swamp--data--mytype--model-1--result--1--raw",
        wrap("content-1"),
      );
      mock.states.set(
        "swamp--data--mytype--model-1--result--1--metadata.yaml",
        wrap("version: 1"),
      );
      mock.states.set(
        "swamp--data--mytype--model-2--result--1--raw",
        wrap("content-2"),
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);

      // Scoped pull for model-1 only
      const count = await syncService.pullChanged({
        context: { models: [{ modelType: "mytype", modelId: "model-1" }] },
      });

      assertEquals(count, 2); // raw + metadata for model-1
      // model-2 file should NOT exist
      let model2Exists = true;
      try {
        await Deno.stat(`${tempDir}/data/mytype/model-2/result/1/raw`);
      } catch {
        model2Exists = false;
      }
      assertEquals(model2Exists, false);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "scoped push only uploads files matching context.models",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      // Create local files for two models
      await Deno.mkdir(`${tempDir}/data/mytype/model-1/result/1`, {
        recursive: true,
      });
      await Deno.writeTextFile(
        `${tempDir}/data/mytype/model-1/result/1/raw`,
        "content-1",
      );
      await Deno.mkdir(`${tempDir}/data/mytype/model-2/result/1`, {
        recursive: true,
      });
      await Deno.writeTextFile(
        `${tempDir}/data/mytype/model-2/result/1/raw`,
        "content-2",
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);

      // Scoped push for model-1 only
      const count = await syncService.pushChanged({
        context: { models: [{ modelType: "mytype", modelId: "model-1" }] },
      });

      assertEquals(count, 1);
      // model-1 state should exist
      assertEquals(
        mock.states.has("swamp--data--mytype--model-1--result--1--raw"),
        true,
      );
      // model-2 state should NOT exist
      assertEquals(
        mock.states.has("swamp--data--mytype--model-2--result--1--raw"),
        false,
      );
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "unscoped pull downloads all states",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const wrap = (s: string) =>
        new TextEncoder().encode(wrapInTerraformState(s));
      mock.states.set("swamp--data--a--b--1--raw", wrap("a"));
      mock.states.set("swamp--data--c--d--1--raw", wrap("b"));

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      const count = await syncService.pullChanged();

      assertEquals(count, 2);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "metadataOnly pull skips raw files but creates parent dirs",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const wrap = (s: string) =>
        new TextEncoder().encode(wrapInTerraformState(s));
      mock.states.set(
        "swamp--data--mytype--m1--result--1--raw",
        wrap("big content"),
      );
      mock.states.set(
        "swamp--data--mytype--m1--result--1--metadata.yaml",
        wrap("version: 1"),
      );
      mock.states.set(
        "swamp--data--mytype--m1--result--2--raw",
        wrap("more content"),
      );
      mock.states.set(
        "swamp--outputs--workflow-1.yaml",
        wrap("output: done"),
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      const count = await syncService.pullChanged({ metadataOnly: true });

      // Should download metadata.yaml + outputs, skip raw files
      assertEquals(count, 2); // metadata.yaml + outputs

      // metadata.yaml should exist
      const meta = await Deno.readTextFile(
        `${tempDir}/data/mytype/m1/result/1/metadata.yaml`,
      );
      assertEquals(meta, "version: 1");

      // raw files should NOT exist
      let rawExists = true;
      try {
        await Deno.stat(`${tempDir}/data/mytype/m1/result/1/raw`);
      } catch {
        rawExists = false;
      }
      assertEquals(rawExists, false);

      // But parent dir for raw should exist (for catalog walker)
      const dirInfo = await Deno.stat(`${tempDir}/data/mytype/m1/result/1`);
      assertEquals(dirInfo.isDirectory, true);

      // Parent dir for version 2 raw should also exist
      const dir2Info = await Deno.stat(`${tempDir}/data/mytype/m1/result/2`);
      assertEquals(dir2Info.isDirectory, true);

      // outputs (outside data/) should be downloaded fully
      const output = await Deno.readTextFile(
        `${tempDir}/outputs/workflow-1.yaml`,
      );
      assertEquals(output, "output: done");
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "metadataOnly pull sets lazyPullActive in sync state",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const wrap = (s: string) =>
        new TextEncoder().encode(wrapInTerraformState(s));
      mock.states.set(
        "swamp--data--t--m--d--1--metadata.yaml",
        wrap("v: 1"),
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      await syncService.pullChanged({ metadataOnly: true });

      // Sync state should show lazyPullActive
      const stateJson = await Deno.readTextFile(
        `${tempDir}/.datastore-sync-state.json`,
      );
      const state = JSON.parse(stateJson);
      assertEquals(state.lazyPullActive, true);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "full unscoped pull clears lazyPullActive",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      // Pre-set lazyPullActive
      await Deno.writeTextFile(
        `${tempDir}/.datastore-sync-state.json`,
        JSON.stringify({ lazyPullActive: true }),
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      await syncService.pullChanged(); // full unscoped pull

      const stateJson = await Deno.readTextFile(
        `${tempDir}/.datastore-sync-state.json`,
      );
      const state = JSON.parse(stateJson);
      assertEquals(state.lazyPullActive, false);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "hydrateFile downloads single file atomically",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const wrap = (s: string) =>
        new TextEncoder().encode(wrapInTerraformState(s));
      mock.states.set(
        "swamp--data--mytype--m1--result--1--raw",
        wrap("hydrated content"),
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      const result = await syncService.hydrateFile!(
        "data/mytype/m1/result/1/raw",
      );

      assertEquals(result, true);
      const content = await Deno.readTextFile(
        `${tempDir}/data/mytype/m1/result/1/raw`,
      );
      assertEquals(content, "hydrated content");
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "hydrateFile returns false for non-existent state",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      const result = await syncService.hydrateFile!(
        "data/mytype/m1/result/99/raw",
      );

      assertEquals(result, false);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "push after lazy pull does not tombstone un-hydrated files",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const wrap = (s: string) =>
        new TextEncoder().encode(wrapInTerraformState(s));

      // Remote has raw content for model-1
      mock.states.set(
        "swamp--data--t--model-1--d--1--raw",
        wrap("original"),
      );
      mock.states.set(
        "swamp--data--t--model-1--d--1--metadata.yaml",
        wrap("v: 1"),
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);

      // Lazy pull — raw not downloaded
      await syncService.pullChanged({ metadataOnly: true });

      // Create new local data (simulating a model run)
      await Deno.mkdir(`${tempDir}/data/t/model-1/new/1`, { recursive: true });
      await Deno.writeTextFile(
        `${tempDir}/data/t/model-1/new/1/raw`,
        "new content",
      );

      // Push — should upload new file, NOT delete the original remote raw
      await syncService.pushChanged();

      // Original remote state should still exist
      assertEquals(
        mock.states.has("swamp--data--t--model-1--d--1--raw"),
        true,
      );
      // New state should be uploaded
      assertEquals(
        mock.states.has("swamp--data--t--model-1--new--1--raw"),
        true,
      );
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "markDirty tracks paths in sync state",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      await syncService.markDirty({ relPath: "data/t/m/d/1/raw" });
      await syncService.markDirty({ relPath: "data/t/m/d/2/raw" });

      const stateJson = await Deno.readTextFile(
        `${tempDir}/.datastore-sync-state.json`,
      );
      const state = JSON.parse(stateJson);
      assertEquals(state.dirtyPaths.length, 2);
      assertEquals(state.dirtyPaths[0], "data/t/m/d/1/raw");
      assertEquals(state.dirtyPaths[1], "data/t/m/d/2/raw");
      assertEquals(state.dirtyOverflow, false);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "pushChanged uses dirty paths instead of full walk",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      // Create two files
      await Deno.mkdir(`${tempDir}/data/t/m/d/1`, { recursive: true });
      await Deno.writeTextFile(`${tempDir}/data/t/m/d/1/raw`, "content-1");
      await Deno.mkdir(`${tempDir}/data/t/m/d/2`, { recursive: true });
      await Deno.writeTextFile(`${tempDir}/data/t/m/d/2/raw`, "content-2");

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);

      // Mark only one file dirty
      await syncService.markDirty({ relPath: "data/t/m/d/1/raw" });

      const count = await syncService.pushChanged();

      // Only the dirty file should be pushed
      assertEquals(count, 1);
      assertEquals(mock.states.has("swamp--data--t--m--d--1--raw"), true);
      assertEquals(mock.states.has("swamp--data--t--m--d--2--raw"), false);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "pushChanged skips unchanged files via hash",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      await Deno.mkdir(`${tempDir}/data/t/m/d/1`, { recursive: true });
      await Deno.writeTextFile(`${tempDir}/data/t/m/d/1/raw`, "same content");

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);

      // First push — uploads the file
      const count1 = await syncService.pushChanged();
      assertEquals(count1, 1);

      // Clear the remote to detect if second push re-uploads
      mock.states.clear();

      // Second push — same content, should skip via hash
      const count2 = await syncService.pushChanged();
      assertEquals(count2, 0);
      assertEquals(mock.states.size, 0); // nothing re-uploaded
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "pushChanged clears dirty state after success",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      await Deno.mkdir(`${tempDir}/data/t/m/d/1`, { recursive: true });
      await Deno.writeTextFile(`${tempDir}/data/t/m/d/1/raw`, "content");

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      await syncService.markDirty({ relPath: "data/t/m/d/1/raw" });
      await syncService.pushChanged();

      const stateJson = await Deno.readTextFile(
        `${tempDir}/.datastore-sync-state.json`,
      );
      const state = JSON.parse(stateJson);
      assertEquals(state.dirtyPaths.length, 0);
      assertEquals(state.dirtyOverflow, false);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

// --- Two-phase sync tests ---

Deno.test({
  name: "preparePush uploads nothing to remote",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      await Deno.mkdir(`${tempDir}/data/t/m/d/1`, { recursive: true });
      await Deno.writeTextFile(`${tempDir}/data/t/m/d/1/raw`, "local content");

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      await syncService.preparePush();

      // Nothing should have been uploaded to the remote
      assertEquals(mock.states.size, 0);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "commitPush uploads manifest entries",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      await Deno.mkdir(`${tempDir}/data/t/m/d/1`, { recursive: true });
      await Deno.writeTextFile(
        `${tempDir}/data/t/m/d/1/raw`,
        "two-phase content",
      );

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);
      const manifest = await syncService.preparePush();

      // Nothing uploaded yet
      assertEquals(mock.states.size, 0);

      const count = await syncService.commitPush(manifest);

      // Now the file should be on the remote
      assertEquals(count, 1);
      assertEquals(mock.states.has("swamp--data--t--m--d--1--raw"), true);

      const uploaded = mock.states.get("swamp--data--t--m--d--1--raw");
      assertExists(uploaded);
      const unwrapped = unwrapFromTerraformState(
        new TextDecoder().decode(uploaded),
      );
      assertEquals(unwrapped, "two-phase content");
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "round-trip parity with pushChanged",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir1 = await Deno.makeTempDir();
    const tempDir2 = await Deno.makeTempDir();

    try {
      // Same files in both temp dirs
      const fileContent = "parity-test-content";
      await Deno.mkdir(`${tempDir1}/models`, { recursive: true });
      await Deno.writeTextFile(`${tempDir1}/models/a.yaml`, fileContent);
      await Deno.mkdir(`${tempDir2}/models`, { recursive: true });
      await Deno.writeTextFile(`${tempDir2}/models/a.yaml`, fileContent);

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      // Two-phase sync
      const syncService1 = provider.createSyncService!(tempDir1, tempDir1);
      const manifest = await syncService1.preparePush();
      const twoPhaseCount = await syncService1.commitPush(manifest);

      // Capture remote state after two-phase
      const twoPhaseState = new Map(mock.states);

      // Clear remote for pushChanged comparison
      mock.states.clear();

      // Single-phase pushChanged
      const syncService2 = provider.createSyncService!(tempDir2, tempDir2);
      const singlePhaseCount = await syncService2.pushChanged();

      // Same count
      assertEquals(twoPhaseCount, singlePhaseCount);

      // Same remote state keys
      const twoPhaseKeys = Array.from(twoPhaseState.keys()).sort();
      const singlePhaseKeys = Array.from(mock.states.keys()).sort();
      assertEquals(twoPhaseKeys, singlePhaseKeys);

      // Same content bytes (unwrapped from Terraform state)
      for (const key of twoPhaseKeys) {
        const twoPhaseContent = unwrapFromTerraformState(
          new TextDecoder().decode(twoPhaseState.get(key)!),
        );
        const singlePhaseContent = unwrapFromTerraformState(
          new TextDecoder().decode(mock.states.get(key)!),
        );
        assertEquals(twoPhaseContent, singlePhaseContent);
      }
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir1, { recursive: true });
      await Deno.remove(tempDir2, { recursive: true });
    }
  },
});

Deno.test({
  name: "preparePush returns empty manifest for no changes",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      await Deno.mkdir(`${tempDir}/data/t/m/d/1`, { recursive: true });
      await Deno.writeTextFile(`${tempDir}/data/t/m/d/1/raw`, "stable content");

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);

      // First push to establish hashes
      await syncService.pushChanged();

      // preparePush again with same content — should produce empty manifest
      const manifest = await syncService.preparePush();

      // Cast to inspect internals (test-only)
      const internal = manifest as unknown as {
        entries: Array<{ relPath: string }>;
      };
      assertEquals(internal.entries.length, 0);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "commitPush with empty manifest still clears dirty state",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    const tempDir = await Deno.makeTempDir();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const syncService = provider.createSyncService!(tempDir, tempDir);

      // Mark a path dirty that doesn't actually exist on disk
      await syncService.markDirty({ relPath: "data/t/m/d/99/raw" });

      // Verify dirty state is set
      const beforeJson = await Deno.readTextFile(
        `${tempDir}/.datastore-sync-state.json`,
      );
      const before = JSON.parse(beforeJson);
      assertEquals(before.dirtyPaths.length, 1);

      // preparePush — file doesn't exist so manifest will be empty
      const manifest = await syncService.preparePush();

      // commitPush with empty manifest
      const count = await syncService.commitPush(manifest);
      assertEquals(count, 0);

      // Dirty state should be cleared
      const afterJson = await Deno.readTextFile(
        `${tempDir}/.datastore-sync-state.json`,
      );
      const after = JSON.parse(afterJson);
      assertEquals(after.dirtyPaths.length, 0);
      assertEquals(after.dirtyOverflow, false);
    } finally {
      await mock.server.shutdown();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "stale lock is force-stolen after staleLockThresholdMs",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      // Inject a stale lock directly into the mock server with a Created
      // timestamp older than the staleLockThresholdMs (default 60s).
      const staleLockStateName = "swamp--lock--%2ftest%2fpath";
      const staleCreated = new Date(Date.now() - 120_000).toISOString(); // 2 minutes ago
      mock.locks.set(staleLockStateName, {
        ID: "stale-nonce-123",
        Operation: "swamp",
        Info: "holder=stale@host, pid=99999",
        Who: "stale@host",
        Version: "1",
        Created: staleCreated,
        Path: staleLockStateName,
      });

      // Acquire with a short maxWaitMs — if stale detection works, this should
      // succeed quickly by force-stealing the stale lock, not by timing out.
      const lock = provider.createLock("/test/path", {
        ttlMs: 5_000,
        retryIntervalMs: 100,
        maxWaitMs: 5_000,
        staleLockThresholdMs: 60_000,
      });

      const start = Date.now();
      await lock.acquire();
      const elapsed = Date.now() - start;

      // Should have acquired almost instantly (stale lock stolen on first retry)
      // rather than waiting the full maxWaitMs
      assertEquals(
        elapsed < 2_000,
        true,
        `Expected fast acquire, took ${elapsed}ms`,
      );

      // Verify we hold the lock now
      const info = await lock.inspect();
      assertExists(info);

      await lock.release();
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "live lock within staleLockThresholdMs is NOT stolen",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      // Inject a lock that is NOT stale (Created 5s ago, threshold 60s)
      const lockStateName = "swamp--lock--%2ftest%2fpath";
      const recentCreated = new Date(Date.now() - 5_000).toISOString();
      mock.locks.set(lockStateName, {
        ID: "live-nonce-456",
        Operation: "swamp",
        Info: "holder=live@host, pid=12345",
        Who: "live@host",
        Version: "1",
        Created: recentCreated,
        Path: lockStateName,
      });

      // Try to acquire with short timeout — should NOT steal the live lock
      const lock = provider.createLock("/test/path", {
        ttlMs: 5_000,
        retryIntervalMs: 50,
        maxWaitMs: 300,
        staleLockThresholdMs: 60_000,
      });

      let threw = false;
      try {
        await lock.acquire();
      } catch (e) {
        threw = true;
        assertEquals(
          (e as Error).message.includes("Lock timeout"),
          true,
        );
      }
      assertEquals(
        threw,
        true,
        "Should have timed out without stealing live lock",
      );

      // The original lock should still be held
      assertEquals(mock.locks.has(lockStateName), true);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "request retries on 429 honoring Retry-After and then succeeds",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const healthPath = "/api/v4/projects/123";
      // Two rate-limited responses before the request is allowed through.
      mock.rateLimitCounts.set(healthPath, 2);
      mock.rateLimitRetryAfter.set(healthPath, "0");

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const result = await provider.createVerifier().verify();

      assertEquals(result.healthy, true);
      // 2 rate-limited attempts + 1 that succeeds.
      assertEquals(mock.requestCounts.get(healthPath), 3);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "request falls back to exponential backoff without Retry-After",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const healthPath = "/api/v4/projects/123";
      mock.rateLimitCounts.set(healthPath, 1);
      // No Retry-After set — the client must fall back to backoff on its own.

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const result = await provider.createVerifier().verify();

      assertEquals(result.healthy, true);
      assertEquals(mock.requestCounts.get(healthPath), 2);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "request exhausts retries and surfaces the 429 failure",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();

    try {
      const healthPath = "/api/v4/projects/123";
      // Always rate-limited — retries must give up rather than loop forever.
      mock.rateLimitCounts.set(healthPath, Number.MAX_SAFE_INTEGER);
      mock.rateLimitRetryAfter.set(healthPath, "0");

      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${mock.port}`,
      });

      const result = await provider.createVerifier().verify();

      assertEquals(result.healthy, false);
      assertEquals(result.message, "HTTP 429: Too Many Requests");
      // Initial attempt + 5 retries, matching MAX_RATE_LIMIT_RETRIES.
      assertEquals(mock.requestCounts.get(healthPath), 6);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "lock acquire respects maxWaitMs even when every attempt is 429'd",
  sanitizeResources: false,
  fn: async () => {
    // A dedicated server rather than createMockGitLabServer: it needs to
    // rate-limit every lock POST regardless of the exact (double
    // percent-encoded) state name in the URL, with a Retry-After far larger
    // than maxWaitMs. Without a per-call deadline, client.lock()'s own 429
    // retry loop would honor that Retry-After and block for tens of seconds
    // per attempt — this asserts acquire() gives up within maxWaitMs instead
    // of within the server's requested retry window.
    const handler = (req: Request): Response => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/lock") && req.method === "POST") {
        return new Response("Retry later", {
          status: 429,
          statusText: "Too Many Requests",
          headers: { "Retry-After": "60" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const server = Deno.serve({ port: 0, onListen() {} }, handler);
    const addr = server.addr as Deno.NetAddr;

    try {
      const provider = datastore.createProvider({
        projectId: "123",
        token: "test-token",
        baseUrl: `http://localhost:${addr.port}`,
      });

      const lock = provider.createLock("/test/path", {
        maxWaitMs: 300,
        retryIntervalMs: 50,
      });

      const start = Date.now();
      let threw = false;
      try {
        await lock.acquire();
      } catch (e) {
        threw = true;
        assertEquals((e as Error).message.includes("Lock timeout"), true);
      }
      const elapsed = Date.now() - start;

      assertEquals(threw, true, "Should have timed out, not acquired");
      // Bounded by maxWaitMs (300ms), not by the server's 60s Retry-After.
      assertEquals(
        elapsed < 5_000,
        true,
        `expected acquire() to give up quickly, took ${elapsed}ms`,
      );
    } finally {
      await server.shutdown();
    }
  },
});

// --- Lock reads go through POST /lock (GitLab has no GET /lock) ---

function lockTestProvider(port: number) {
  return datastore.createProvider({
    projectId: "123",
    token: "test-token",
    baseUrl: `http://localhost:${port}`,
  });
}

Deno.test({
  name: "inspect of a free lock leaves no lock behind",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const lock = lockTestProvider(mock.port).createLock("/test/path");
      assertEquals(await lock.inspect(), null);
      // The probe took the free lock and must have released it.
      assertEquals(mock.locks.size, 0);
      // And a real acquire still succeeds straight after.
      await lock.acquire();
      await lock.release();
      assertEquals(mock.locks.size, 0);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "inspect reports the holder GitLab stores, not the probe's echo",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const provider = lockTestProvider(mock.port);
      const holder = provider.createLock("/test/path");
      await holder.acquire();
      try {
        const held = mock.locks.get("swamp--lock--%2ftest%2fpath") as {
          ID: string;
          Created: string;
        };
        const info = await provider.createLock("/test/path").inspect();
        assertExists(info);
        assertEquals(info.nonce, held.ID);
        assertEquals(info.holder, MOCK_GITLAB_USERNAME);
        assertEquals(info.hostname, "unknown");
        // acquiredAt is Created shifted onto the local clock by GitLab's Date
        // header; with the mock on the local clock they agree to the second.
        assertEquals(
          Math.abs(Date.parse(info.acquiredAt) - Date.parse(held.Created)) <
            1_500,
          true,
        );
        // Core force-releases once age > ttlMs, so ttlMs is the stale
        // threshold (60s default), never the 10s heartbeat TTL.
        assertEquals(info.ttlMs, 60_000);
        // The probe must not have replaced or released the held lock.
        assertEquals(
          (mock.locks.get("swamp--lock--%2ftest%2fpath") as { ID: string }).ID,
          held.ID,
        );
      } finally {
        await holder.release();
      }
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "forceRelease from another process releases a held lock",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const provider = lockTestProvider(mock.port);
      const holder = provider.createLock("/test/path");
      await holder.acquire();
      const other = provider.createLock("/test/path");
      const info = await other.inspect();
      assertExists(info?.nonce);
      assertEquals(await other.forceRelease(info.nonce), true);
      assertEquals(mock.locks.size, 0);
      assertEquals(await other.inspect(), null);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "a stale lock left by a dead process is stolen by a new acquire",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const provider = lockTestProvider(mock.port);
      // A process takes the lock, then dies without releasing it.
      await provider.createLock("/test/path").acquire();
      const stateName = "swamp--lock--%2ftest%2fpath";
      const held = mock.locks.get(stateName) as {
        ID: string;
        Who: string;
        Created: string;
      };
      held.Created = new Date(Date.now() - 120_000).toISOString();

      const next = provider.createLock("/test/path", {
        retryIntervalMs: 50,
        maxWaitMs: 2_000,
        staleLockThresholdMs: 60_000,
      });
      await next.acquire();
      const info = await next.inspect();
      assertExists(info);
      assertEquals(info.nonce === held.ID, false);
      await next.release();
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "a held lock with an unparseable Created is never treated as stale",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const stateName = "swamp--lock--%2ftest%2fpath";
      mock.locks.set(stateName, {
        ID: "held-id",
        Who: "someone",
        Created: "not a date",
      });
      const lock = lockTestProvider(mock.port).createLock("/test/path", {
        retryIntervalMs: 50,
        maxWaitMs: 300,
        staleLockThresholdMs: 1,
      });
      let message = "";
      try {
        await lock.acquire();
      } catch (e) {
        message = (e as Error).message;
      }
      assertEquals(message.includes("Lock timeout"), true);
      assertEquals((mock.locks.get(stateName) as { ID: string }).ID, "held-id");
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "inspect fails when GitLab reports a lock without naming its ID",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      if (new URL(req.url).pathname.endsWith("/lock")) {
        return new Response("locked", { status: 409 });
      }
      return new Response(null, { status: 404 });
    });
    try {
      const lock = lockTestProvider((server.addr as Deno.NetAddr).port)
        .createLock("/test/path");
      let message = "";
      try {
        await lock.inspect();
      } catch (e) {
        message = (e as Error).message;
      }
      assertEquals(message.includes("no lock ID"), true);
      // forceRelease unlocks by ID; a non-matching ID is refused (409).
      assertEquals(await lock.forceRelease("anything"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "inspect settles to free when the probe's release keeps answering 409",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      if (new URL(req.url).pathname.endsWith("/lock")) {
        if (req.method === "POST") {
          const body = await req.json();
          return Response.json({ ID: body.ID, Who: "u", Created: "" });
        }
        // Someone else's lock now: the probe's ID no longer matches.
        return new Response(null, { status: 409 });
      }
      return new Response(null, { status: 404 });
    });
    try {
      const lock = lockTestProvider((server.addr as Deno.NetAddr).port)
        .createLock("/test/path");
      // A 409 to the release means the probe's ID holds nothing, and every
      // re-probe finds the lock free.
      assertEquals(await lock.inspect(), null);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "stale check uses GitLab's clock: a fast local clock steals nothing",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      // GitLab's clock is 120s behind this machine. The lock was taken 5s
      // ago by GitLab's clock, so by the local clock it looks 125s old.
      mock.lockHooks.clockOffsetMs = -120_000;
      const stateName = "swamp--lock--%2ftest%2fpath";
      mock.locks.set(stateName, {
        ID: "fresh-id",
        Who: "someone",
        Created: new Date(Date.now() - 125_000).toISOString(),
      });
      const lock = lockTestProvider(mock.port).createLock("/test/path", {
        retryIntervalMs: 50,
        maxWaitMs: 300,
        staleLockThresholdMs: 60_000,
      });
      let message = "";
      try {
        await lock.acquire();
      } catch (e) {
        message = (e as Error).message;
      }
      assertEquals(message.includes("Lock timeout"), true);
      assertEquals(
        (mock.locks.get(stateName) as { ID: string }).ID,
        "fresh-id",
      );
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "stale check uses GitLab's clock: a slow local clock still recovers",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      // GitLab's clock is 120s ahead. The lock is 125s old by GitLab's
      // clock, though only 5s old by the local one.
      mock.lockHooks.clockOffsetMs = 120_000;
      const stateName = "swamp--lock--%2ftest%2fpath";
      mock.locks.set(stateName, {
        ID: "dead-id",
        Who: "someone",
        Created: new Date(Date.now() - 5_000).toISOString(),
      });
      const lock = lockTestProvider(mock.port).createLock("/test/path", {
        retryIntervalMs: 50,
        maxWaitMs: 2_000,
        staleLockThresholdMs: 60_000,
      });
      await lock.acquire();
      assertEquals(
        (mock.locks.get(stateName) as { ID: string }).ID === "dead-id",
        false,
      );
      await lock.release();
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "acquire retries a 5xx from POST /lock instead of failing",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      mock.lockHooks.failBeforeStore = 2;
      const lock = lockTestProvider(mock.port).createLock("/test/path", {
        retryIntervalMs: 20,
        maxWaitMs: 2_000,
      });
      await lock.acquire();
      assertEquals(mock.locks.size, 1);
      await lock.release();
      assertEquals(mock.locks.size, 0);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "acquire recognises its own lock after a 5xx that stored it",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      mock.lockHooks.failAfterStore = 1;
      const lock = lockTestProvider(mock.port).createLock("/test/path", {
        retryIntervalMs: 20,
        maxWaitMs: 2_000,
        staleLockThresholdMs: 60_000,
      });
      const start = Date.now();
      await lock.acquire();
      // Recognised on the next try, not after waiting for it to go stale.
      assertEquals(Date.now() - start < 1_000, true);
      const held = mock.locks.get("swamp--lock--%2ftest%2fpath") as {
        ID: string;
      };
      assertEquals((await lock.inspect())?.nonce, held.ID);
      await lock.release();
      assertEquals(mock.locks.size, 0);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "inspect retries a 5xx probe and releases a probe lock it stored",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const lock = lockTestProvider(mock.port).createLock("/test/path");
      mock.lockHooks.failBeforeStore = 1;
      assertEquals(await lock.inspect(), null);
      mock.lockHooks.failAfterStore = 1;
      assertEquals(await lock.inspect(), null);
      assertEquals(mock.locks.size, 0);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "release throws when GitLab answers 404 (project not found)",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      if (new URL(req.url).pathname.endsWith("/lock")) {
        if (req.method === "POST") {
          const body = await req.json();
          return Response.json({ ID: body.ID, Who: "u", Created: "" });
        }
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    });
    try {
      const lock = lockTestProvider((server.addr as Deno.NetAddr).port)
        .createLock("/test/path");
      await lock.acquire();
      let message = "";
      try {
        await lock.release();
      } catch (e) {
        message = (e as Error).message;
      }
      assertEquals(message.includes("404"), true);
    } finally {
      await server.shutdown();
    }
  },
});

// swamp core's own stale rule (src/cli/repo_context.ts): a lock is stale, and
// force-released, once Date.now() - acquiredAt > ttlMs on the local clock.
function coreThinksStale(info: { acquiredAt: string; ttlMs: number }) {
  return Date.now() - new Date(info.acquiredAt).getTime() > info.ttlMs;
}

Deno.test({
  name: "core's stale rule keeps a 15s-old live lock (GitLab never refreshes)",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      mock.locks.set("swamp--lock--%2ftest%2fpath", {
        ID: "live-id",
        Who: "someone",
        Created: new Date(Date.now() - 15_000).toISOString(),
      });
      const info = await lockTestProvider(mock.port).createLock("/test/path")
        .inspect();
      assertExists(info);
      assertEquals(coreThinksStale(info), false);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "core's stale rule measures age on GitLab's clock, whatever the skew",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const stateName = "swamp--lock--%2ftest%2fpath";
      const lock = lockTestProvider(mock.port).createLock("/test/path");
      // GitLab 120s behind: a lock 5s old by GitLab's clock is live.
      mock.lockHooks.clockOffsetMs = -120_000;
      mock.locks.set(stateName, {
        ID: "fresh",
        Who: "someone",
        Created: new Date(Date.now() - 125_000).toISOString(),
      });
      assertEquals(coreThinksStale((await lock.inspect())!), false);
      // GitLab 120s ahead: a lock 90s old by GitLab's clock is stale.
      mock.lockHooks.clockOffsetMs = 120_000;
      mock.locks.set(stateName, {
        ID: "dead",
        Who: "someone",
        Created: new Date(Date.now() + 30_000).toISOString(),
      });
      assertEquals(coreThinksStale((await lock.inspect())!), true);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "inspect does not report another process's probe as the holder",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const stateName = "swamp--lock--%2ftest%2fpath";
      mock.locks.set(stateName, {
        ID: "swamp-probe-other",
        Who: "someone",
        Created: new Date().toISOString(),
      });
      // The other probe releases its lock a moment later.
      setTimeout(() => mock.locks.delete(stateName), 150);
      const lock = lockTestProvider(mock.port).createLock("/test/path");
      assertEquals(await lock.inspect(), null);
      assertEquals(mock.locks.size, 0);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "an abandoned probe lock reads as free and is taken once stale",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      mock.locks.set("swamp--lock--%2ftest%2fpath", {
        ID: "swamp-probe-abandoned",
        Who: "someone",
        Created: new Date(Date.now() - 120_000).toISOString(),
      });
      const lock = lockTestProvider(mock.port).createLock("/test/path", {
        retryIntervalMs: 20,
        maxWaitMs: 2_000,
      });
      // A probe guards no data, so a read reports the lock as free …
      assertEquals(await lock.inspect(), null);
      // … and an acquire takes it once it is past the stale threshold.
      await lock.acquire();
      const held = mock.locks.get("swamp--lock--%2ftest%2fpath") as {
        ID: string;
      };
      assertEquals(held.ID.startsWith("swamp-probe-"), false);
      await lock.release();
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "a timed-out acquire releases a lock GitLab stored behind a 5xx",
  sanitizeResources: false,
  fn: async () => {
    // The first POST stores the lock and answers 502; every later POST
    // answers 500, so acquire never learns it holds the lock and times out.
    let held: string | undefined;
    let posts = 0;
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      if (!new URL(req.url).pathname.endsWith("/lock")) {
        return new Response(null, { status: 404 });
      }
      const body = await req.json();
      if (req.method === "POST") {
        if (posts++ === 0) {
          held = body.ID;
          return new Response("bad gateway", { status: 502 });
        }
        return new Response("boom", { status: 500 });
      }
      if (held === undefined || held !== body.ID) {
        return new Response(null, { status: 409 });
      }
      held = undefined;
      return new Response(null, { status: 200 });
    });
    try {
      const lock = lockTestProvider((server.addr as Deno.NetAddr).port)
        .createLock("/test/path", { retryIntervalMs: 20, maxWaitMs: 200 });
      let error: Error | undefined;
      try {
        await lock.acquire();
      } catch (e) {
        error = e as Error;
      }
      assertExists(error);
      assertEquals(error.message.includes("Lock timeout"), true);
      // The timeout names the GitLab failure it kept hitting.
      assertEquals(error.message.includes("500"), true);
      // The lock stored behind the 502 was released.
      assertEquals(held, undefined);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "a stale-steal unlock that gets a 5xx is retried, not fatal",
  sanitizeResources: false,
  fn: async () => {
    let deleteFailures = 1;
    const locks = new Map<string, { ID: string; Created: string }>();
    locks.set("s", {
      ID: "dead",
      Created: new Date(Date.now() - 120_000).toISOString(),
    });
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      if (!new URL(req.url).pathname.endsWith("/lock")) {
        return new Response(null, { status: 404 });
      }
      const body = await req.json();
      const held = locks.get("s");
      if (req.method === "POST") {
        if (held) {
          return Response.json({ ...held, Who: "u" }, {
            status: 409,
            headers: { Date: new Date().toUTCString() },
          });
        }
        locks.set("s", { ID: body.ID, Created: new Date().toISOString() });
        return Response.json({ ID: body.ID, Who: "u" });
      }
      if (deleteFailures-- > 0) return new Response("boom", { status: 500 });
      if (!held || held.ID !== body.ID) {
        return new Response(null, { status: 409 });
      }
      locks.delete("s");
      return new Response(null, { status: 200 });
    });
    try {
      const lock = lockTestProvider((server.addr as Deno.NetAddr).port)
        .createLock("/test/path", { retryIntervalMs: 20, maxWaitMs: 2_000 });
      await lock.acquire();
      assertEquals(locks.get("s")?.ID === "dead", false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "acquire stops with the caller's abort reason and holds nothing",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      mock.locks.set("swamp--lock--%2ftest%2fpath", {
        ID: "held",
        Who: "someone",
        Created: new Date().toISOString(),
      });
      const controller = new AbortController();
      const lock = lockTestProvider(mock.port).createLock("/test/path", {
        retryIntervalMs: 20,
        maxWaitMs: 5_000,
      });
      setTimeout(() => controller.abort(new Error("caller gave up")), 100);
      const start = Date.now();
      let message = "";
      try {
        await lock.acquire(controller.signal);
      } catch (e) {
        message = (e as Error).message;
      }
      assertEquals(message, "caller gave up");
      assertEquals(Date.now() - start < 2_000, true);
      assertEquals(
        (mock.locks.get("swamp--lock--%2ftest%2fpath") as { ID: string }).ID,
        "held",
      );
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "unlock refuses to send a DELETE without a lock ID",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const lock = lockTestProvider(mock.port).createLock("/test/path");
      let message = "";
      try {
        await lock.forceRelease("");
      } catch (e) {
        message = (e as Error).message;
      }
      assertEquals(message.includes("needs a lock ID"), true);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "inspect releases a probe lock GitLab stored behind repeated 5xx",
  sanitizeResources: false,
  fn: async () => {
    // The probe's first POST stores the lock and answers 502; later POSTs
    // answer 502 too, so the probe gives up.
    let held: string | undefined;
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      if (!new URL(req.url).pathname.endsWith("/lock")) {
        return new Response(null, { status: 404 });
      }
      const body = await req.json();
      if (req.method === "POST") {
        held ??= body.ID;
        return new Response("bad gateway", { status: 502 });
      }
      if (held === undefined || held !== body.ID) {
        return new Response(null, { status: 409 });
      }
      held = undefined;
      return new Response(null, { status: 200 });
    });
    try {
      const lock = lockTestProvider((server.addr as Deno.NetAddr).port)
        .createLock("/test/path");
      let threw = false;
      try {
        await lock.inspect();
      } catch {
        threw = true;
      }
      assertEquals(threw, true);
      assertEquals(held, undefined);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "release retries a 5xx instead of leaving the lock held",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      const lock = lockTestProvider(mock.port).createLock("/test/path");
      await lock.acquire();
      // The next DELETE /lock answers 500 once.
      const lockPath = "/api/v4/projects/123/terraform/state/" +
        encodeURIComponent("swamp--lock--%2ftest%2fpath") + "/lock";
      let failed = false;
      const realFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (!failed && init?.method === "DELETE" && url.pathname === lockPath) {
          failed = true;
          return Promise.resolve(new Response("boom", { status: 500 }));
        }
        return realFetch(input, init);
      };
      try {
        await lock.release();
      } finally {
        globalThis.fetch = realFetch;
      }
      assertEquals(failed, true);
      assertEquals(mock.locks.size, 0);
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "a lock timeout carries the fields swamp core reads",
  sanitizeResources: false,
  fn: async () => {
    const mock = createMockGitLabServer();
    try {
      mock.locks.set("swamp--lock--%2ftest%2fpath", {
        ID: "held-id",
        Who: "someone",
        Created: new Date().toISOString(),
      });
      const lock = lockTestProvider(mock.port).createLock("/test/path", {
        retryIntervalMs: 20,
        maxWaitMs: 200,
      });
      let error: Record<string, unknown> | undefined;
      try {
        await lock.acquire();
      } catch (e) {
        error = e as Record<string, unknown>;
      }
      assertExists(error);
      assertEquals(error.code, "lock_timeout");
      assertEquals(error.lockKey, "/test/path");
      assertEquals(typeof error.waitedMs, "number");
      const holder = error.holder as { nonce: string; pid: number };
      assertEquals(holder.nonce, "held-id");
      assertEquals(typeof holder.pid, "number");
    } finally {
      await mock.server.shutdown();
    }
  },
});

Deno.test({
  name: "an abort that lands after GitLab stored the lock releases it",
  sanitizeResources: false,
  fn: async () => {
    // GitLab stores the lock, then the response is slow; the caller aborts
    // before it arrives.
    let held: string | undefined;
    const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
      if (!new URL(req.url).pathname.endsWith("/lock")) {
        return new Response(null, { status: 404 });
      }
      const body = await req.json();
      if (req.method === "POST") {
        held = body.ID;
        await new Promise((r) => setTimeout(r, 500));
        return Response.json({ ID: body.ID, Who: "u", Created: "" });
      }
      if (held === undefined || held !== body.ID) {
        return new Response(null, { status: 409 });
      }
      held = undefined;
      return new Response(null, { status: 200 });
    });
    try {
      const lock = lockTestProvider((server.addr as Deno.NetAddr).port)
        .createLock("/test/path", { maxWaitMs: 5_000 });
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("cancelled")), 100);
      let message = "";
      try {
        await lock.acquire(controller.signal);
      } catch (e) {
        message = (e as Error).message;
      }
      assertEquals(message, "cancelled");
      // Let the server finish the slow response before checking.
      await new Promise((r) => setTimeout(r, 600));
      assertEquals(held, undefined);
    } finally {
      await server.shutdown();
    }
  },
});
