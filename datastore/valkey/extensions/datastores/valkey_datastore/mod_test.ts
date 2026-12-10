import { assertEquals, assertExists, assertRejects } from "@std/assert";
import { assertDatastoreExportConformance } from "@swamp-club/swamp-testing";
import type { Redis } from "npm:ioredis@6.1.0";
import {
  createSyncService,
  createValkeyLock,
  createValkeyVerifier,
  datastore,
} from "./mod.ts";
import { FakeValkey } from "./_lib/fake_valkey.ts";
import { Sidecar } from "./sidecar.ts";

const TEST_PREFIX = "swamp-test";

/** Build a fresh in-memory Valkey typed as the ioredis client the code expects. */
function fakeRedis(): { fake: FakeValkey; redis: Redis } {
  const fake = new FakeValkey();
  return { fake, redis: fake as unknown as Redis };
}

// ── Export + config contract (hermetic) ─────────────────────────────────────

Deno.test("datastore export conforms to the datastore provider contract", () => {
  assertDatastoreExportConformance(datastore, {
    validConfigs: [
      { url: "redis://localhost:6379" },
      { url: "rediss://host:6379", tls: true },
    ],
    invalidConfigs: [
      {}, // url is required
      { url: "" }, // url must be non-empty
      { url: "redis://localhost", db: 16 }, // db out of range
    ],
  });
  assertEquals(datastore.type, "@webframp/valkey-datastore");
  assertExists(datastore.name);
  assertExists(datastore.description);
});

Deno.test("config schema applies documented defaults", () => {
  const result = datastore.configSchema.parse({
    url: "redis://localhost:6379",
  });
  assertEquals(result.prefix, "swamp");
  assertEquals(result.db, 0);
  assertEquals(result.tls, false);
  assertEquals(result.connectTimeoutMs, 10_000);
  assertEquals(result.maxRetriesPerRequest, 3);
});

Deno.test("config schema accepts TLS variants", () => {
  const boolResult = datastore.configSchema.safeParse({
    url: "rediss://host:6379",
    tls: true,
  });
  assertEquals(boolResult.success, true);

  const objResult = datastore.configSchema.safeParse({
    url: "rediss://host:6379",
    tls: { ca: "/path/to/ca.pem", rejectUnauthorized: true },
  });
  assertEquals(objResult.success, true);
});

Deno.test("createProvider returns the full provider shape", () => {
  const provider = datastore.createProvider({
    url: "redis://localhost:6379",
    prefix: TEST_PREFIX,
  });
  assertEquals(typeof provider.createLock, "function");
  assertEquals(typeof provider.createVerifier, "function");
  assertEquals(typeof provider.createSyncService, "function");
  assertEquals(typeof provider.resolveDatastorePath, "function");
  assertEquals(typeof provider.resolveCachePath, "function");
});

Deno.test("resolveDatastorePath is deterministic", () => {
  const provider = datastore.createProvider({
    url: "redis://localhost:6379",
    prefix: TEST_PREFIX,
  });
  const a = provider.resolveDatastorePath("/repo");
  const b = provider.resolveDatastorePath("/repo");
  assertEquals(a, b);
  assertEquals(a, `valkey://${TEST_PREFIX}`);
});

Deno.test("resolveCachePath returns undefined", () => {
  const provider = datastore.createProvider({
    url: "redis://localhost:6379",
    prefix: TEST_PREFIX,
  });
  assertEquals(provider.resolveCachePath!("/repo"), undefined);
});

// ── Verifier (hermetic via injected fake) ────────────────────────────────────

Deno.test("verifier reports healthy against a responsive backend", async () => {
  const { redis } = fakeRedis();
  const verifier = createValkeyVerifier(redis, TEST_PREFIX, 0);
  const result = await verifier.verify();
  assertEquals(result.healthy, true);
  assertEquals(result.message, "OK");
  assertEquals(result.datastoreType, "@webframp/valkey-datastore");
  assertEquals(typeof result.latencyMs, "number");
  assertEquals(result.details?.prefix, TEST_PREFIX);
  // Lock the INFO-parse contract: the version must be extracted from the
  // `(redis|valkey)_version:` line, not left as "unknown".
  assertEquals(result.details?.version, "7.4.0");
});

