// ABOUTME: Integration tests for postgres-datastore against a real Aurora Serverless v2
// ABOUTME: instance. Requires POSTGRES_TEST_URL env var. Tests concurrency and transactions.

import { assertEquals, assertRejects } from "@std/assert";
import postgres from "npm:postgres@3.4.9";
import { createSyncService } from "./sync.ts";
import { datastore } from "./mod.ts";

const TEST_URL = Deno.env.get("POSTGRES_TEST_URL");

function skipUnlessIntegration(): void {
  if (!TEST_URL) {
    throw new Deno.errors.NotSupported(
      "Skipped: POSTGRES_TEST_URL not set",
    );
  }
}

function testSchema(): string {
  return `swamp_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

async function setupSchema(
  sql: postgres.Sql,
  schema: string,
): Promise<void> {
  await sql.unsafe(`CREATE SCHEMA ${schema}`);
  await sql.unsafe(`
    CREATE TABLE ${schema}.files (
      path       TEXT PRIMARY KEY,
      hash       TEXT NOT NULL,
      size       BIGINT NOT NULL,
      content    BYTEA NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      deleted_at TIMESTAMPTZ
    )
  `);
  await sql.unsafe(`
    CREATE INDEX idx_${schema}_files_updated_at
    ON ${schema}.files (updated_at)
  `);
  await sql.unsafe(`
    CREATE TABLE ${schema}.sync_state (
      key        TEXT PRIMARY KEY,
      value      JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await sql.unsafe(`
    CREATE TABLE ${schema}.locks (
      key         TEXT PRIMARY KEY,
      holder      TEXT NOT NULL,
      hostname    TEXT NOT NULL,
      pid         INTEGER NOT NULL,
      acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ttl_ms      INTEGER NOT NULL,
      nonce       TEXT NOT NULL
    )
  `);
}

async function teardownSchema(
  sql: postgres.Sql,
  schema: string,
): Promise<void> {
  await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
}

Deno.test({
  name: "integration: sync push and pull round-trip",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });
    const cacheA = await Deno.makeTempDir();
    const cacheB = await Deno.makeTempDir();

    try {
      await setupSchema(sql, schema);
      const filesTable = `${schema}.files`;
      const syncA = createSyncService(sql, filesTable, cacheA);
      const syncB = createSyncService(sql, filesTable, cacheB);

      // User A writes a file and pushes
      await Deno.mkdir(`${cacheA}/data/test-model/m1`, { recursive: true });
      await Deno.writeTextFile(
        `${cacheA}/data/test-model/m1/raw`,
        "hello from A",
      );
      await syncA.markDirty({ relPath: "data/test-model/m1/raw" });
      const pushed = await syncA.pushChanged();
      assertEquals(pushed, 1);

      // User B pulls and sees A's file
      const pulled = await syncB.pullChanged();
      assertEquals(pulled, 1);
      const content = await Deno.readTextFile(
        `${cacheB}/data/test-model/m1/raw`,
      );
      assertEquals(content, "hello from A");
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
      await Deno.remove(cacheA, { recursive: true });
      await Deno.remove(cacheB, { recursive: true });
    }
  },
});

Deno.test({
  name: "integration: push is atomic — all-or-nothing",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });
    const cache = await Deno.makeTempDir();

    try {
      await setupSchema(sql, schema);
      const filesTable = `${schema}.files`;
      const sync = createSyncService(sql, filesTable, cache);

      // Write multiple files
      for (let i = 0; i < 5; i++) {
        await Deno.mkdir(`${cache}/data/model/item${i}`, { recursive: true });
        await Deno.writeTextFile(
          `${cache}/data/model/item${i}/raw`,
          `content-${i}`,
        );
      }
      await sync.markDirty();
      const pushed = await sync.pushChanged();
      assertEquals(pushed, 5);

      // Verify all 5 are in the DB
      const [countRow] = await sql.unsafe(
        `SELECT count(*) as c FROM ${filesTable} WHERE deleted_at IS NULL`,
      );
      assertEquals(Number(countRow.c), 5);

      // Verify sync_state watermark was updated
      const [stateRow] = await sql.unsafe(
        `SELECT value FROM ${schema}.sync_state WHERE key = 'last_pushed_at'`,
      );
      assertEquals(stateRow !== undefined, true);
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
      await Deno.remove(cache, { recursive: true });
    }
  },
});