Deno.test("verifier reports unhealthy when the backend errors", async () => {
  const fake = new FakeValkey();
  // Simulate a dead connection: PING rejects.
  (fake as unknown as { ping: () => Promise<string> }).ping = () =>
    Promise.reject(new Error("connection refused"));
  const verifier = createValkeyVerifier(
    fake as unknown as Redis,
    "bad",
    0,
  );
  const result = await verifier.verify();
  assertEquals(result.healthy, false);
  assertEquals(result.datastoreType, "@webframp/valkey-datastore");
});

// ── Lock (hermetic via injected fake) ────────────────────────────────────────

Deno.test({
  name: "lock acquire and release",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const lock = createValkeyLock(redis, TEST_PREFIX, "/test/lock", {
      ttlMs: 5_000,
      maxWaitMs: 5_000,
    });

    await lock.acquire();
    const info = await lock.inspect();
    assertEquals(info !== null, true);
    assertEquals(typeof info!.nonce, "string");
    assertEquals(typeof info!.holder, "string");

    await lock.release();
    assertEquals(await lock.inspect(), null);
  },
});

Deno.test({
  name: "lock withLock releases on success",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const lock = createValkeyLock(
      redis,
      TEST_PREFIX,
      "/test/withlock-success",
      {
        ttlMs: 5_000,
        maxWaitMs: 5_000,
      },
    );

    const result = await lock.withLock(async () => {
      assertEquals(await lock.inspect() !== null, true);
      return 42;
    });
    assertEquals(result, 42);
    assertEquals(await lock.inspect(), null);
  },
});

Deno.test({
  name: "lock withLock releases on error",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const lock = createValkeyLock(redis, TEST_PREFIX, "/test/withlock-error", {
      ttlMs: 5_000,
      maxWaitMs: 5_000,
    });

    await assertRejects(
      () =>
        lock.withLock(() => {
          throw new Error("test error");
        }),
      Error,
      "test error",
    );

    assertEquals(await lock.inspect(), null);
  },
});

Deno.test({
  name: "lock forceRelease with correct nonce",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const lock = createValkeyLock(redis, TEST_PREFIX, "/test/force-release", {
      ttlMs: 10_000,
      maxWaitMs: 5_000,
    });

    await lock.acquire();
    const info = await lock.inspect();
    const nonce = info!.nonce!;

    assertEquals(await lock.forceRelease(nonce), true);
    assertEquals(await lock.inspect(), null);
  },
});

Deno.test({
  name: "lock forceRelease with wrong nonce fails",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const lock = createValkeyLock(
      redis,
      TEST_PREFIX,
      "/test/force-release-wrong",
      { ttlMs: 10_000, maxWaitMs: 5_000 },
    );

    await lock.acquire();

    assertEquals(await lock.forceRelease("wrong-nonce"), false);
    assertEquals(await lock.inspect() !== null, true);

    await lock.release();
  },
});

Deno.test({
  name: "lock release is idempotent",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const lock = createValkeyLock(
      redis,
      TEST_PREFIX,
      "/test/release-idempotent",
      { ttlMs: 5_000, maxWaitMs: 5_000 },
    );

    await lock.acquire();
    await lock.release();
    await lock.release(); // second release must not throw
  },
});

Deno.test({
  name: "second acquire is blocked while the lock is held (NX contention)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const held = createValkeyLock(redis, TEST_PREFIX, "/test/contended", {
      ttlMs: 30_000,
      maxWaitMs: 30_000,
    });
    const loser = createValkeyLock(redis, TEST_PREFIX, "/test/contended", {
      ttlMs: 30_000,
      maxWaitMs: 300, // short wait so the test finishes fast
      retryIntervalMs: 100,
    });

    await held.acquire();
    try {
      await assertRejects(() => loser.acquire(), Error, "Lock timeout");
    } finally {
      await held.release();
    }
  },
});

// ── Sync service (hermetic via injected fake) ────────────────────────────────

Deno.test("sync service reports its capabilities", () => {
  const { redis } = fakeRedis();
  const sync = createSyncService(redis, TEST_PREFIX, "/tmp/valkey-cache");
  const caps = sync.capabilities!();
  assertEquals(caps.scopedSync, true);
  assertEquals(caps.lazyHydration, true);
  assertEquals(caps.twoPhaseSync, true);
});

Deno.test({
  name: "pushChanged then pullChanged round-trips a file through the backend",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const dir = await Deno.makeTempDir({ prefix: "valkey-sync-src-" });
    const dest = await Deno.makeTempDir({ prefix: "valkey-sync-dst-" });
    try {
      // Write a file into a datastore subdir and push it.
      await Deno.mkdir(`${dir}/data`, { recursive: true });
      await Deno.writeTextFile(`${dir}/data/hello.txt`, "world");

      const push = createSyncService(redis, TEST_PREFIX, dir);
      await push.markDirty({ relPath: "data/hello.txt" });
      const pushed = await push.pushChanged();
      assertEquals(pushed, 1);

      // A fresh cache pulls the same file back out.
      const pull = createSyncService(redis, TEST_PREFIX, dest);
      const pulled = await pull.pullChanged();
      assertEquals(pulled, 1);
      assertEquals(await Deno.readTextFile(`${dest}/data/hello.txt`), "world");
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(dest, { recursive: true });
    }
  },
});

Deno.test({
  name: "pushChanged via full walk (bulkInvalidated) round-trips a file",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    const dir = await Deno.makeTempDir({ prefix: "valkey-walk-src-" });
    const dest = await Deno.makeTempDir({ prefix: "valkey-walk-dst-" });
    try {
      await Deno.mkdir(`${dir}/data`, { recursive: true });
      await Deno.writeTextFile(`${dir}/data/walk.txt`, "swamp");

      // markDirty() with no relPath sets bulkInvalidated, forcing
      // collectFullWalkDiff — the branch that scans allPaths()/ZRANGEBYSCORE
      // over the full range rather than a single dirty path.
      const push = createSyncService(redis, TEST_PREFIX, dir);
      await push.markDirty();
      assertEquals(await push.pushChanged(), 1);

      const pull = createSyncService(redis, TEST_PREFIX, dest);
      assertEquals(await pull.pullChanged(), 1);
      assertEquals(await Deno.readTextFile(`${dest}/data/walk.txt`), "swamp");
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(dest, { recursive: true });
    }
  },
});

// clearDirty (swamp-club#4091, #590): swamp calls it after undoing a refused
// push's writes, so the next push must not send them over the peer's version.
type SyncService = ReturnType<typeof createSyncService>;
const CLEAR_NAME_DIR = "data/test-model/m1/result";
const CLEAR_VERSION_RAW = `${CLEAR_NAME_DIR}/1/raw`;