Deno.test({
  name: "integration: concurrent pushes from two users don't lose data",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });
    const cacheA = await Deno.makeTempDir();
    const cacheB = await Deno.makeTempDir();

    try {
      await setupSchema(sql, schema);
      const filesTable = `${schema}.files`;
      const syncA = createSyncService(sql, filesTable, cacheA);
      const syncB = createSyncService(sql, filesTable, cacheB);

      // Both users write different files
      await Deno.mkdir(`${cacheA}/data/modelA/item`, { recursive: true });
      await Deno.writeTextFile(`${cacheA}/data/modelA/item/raw`, "from-A");
      await syncA.markDirty({ relPath: "data/modelA/item/raw" });

      await Deno.mkdir(`${cacheB}/data/modelB/item`, { recursive: true });
      await Deno.writeTextFile(`${cacheB}/data/modelB/item/raw`, "from-B");
      await syncB.markDirty({ relPath: "data/modelB/item/raw" });

      // Push concurrently
      const [resultA, resultB] = await Promise.all([
        syncA.pushChanged(),
        syncB.pushChanged(),
      ]);

      assertEquals(resultA, 1);
      assertEquals(resultB, 1);

      // Both files should exist in the DB
      const rows = await sql.unsafe(
        `SELECT path FROM ${filesTable} WHERE deleted_at IS NULL ORDER BY path`,
      );
      assertEquals(rows.length, 2);
      assertEquals(rows[0].path, "data/modelA/item/raw");
      assertEquals(rows[1].path, "data/modelB/item/raw");
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
      await Deno.remove(cacheA, { recursive: true });
      await Deno.remove(cacheB, { recursive: true });
    }
  },
});

Deno.test({
  name: "integration: concurrent push of same file — last writer wins",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });
    const cacheA = await Deno.makeTempDir();
    const cacheB = await Deno.makeTempDir();

    try {
      await setupSchema(sql, schema);
      const filesTable = `${schema}.files`;
      const syncA = createSyncService(sql, filesTable, cacheA);
      const syncB = createSyncService(sql, filesTable, cacheB);

      // Both write to the same path
      await Deno.mkdir(`${cacheA}/data/shared/item`, { recursive: true });
      await Deno.writeTextFile(`${cacheA}/data/shared/item/raw`, "version-A");
      await syncA.markDirty({ relPath: "data/shared/item/raw" });

      await Deno.mkdir(`${cacheB}/data/shared/item`, { recursive: true });
      await Deno.writeTextFile(`${cacheB}/data/shared/item/raw`, "version-B");
      await syncB.markDirty({ relPath: "data/shared/item/raw" });

      // Push concurrently — both should succeed (ON CONFLICT handles it)
      await Promise.all([
        syncA.pushChanged(),
        syncB.pushChanged(),
      ]);

      // Should have exactly one row (not duplicate)
      const [countRow] = await sql.unsafe(
        `SELECT count(*) as c FROM ${filesTable} WHERE path = 'data/shared/item/raw' AND deleted_at IS NULL`,
      );
      assertEquals(Number(countRow.c), 1);

      // Content is one of the two versions (last writer wins)
      const [row] = await sql.unsafe(
        `SELECT content FROM ${filesTable} WHERE path = 'data/shared/item/raw'`,
      );
      const content = new TextDecoder().decode(row.content as Uint8Array);
      assertEquals(
        content === "version-A" || content === "version-B",
        true,
        `Unexpected content: ${content}`,
      );
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
      await Deno.remove(cacheA, { recursive: true });
      await Deno.remove(cacheB, { recursive: true });
    }
  },
});

Deno.test({
  name: "integration: lock acquire and release",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });

    try {
      await setupSchema(sql, schema);
      const provider = datastore.createProvider({
        connectionString: TEST_URL!,
        schema,
        ssl: "require",
      });

      const lock = provider.createLock("test/path", {
        ttlMs: 5000,
        maxWaitMs: 3000,
      });

      // Acquire should succeed
      await lock.acquire();
      const info = await lock.inspect();
      assertEquals(info !== null, true);
      assertEquals(info!.ttlMs, 5000);

      // Release should succeed
      await lock.release();
      const after = await lock.inspect();
      assertEquals(after, null);
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
    }
  },
});

Deno.test({
  name: "integration: lock contention — second acquire waits then times out",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });

    try {
      await setupSchema(sql, schema);
      const provider = datastore.createProvider({
        connectionString: TEST_URL!,
        schema,
        ssl: "require",
      });

      const lockA = provider.createLock("contended/key", {
        ttlMs: 10000,
        maxWaitMs: 2000,
        retryIntervalMs: 200,
      });
      const lockB = provider.createLock("contended/key", {
        ttlMs: 10000,
        maxWaitMs: 2000,
        retryIntervalMs: 200,
      });

      // A acquires
      await lockA.acquire();

      // B should timeout trying to acquire
      await assertRejects(
        () => lockB.acquire(),
        Error,
        "Lock timeout",
      );

      // After A releases, a new lock should succeed
      await lockA.release();
      const lockC = provider.createLock("contended/key", {
        ttlMs: 5000,
        maxWaitMs: 2000,
      });
      await lockC.acquire();
      await lockC.release();
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
    }
  },
});

Deno.test({
  name: "integration: lock abort signal cancels acquisition",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });

    try {
      await setupSchema(sql, schema);
      const provider = datastore.createProvider({
        connectionString: TEST_URL!,
        schema,
        ssl: "require",
      });

      // First lock holds
      const lockA = provider.createLock("abort/key", {
        ttlMs: 30000,
        maxWaitMs: 30000,
      });
      await lockA.acquire();

      // Second lock tries with abort signal
      const controller = new AbortController();
      const lockB = provider.createLock("abort/key", {
        ttlMs: 30000,
        maxWaitMs: 30000,
        retryIntervalMs: 500,
        signal: controller.signal,
      });

      // Abort after 500ms
      setTimeout(() => controller.abort(), 500);

      await assertRejects(
        () => lockB.acquire(),
        DOMException,
      );

      await lockA.release();
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
    }
  },
});

Deno.test({
  name: "integration: tombstone — delete propagates to other users",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });
    const cacheA = await Deno.makeTempDir();
    const cacheB = await Deno.makeTempDir();

    try {
      await setupSchema(sql, schema);
      const filesTable = `${schema}.files`;
      const syncA = createSyncService(sql, filesTable, cacheA);
      const syncB = createSyncService(sql, filesTable, cacheB);

      // User A pushes a file
      await Deno.mkdir(`${cacheA}/data/model/item`, { recursive: true });
      await Deno.writeTextFile(`${cacheA}/data/model/item/raw`, "exists");
      await syncA.markDirty({ relPath: "data/model/item/raw" });
      await syncA.pushChanged();

      // User A pulls to establish lastPulledAt watermark (required for tombstoning)
      await syncA.pullChanged();

      // User B pulls — file exists
      await syncB.pullChanged();
      const exists = await Deno.stat(`${cacheB}/data/model/item/raw`).then(
        () => true,
        () => false,
      );
      assertEquals(exists, true);

      // User A deletes the file locally and pushes — tombstone is generated
      // because the file exists in remote, not locally, and updatedAt <= watermark
      await Deno.remove(`${cacheA}/data/model/item/raw`);
      await syncA.markDirty({ relPath: "data/model/item" });
      await syncA.pushChanged();

      // Verify tombstone in DB
      const [row] = await sql.unsafe(
        `SELECT deleted_at FROM ${filesTable} WHERE path = 'data/model/item/raw'`,
      );
      assertEquals(row.deleted_at !== null, true);

      // User B pulls — file should be deleted
      await syncB.pullChanged();
      const gone = await Deno.stat(`${cacheB}/data/model/item/raw`).then(
        () => false,
        () => true,
      );
      assertEquals(gone, true);
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
      await Deno.remove(cacheA, { recursive: true });
      await Deno.remove(cacheB, { recursive: true });
    }
  },
});