async function writeRel(cache: string, rel: string, text: string) {
  const path = `${cache}/${rel}`;
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function withCaches(
  fn: (caches: [string, string, string]) => Promise<void>,
): Promise<void> {
  const caches: [string, string, string] = [
    await Deno.makeTempDir(),
    await Deno.makeTempDir(),
    await Deno.makeTempDir(),
  ];
  try {
    await fn(caches);
  } finally {
    for (const c of caches) await Deno.remove(c, { recursive: true });
  }
}

async function assertClearDirtyKeepsPeerVersion(
  mk: (cachePath: string) => SyncService,
): Promise<void> {
  await withCaches(async ([cacheA, cacheB, cacheC]) => {
    const first = mk(cacheA);
    const second = mk(cacheB);
    // A fresh sidecar is bulk-invalidated; push once so marks are exact.
    await first.pushChanged();
    // The lock holder's version, which first then pulls.
    await writeRel(cacheB, CLEAR_VERSION_RAW, "peer");
    await second.markDirty({ relPath: CLEAR_VERSION_RAW });
    assertEquals(await second.pushChanged(), 1);
    await first.pullChanged();
    // The refused push's marks. Undoing its writes removed the version from
    // the cache, so pushing these marks would delete the peer's version.
    await first.markDirty({ relPath: CLEAR_NAME_DIR });
    await first.markDirty({ relPath: CLEAR_VERSION_RAW });
    await Deno.remove(`${cacheA}/${CLEAR_NAME_DIR}`, { recursive: true });

    await first.clearDirty!([CLEAR_NAME_DIR, CLEAR_VERSION_RAW]);
    assertEquals(await first.pushChanged(), 0);

    await mk(cacheC).pullChanged();
    assertEquals(
      await Deno.readTextFile(`${cacheC}/${CLEAR_VERSION_RAW}`),
      "peer",
    );
  });
}

async function assertClearDirtyKeepsOtherMarks(
  mk: (cachePath: string) => SyncService,
): Promise<void> {
  await withCaches(async ([cacheA, , cacheC]) => {
    const first = mk(cacheA);
    await first.pushChanged();
    const a = "data/test-model/m1/a/1/raw";
    const b = "data/test-model/m2/b/1/raw";
    await writeRel(cacheA, a, "a");
    await writeRel(cacheA, b, "b");
    await first.markDirty({ relPath: a });
    await first.markDirty({ relPath: b });
    // A parent, a child and an unmarked key are not exact matches for b, and
    // a mark made after the call survives it.
    const cleared = first.clearDirty!([
      a,
      "data/test-model/m2/b",
      `${b}/child`,
      "data/unmarked",
    ]);
    const remarked = first.markDirty({ relPath: a });
    await Promise.all([cleared, remarked]);
    assertEquals(await first.pushChanged(), 2);

    await mk(cacheC).pullChanged();
    assertEquals(await Deno.readTextFile(`${cacheC}/${a}`), "a");
    assertEquals(await Deno.readTextFile(`${cacheC}/${b}`), "b");
  });
}

Deno.test("sidecar: clearPaths drops exact keys and keeps bulk, parent and child marks", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.recordDirty("data/t/m/d");
    await sidecar.recordDirty("data/t/m/d/1/raw");
    await sidecar.recordDirty("data/t/m/e/1/raw");
    await sidecar.clearPaths(["data/t/m/d/1/raw", "data/t/m", "data/t/m/e/1"]);
    let state = await sidecar.read();
    assertEquals(state.dirtyPaths, ["data/t/m/d", "data/t/m/e/1/raw"]);
    // A fresh sidecar is bulk-invalidated, and clearPaths leaves that set.
    assertEquals(state.bulkInvalidated, true);

    await sidecar.clearPaths(["data/t/m/d", "data/t/m/e/1/raw"]);
    state = await sidecar.read();
    assertEquals(state.dirtyPaths, []);
    assertEquals(state.bulkInvalidated, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test({
  name:
    "clearDirty drops a refused push's marks, so the next push keeps the peer's version",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    await assertClearDirtyKeepsPeerVersion((p) =>
      createSyncService(redis, TEST_PREFIX, p)
    );
  },
});

Deno.test({
  name:
    "clearDirty keeps marks it was not given and a mark made after the call",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    await assertClearDirtyKeepsOtherMarks((p) =>
      createSyncService(redis, TEST_PREFIX, p)
    );
  },
});

// fetchContent: core reads the remote's copy through it to restore what a
// refused push undid, and only then calls clearDirty.
async function assertFetchContentContract(
  mk: (cachePath: string) => SyncService,
): Promise<void> {
  await withCaches(async ([cacheA, cacheB]) => {
    const writer = mk(cacheA);
    const reader = mk(cacheB);
    const rel = "data/test-model/m1/fetch/1/raw";
    const gone = "data/test-model/m1/fetch/2/raw";
    await writeRel(cacheA, rel, "remote");
    await writeRel(cacheA, gone, "doomed");
    await writer.markDirty({ relPath: rel });
    await writer.markDirty({ relPath: gone });
    assertEquals(await writer.pushChanged(), 2);
    await writer.pullChanged();
    await Deno.remove(`${cacheA}/${gone}`);
    await writer.markDirty({ relPath: gone });
    assertEquals(await writer.pushChanged(), 1);

    const fetched = await reader.fetchContent!(rel);
    assertEquals(new TextDecoder().decode(fetched!), "remote");
    assertEquals(await reader.fetchContent!(gone), null);
    assertEquals(await reader.fetchContent!("data/never/written"), null);
    // Reading writes nothing into the cache.
    for await (const entry of Deno.readDir(cacheB)) {
      assertEquals(entry.name.startsWith("data"), false);
    }

    for (const bad of [`data/../${rel}`, `/${rel}`, "", "C:/data/x"]) {
      await assertRejects(() => reader.fetchContent!(bad));
    }
    await assertRejects(() =>
      reader.fetchContent!(rel, { signal: AbortSignal.abort() })
    );
  });
}

async function assertRefusedPushRestore(
  mk: (cachePath: string) => SyncService,
): Promise<void> {
  await withCaches(async ([cacheA, cacheB, cacheC]) => {
    const first = mk(cacheA);
    const second = mk(cacheB);
    await first.pushChanged();
    await writeRel(cacheB, CLEAR_VERSION_RAW, "peer");
    await second.markDirty({ relPath: CLEAR_VERSION_RAW });
    assertEquals(await second.pushChanged(), 1);
    await first.pullChanged();

    // What core does for a refused push: mark, discard the version, restore
    // the remote's copy through fetchContent, then clear the marks.
    await first.markDirty({ relPath: CLEAR_NAME_DIR });
    await first.markDirty({ relPath: CLEAR_VERSION_RAW });
    await Deno.remove(`${cacheA}/${CLEAR_NAME_DIR}`, { recursive: true });
    const restored = await first.fetchContent!(CLEAR_VERSION_RAW);
    await writeRel(
      cacheA,
      CLEAR_VERSION_RAW,
      new TextDecoder().decode(restored!),
    );
    await first.clearDirty!([CLEAR_NAME_DIR, CLEAR_VERSION_RAW]);
    assertEquals(await first.pushChanged(), 0);

    await mk(cacheC).pullChanged();
    assertEquals(
      await Deno.readTextFile(`${cacheC}/${CLEAR_VERSION_RAW}`),
      "peer",
    );
  });
}

Deno.test({
  name:
    "fetchContent returns the remote's bytes and null for missing or deleted files, and writes nothing locally",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    await assertFetchContentContract((p) =>
      createSyncService(redis, TEST_PREFIX, p)
    );
  },
});