Deno.test({
  name: "integration: hydrateFile fetches single file on demand",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });
    const cacheA = await Deno.makeTempDir();
    const cacheB = await Deno.makeTempDir();

    try {
      await setupSchema(sql, schema);
      const filesTable = `${schema}.files`;
      const syncA = createSyncService(sql, filesTable, cacheA);
      const syncB = createSyncService(sql, filesTable, cacheB);

      // User A pushes a file
      await Deno.mkdir(`${cacheA}/data/model/item`, { recursive: true });
      await Deno.writeTextFile(
        `${cacheA}/data/model/item/raw`,
        "hydrate-me",
      );
      await syncA.markDirty({ relPath: "data/model/item/raw" });
      await syncA.pushChanged();

      // User B hydrates just that file (without full pull)
      const hydrated = await syncB.hydrateFile!("data/model/item/raw");
      assertEquals(hydrated, true);

      const content = await Deno.readTextFile(
        `${cacheB}/data/model/item/raw`,
      );
      assertEquals(content, "hydrate-me");

      // Hydrate non-existent path returns false
      const missing = await syncB.hydrateFile!("data/nope/missing/raw");
      assertEquals(missing, false);
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
      await Deno.remove(cacheA, { recursive: true });
      await Deno.remove(cacheB, { recursive: true });
    }
  },
});

Deno.test({
  name: "integration: large batch push (50 files) in single transaction",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });
    const cache = await Deno.makeTempDir();

    try {
      await setupSchema(sql, schema);
      const filesTable = `${schema}.files`;
      const sync = createSyncService(sql, filesTable, cache);

      // Write 50 files
      for (let i = 0; i < 50; i++) {
        await Deno.mkdir(`${cache}/data/batch/item${i}`, { recursive: true });
        await Deno.writeTextFile(
          `${cache}/data/batch/item${i}/raw`,
          `batch-content-${i}-${"x".repeat(100)}`,
        );
      }
      await sync.markDirty();
      const pushed = await sync.pushChanged();
      assertEquals(pushed, 50);

      // Verify all persisted
      const [countRow] = await sql.unsafe(
        `SELECT count(*) as c FROM ${filesTable} WHERE deleted_at IS NULL`,
      );
      assertEquals(Number(countRow.c), 50);
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
      await Deno.remove(cache, { recursive: true });
    }
  },
});

Deno.test({
  name: "integration: verifier reports healthy on real connection",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });

    try {
      await setupSchema(sql, schema);
      const provider = datastore.createProvider({
        connectionString: TEST_URL!,
        schema,
        ssl: "require",
      });

      const result = await provider.createVerifier().verify();
      assertEquals(result.healthy, true);
      assertEquals(result.message, "OK");
      assertEquals(result.datastoreType, "@webframp/postgres-datastore");
      assertEquals(typeof result.latencyMs, "number");
      assertEquals(result.details?.schema, schema);
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
    }
  },
});

Deno.test({
  name: "integration: lock heartbeat renews TTL under contention",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });

    try {
      await setupSchema(sql, schema);
      const provider = datastore.createProvider({
        connectionString: TEST_URL!,
        schema,
        ssl: "require",
      });

      // Short TTL so heartbeat must fire to keep the lock alive
      const lockA = provider.createLock("heartbeat/key", {
        ttlMs: 2000,
        maxWaitMs: 10000,
      });
      await lockA.acquire();

      // Wait longer than TTL — heartbeat should have renewed it
      await new Promise((r) => setTimeout(r, 3000));

      // Lock should still be held (not expired)
      const info = await lockA.inspect();
      assertEquals(info !== null, true);

      // Another lock trying to acquire should fail (lock is still held)
      const lockB = provider.createLock("heartbeat/key", {
        ttlMs: 2000,
        maxWaitMs: 1000,
        retryIntervalMs: 200,
      });
      await assertRejects(
        () => lockB.acquire(),
        Error,
        "Lock timeout",
      );

      await lockA.release();
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
    }
  },
});