Deno.test("fetchContent rejects, never null, when the remote cannot be read", async () => {
  const down = () => Promise.reject(new Error("connection lost"));
  const redis = { hgetall: down, getBuffer: down } as unknown as Redis;
  const svc = createSyncService(redis, TEST_PREFIX, "/tmp/valkey-cache");
  await assertRejects(() => svc.fetchContent!("data/t/m/d/1/raw"));
});

Deno.test("fetchContent treats a blob whose metadata says deleted as gone", async () => {
  const { fake, redis } = fakeRedis();
  const svc = createSyncService(redis, TEST_PREFIX, "/tmp/valkey-cache");
  const rel = "data/t/m/d/1/raw";
  // A delete whose blob DEL failed but whose metadata write landed.
  await fake.set(`${TEST_PREFIX}:blob:${rel}`, Buffer.from("stale"));
  await fake.hset(`${TEST_PREFIX}:meta:${rel}`, "deleted", "true");
  assertEquals(await svc.fetchContent!(rel), null);
});

Deno.test({
  name:
    "a refused push restored through fetchContent and cleared by clearDirty keeps the peer's version",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    await assertRefusedPushRestore((p) =>
      createSyncService(redis, TEST_PREFIX, p)
    );
  },
});

// A mark made while a push is under way must outlive that push.
async function assertMarksDuringPushSurvive(
  mk: (cachePath: string) => SyncService,
): Promise<void> {
  await withCaches(async ([cacheA, cacheB, cacheC]) => {
    const first = mk(cacheA);
    await first.pushChanged();
    const rel = "data/test-model/m1/during/1/raw";
    await writeRel(cacheA, rel, "v1");
    await first.markDirty({ relPath: rel });
    const manifest = await first.preparePush();
    // The same path rewritten and marked again before the commit.
    await writeRel(cacheA, rel, "v2");
    await first.markDirty({ relPath: rel });
    await first.commitPush(manifest);
    assertEquals(await first.pushChanged(), 1);
    await mk(cacheB).pullChanged();
    assertEquals(await Deno.readTextFile(`${cacheB}/${rel}`), "v2");

    // A fresh cache starts bulk; a bulk mark made before the commit stays.
    const fresh = mk(cacheC);
    const x = "data/test-model/m2/x/1/raw";
    const y = "data/test-model/m2/y/1/raw";
    await writeRel(cacheC, x, "x");
    const bulkManifest = await fresh.preparePush();
    await writeRel(cacheC, y, "y");
    await fresh.markDirty();
    await fresh.commitPush(bulkManifest);
    assertEquals((await fresh.pushChanged() ?? 0) > 0, true);
    await mk(cacheB).pullChanged();
    assertEquals(await Deno.readTextFile(`${cacheB}/${y}`), "y");
  });
}

Deno.test("sidecar: clearPushed keeps a path or bulk mark made after the push's snapshot", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.recordDirty("data/a/1/raw");
    await sidecar.recordDirty("data/b/1/raw");
    const snap = await sidecar.read();
    await sidecar.recordDirty("data/a/1/raw");
    await sidecar.clearPushed({
      dirtyPaths: snap.dirtyPaths,
      bulkInvalidated: true,
      markSeq: snap.markSeq,
    });
    let state = await sidecar.read();
    // The re-marked path keeps its own mark, so the bulk mark the snapshot
    // carried can go.
    assertEquals(state.dirtyPaths, ["data/a/1/raw"]);
    assertEquals(state.bulkInvalidated, false);

    await sidecar.recordDirty(undefined);
    const bulkSnap = await sidecar.read();
    await sidecar.clearPushed({
      dirtyPaths: bulkSnap.dirtyPaths,
      bulkInvalidated: true,
      markSeq: bulkSnap.markSeq,
    });
    state = await sidecar.read();
    assertEquals(state.dirtyPaths, []);
    assertEquals(state.bulkInvalidated, false);

    await sidecar.recordDirty(undefined);
    const lateSnap = await sidecar.read();
    await sidecar.recordDirty(undefined);
    await sidecar.clearPushed({
      dirtyPaths: [],
      bulkInvalidated: true,
      markSeq: lateSnap.markSeq,
    });
    assertEquals((await sidecar.read()).bulkInvalidated, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: a state file written before mark sequences still loads", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      `${tempDir}/.datastore-sync-state.json`,
      JSON.stringify({
        version: 1,
        dirtyPaths: ["data/a/1/raw"],
        bulkInvalidated: false,
        lazyPullActive: false,
      }),
    );
    const sidecar = new Sidecar(tempDir);
    let state = await sidecar.read();
    assertEquals(state.dirtyPaths, ["data/a/1/raw"]);
    assertEquals(state.markSeq, 0);
    await sidecar.clearPushed({
      dirtyPaths: ["data/a/1/raw"],
      bulkInvalidated: false,
      markSeq: state.markSeq,
    });
    state = await sidecar.read();
    assertEquals(state.dirtyPaths, []);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test({
  name: "marks made while a push is under way outlive it",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    await assertMarksDuringPushSurvive((p) =>
      createSyncService(redis, TEST_PREFIX, p)
    );
  },
});