Deno.test({
  name: "integration: push failure preserves dirty state for retry",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    skipUnlessIntegration();
    const schema = testSchema();
    const sql = postgres(TEST_URL!, { ssl: "require" });
    const cache = await Deno.makeTempDir();

    try {
      await setupSchema(sql, schema);
      const filesTable = `${schema}.files`;
      const sync = createSyncService(sql, filesTable, cache);

      // Do an initial no-op push to set schemaEnsured = true in the closure
      await sync.pushChanged();

      // Write a file and mark dirty
      await Deno.mkdir(`${cache}/data/model/item`, { recursive: true });
      await Deno.writeTextFile(`${cache}/data/model/item/raw`, "test-content");
      await sync.markDirty({ relPath: "data/model/item/raw" });

      // Rename the files table so queries against it fail (schemaEnsured
      // is already true so ensureSchema won't recreate it)
      await sql.unsafe(`ALTER TABLE ${filesTable} RENAME TO files_broken`);

      // Push should fail
      let pushFailed = false;
      try {
        await sync.pushChanged();
      } catch {
        pushFailed = true;
      }
      assertEquals(pushFailed, true);

      // Restore table and retry — dirty state should still be intact
      await sql.unsafe(
        `ALTER TABLE ${schema}.files_broken RENAME TO files`,
      );

      // Retry push — should succeed because dirty state was preserved
      const pushed = await sync.pushChanged();
      assertEquals(pushed, 1);

      // Verify file is in DB
      const [row] = await sql.unsafe(
        `SELECT path FROM ${filesTable} WHERE path = 'data/model/item/raw' AND deleted_at IS NULL`,
      );
      assertEquals(row.path, "data/model/item/raw");
    } finally {
      await teardownSchema(sql, schema);
      await sql.end();
      await Deno.remove(cache, { recursive: true });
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

async function withSchema(
  fn: (sql: postgres.Sql, filesTable: string) => Promise<void>,
): Promise<void> {
  skipUnlessIntegration();
  const schema = testSchema();
  const sql = postgres(TEST_URL!, { ssl: "require" });
  try {
    await setupSchema(sql, schema);
    await fn(sql, `${schema}.files`);
  } finally {
    await teardownSchema(sql, schema);
    await sql.end();
  }
}

Deno.test({
  name:
    "integration: clearDirty drops a refused push's marks, so the next push keeps the peer's version",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withSchema(async (sql, filesTable) => {
      await assertClearDirtyKeepsPeerVersion((p) =>
        createSyncService(sql, filesTable, p)
      );
    });
  },
});

Deno.test({
  name:
    "integration: clearDirty keeps marks it was not given and a mark made after the call",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withSchema(async (sql, filesTable) => {
      await assertClearDirtyKeepsOtherMarks((p) =>
        createSyncService(sql, filesTable, p)
      );
    });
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
    "integration: fetchContent returns the remote's bytes and null for missing or deleted files, and writes nothing locally",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withSchema(async (sql, filesTable) => {
      await assertFetchContentContract((p) =>
        createSyncService(sql, filesTable, p)
      );
    });
  },
});

Deno.test({
  name:
    "integration: a refused push restored through fetchContent and cleared by clearDirty keeps the peer's version",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withSchema(async (sql, filesTable) => {
      await assertRefusedPushRestore((p) =>
        createSyncService(sql, filesTable, p)
      );
    });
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

Deno.test({
  name: "integration: marks made while a push is under way outlive it",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withSchema(async (sql, filesTable) => {
      await assertMarksDuringPushSurvive((p) =>
        createSyncService(sql, filesTable, p)
      );
    });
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

Deno.test({
  name:
    "integration: a full walk deletes only what this cache's last pull saw, config included",
  ignore: !TEST_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withSchema(async (sql, filesTable) => {
      await assertFullWalkDeletesOnlyWhatItSaw((p) =>
        createSyncService(sql, filesTable, p)
      );
    });
  },
});