// A full walk tombstones only what this cache's last pull saw, under the
// directories it walked; config/ and auto-definitions/ are walked too.
async function assertFullWalkDeletesOnlyWhatItSaw(
  mk: (cachePath: string) => SyncService,
): Promise<void> {
  await withCaches(async ([cacheA, cacheB, cacheC]) => {
    const first = mk(cacheA);
    const peer = mk(cacheB);
    // A fresh sidecar is bulk-invalidated; push once so marks are exact.
    await first.pushChanged();
    const config = "config/models/x.yaml";
    const auto = "auto-definitions/models/y.yaml";
    // Outside every directory a full walk reads, as a namespace's data is.
    const unwalked = "ns/data/test-model/m1/w/1/raw";
    await writeRel(cacheA, config, "model: x");
    await writeRel(cacheA, auto, "model: y");
    await writeRel(cacheA, unwalked, "ns");
    await first.markDirty({ relPath: config });
    await first.markDirty({ relPath: auto });
    await first.markDirty({ relPath: unwalked });
    assertEquals(await first.pushChanged(), 3);
    await Deno.remove(`${cacheA}/ns`, { recursive: true });
    await first.pullChanged();

    // The peer writes after first's pull, and a fresh cache has never pulled.
    const newer = "data/test-model/m1/newer/1/raw";
    await writeRel(cacheB, newer, "peer");
    await peer.markDirty({ relPath: newer });
    assertEquals(await peer.pushChanged(), 1);
    const fresh = mk(cacheC);
    await writeRel(cacheC, "data/test-model/m9/own/1/raw", "own");
    assertEquals(await fresh.pushChanged(), 1);

    // A full walk from first sends one new file and deletes nothing.
    await first.markDirty();
    await writeRel(cacheA, "data/test-model/m2/z/1/raw", "z");
    assertEquals(await first.pushChanged(), 1);
    for (const rel of [config, auto, unwalked, newer]) {
      assertEquals((await first.fetchContent!(rel)) !== null, true, rel);
    }
  });
}

Deno.test("sidecar: clearPushed clears nothing when the state file was reset since the snapshot", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    for (let i = 0; i < 5; i++) await sidecar.recordDirty(`data/a/${i}/raw`);
    const snap = await sidecar.read();
    await Deno.remove(`${tempDir}/.datastore-sync-state.json`);
    await sidecar.recordDirty("data/a/0/raw");
    await sidecar.clearPushed({
      dirtyPaths: snap.dirtyPaths,
      bulkInvalidated: true,
      markSeq: snap.markSeq,
    });
    const state = await sidecar.read();
    assertEquals(state.dirtyPaths, ["data/a/0/raw"]);
    assertEquals(state.bulkInvalidated, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: two instances on one cache share an update chain", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const one = new Sidecar(tempDir);
    const two = new Sidecar(tempDir);
    const paths = Array.from({ length: 20 }, (_, i) => `data/p/${i}/raw`);
    await Promise.all(
      paths.map((p, i) => (i % 2 ? one : two).recordDirty(p)),
    );
    const state = await one.read();
    assertEquals([...state.dirtyPaths].sort(), [...paths].sort());
    assertEquals(state.markSeq, paths.length);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test({
  name:
    "a full walk deletes only what this cache's last pull saw, config included",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { redis } = fakeRedis();
    await assertFullWalkDeletesOnlyWhatItSaw((p) =>
      createSyncService(redis, TEST_PREFIX, p)
    );
  },
});

Deno.test("fetchContent rejects a live entry whose blob is missing or does not match", async () => {
  const { fake, redis } = fakeRedis();
  const svc = createSyncService(redis, TEST_PREFIX, "/tmp/valkey-cache");
  const rel = "data/t/m/d/1/raw";
  await fake.hset(`${TEST_PREFIX}:meta:${rel}`, {
    sha256: "0".repeat(64),
    size: "5",
    deleted: "false",
  });
  await assertRejects(() => svc.fetchContent!(rel));
  await fake.set(`${TEST_PREFIX}:blob:${rel}`, Buffer.from("other"));
  await assertRejects(() => svc.fetchContent!(rel));
});

Deno.test("fetchContent rejects when its signal aborts mid-read", async () => {
  const stalled = () => new Promise<never>(() => {});
  const redis = { hgetall: stalled, getBuffer: stalled } as unknown as Redis;
  const svc = createSyncService(redis, TEST_PREFIX, "/tmp/valkey-cache");
  const controller = new AbortController();
  const read = svc.fetchContent!("data/t/m/d/1/raw", {
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error("deadline")), 20);
  const started = Date.now();
  await assertRejects(() => read);
  // Promptly, not after a client timeout.
  assertEquals(Date.now() - started < 1_000, true);
});
