// ABOUTME: Unit tests for sidecar dirty tracking, sync service contract,
// ABOUTME: and datastore provider interface conformance.

import {
  assertEquals,
  assertExists,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { Sidecar } from "./sidecar.ts";
import { createSyncService } from "./sync.ts";
import { datastore } from "./mod.ts";

Deno.test("sidecar: fresh state has bulkInvalidated true", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    const state = await sidecar.read();
    assertEquals(state.bulkInvalidated, true);
    assertEquals(state.dirtyPaths, []);
    assertEquals(state.lastPulledAt, null);
    assertEquals(state.lazyPullActive, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: recordDirty with relPath adds to dirtyPaths", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.recordDirty("data/t/m/d/1/raw");
    await sidecar.recordDirty("data/t/m/d/2/raw");
    const state = await sidecar.read();
    assertEquals(state.dirtyPaths.length, 2);
    assertEquals(state.dirtyPaths[0], "data/t/m/d/1/raw");
    assertEquals(state.dirtyPaths[1], "data/t/m/d/2/raw");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: recordDirty without relPath sets bulkInvalidated", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    // Clear the initial bulkInvalidated
    await sidecar.resetDirty();
    let state = await sidecar.read();
    assertEquals(state.bulkInvalidated, false);

    await sidecar.recordDirty(undefined);
    state = await sidecar.read();
    assertEquals(state.bulkInvalidated, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: rejects path traversal in recordDirty", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.recordDirty("../../etc/passwd");
    const state = await sidecar.read();
    // Should not contain the traversal path
    assertEquals(
      state.dirtyPaths.filter((p) => p.includes("..")).length,
      0,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: resetDirty drops every mark and bulkInvalidated", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.recordDirty("data/t/m/d/1/raw");
    await sidecar.resetDirty();
    const state = await sidecar.read();
    assertEquals(state.dirtyPaths, []);
    assertEquals(state.bulkInvalidated, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: setLastPulledAt persists watermark", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.setLastPulledAt("2026-05-25T00:00:00.000Z");
    const state = await sidecar.read();
    assertEquals(state.lastPulledAt, "2026-05-25T00:00:00.000Z");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: setLazyPullActive persists flag", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.setLazyPullActive(true);
    let state = await sidecar.read();
    assertEquals(state.lazyPullActive, true);

    await sidecar.setLazyPullActive(false);
    state = await sidecar.read();
    assertEquals(state.lazyPullActive, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: corrupt JSON falls back to bulkInvalidated", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      `${tempDir}/.datastore-sync-state.json`,
      "not valid json{{{",
    );
    const sidecar = new Sidecar(tempDir);
    const state = await sidecar.read();
    assertEquals(state.bulkInvalidated, true);
    assertEquals(state.dirtyPaths, []);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: filters traversal paths from deserialized state", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      `${tempDir}/.datastore-sync-state.json`,
      JSON.stringify({
        version: 1,
        dirtyPaths: ["good/path", "../../bad/path", "also/good"],
        bulkInvalidated: false,
        lastPulledAt: null,
        lazyPullActive: false,
      }),
    );
    const sidecar = new Sidecar(tempDir);
    const state = await sidecar.read();
    assertEquals(state.dirtyPaths, ["good/path", "also/good"]);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: dirty paths cap triggers bulkInvalidated", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    // Clear initial bulkInvalidated
    await sidecar.resetDirty();

    // Fill to cap
    for (let i = 0; i < 200; i++) {
      await sidecar.recordDirty(`data/t/m/d/${i}/raw`);
    }
    let state = await sidecar.read();
    assertEquals(state.dirtyPaths.length, 200);
    assertEquals(state.bulkInvalidated, false);

    // One more triggers bulk invalidation instead of growing the list
    await sidecar.recordDirty("data/t/m/d/overflow/raw");
    state = await sidecar.read();
    assertEquals(state.bulkInvalidated, true);
    // dirtyPaths stays at 200 (not 201) — the overflow path is not added
    assertEquals(state.dirtyPaths.length, 200);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: clearPushed removes only pushed paths", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.resetDirty();
    await sidecar.recordDirty("data/a/1/raw");
    await sidecar.recordDirty("data/b/2/raw");
    await sidecar.recordDirty("data/c/3/raw");

    await sidecar.clearPushed({
      dirtyPaths: ["data/a/1/raw", "data/b/2/raw"],
      bulkInvalidated: false,
    });

    const state = await sidecar.read();
    assertEquals(state.dirtyPaths, ["data/c/3/raw"]);
    assertEquals(state.bulkInvalidated, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: clearPushed bulk preserves concurrent dirty marks", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    // Start with bulkInvalidated=true (fresh install state)
    // Then simulate concurrent recordDirty during push
    await sidecar.recordDirty("data/a/1/raw");

    // Snapshot had bulkInvalidated=true, dirtyPaths=[]
    // (snapshot was taken before the concurrent recordDirty)
    await sidecar.clearPushed({
      dirtyPaths: [],
      bulkInvalidated: true,
    });

    const state = await sidecar.read();
    // Path survives because it wasn't in the pushed set
    assertEquals(state.dirtyPaths, ["data/a/1/raw"]);
    // bulkInvalidated NOT cleared because surviving paths exist
    assertEquals(state.bulkInvalidated, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: clearPushed bulk clears flag when no new paths", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.resetDirty();
    // No paths added — simulates clean bulk push with nothing concurrent
    await sidecar.recordDirty(undefined);

    await sidecar.clearPushed({
      dirtyPaths: [],
      bulkInvalidated: true,
    });

    const state = await sidecar.read();
    assertEquals(state.dirtyPaths, []);
    assertEquals(state.bulkInvalidated, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sidecar: clearPushed bulk with matching paths removes them", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const sidecar = new Sidecar(tempDir);
    await sidecar.resetDirty();
    await sidecar.recordDirty("data/a/1/raw");
    await sidecar.recordDirty("data/b/2/raw");

    await sidecar.clearPushed({
      dirtyPaths: ["data/a/1/raw", "data/b/2/raw"],
      bulkInvalidated: true,
    });

    const state = await sidecar.read();
    assertEquals(state.dirtyPaths, []);
    assertEquals(state.bulkInvalidated, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("createProvider includes createSyncService", () => {
  const provider = datastore.createProvider({
    connectionString: "postgres://user:pass@localhost:5432/swamp",
    ssl: "disable",
  });

  assertExists(provider.createSyncService);
});

Deno.test("resolveCachePath returns undefined", () => {
  const provider = datastore.createProvider({
    connectionString: "postgres://user:pass@localhost:5432/swamp",
    ssl: "disable",
  });

  assertEquals(provider.resolveCachePath!("/repo"), undefined);
});

Deno.test({
  name: "createSyncService returns sync service with all methods",
  sanitizeResources: false,
  fn: () => {
    const provider = datastore.createProvider({
      connectionString: "postgres://user:pass@localhost:5432/swamp",
      ssl: "disable",
    });

    const syncService = provider.createSyncService!("/repo", "/tmp/cache");
    assertExists(syncService.pullChanged);
    assertExists(syncService.pushChanged);
    assertExists(syncService.markDirty);
    assertExists(syncService.capabilities);
    assertExists(syncService.hydrateFile);

    const caps = syncService.capabilities!();
    assertEquals(caps.scopedSync, true);
    assertEquals(caps.lazyHydration, true);
  },
});

Deno.test("createSyncService rejects filesTable not ending in .files", () => {
  // deno-lint-ignore no-explicit-any
  const fakeSql = {} as any;
  assertThrows(
    () => createSyncService(fakeSql, "myschema.records", "/tmp/cache"),
    Error,
    'must end with ".files"',
  );
});

Deno.test({
  name: "createSyncService advertises twoPhaseSync capability",
  sanitizeResources: false,
  fn: () => {
    const provider = datastore.createProvider({
      connectionString: "postgres://user:pass@localhost:5432/swamp",
      ssl: "disable",
    });
    const syncService = provider.createSyncService!("/repo", "/tmp/cache");
    const caps = syncService.capabilities!();
    assertEquals(caps.twoPhaseSync, true);
  },
});

Deno.test({
  name: "createSyncService exposes preparePush and commitPush",
  sanitizeResources: false,
  fn: () => {
    const provider = datastore.createProvider({
      connectionString: "postgres://user:pass@localhost:5432/swamp",
      ssl: "disable",
    });
    const syncService = provider.createSyncService!("/repo", "/tmp/cache");
    // deno-lint-ignore no-explicit-any
    const svc = syncService as any;
    assertExists(svc.preparePush);
    assertExists(svc.commitPush);
    assertEquals(typeof svc.preparePush, "function");
    assertEquals(typeof svc.commitPush, "function");
  },
});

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

Deno.test("clearDirty drops exact marks from the sidecar without touching the database", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    // Any query would throw on this empty object.
    // deno-lint-ignore no-explicit-any
    const fakeSql = {} as any;
    const svc = createSyncService(fakeSql, "s.files", tempDir);
    await svc.markDirty({ relPath: "data/t/m/d" });
    await svc.markDirty({ relPath: "data/t/m/d/1/raw" });
    const cleared = svc.clearDirty!(["data/t/m/d/1/raw"]);
    const remarked = svc.markDirty({ relPath: "data/t/m/d/1/raw" });
    await Promise.all([cleared, remarked]);
    await svc.clearDirty!(["data/t/m/d"]);
    const state = await new Sidecar(tempDir).read();
    assertEquals(state.dirtyPaths, ["data/t/m/d/1/raw"]);
    assertEquals(state.bulkInvalidated, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("fetchContent rejects bad paths and an already aborted signal", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const down = () => Promise.reject(new Error("connection lost"));
    // deno-lint-ignore no-explicit-any
    const fakeSql = { unsafe: down } as any;
    const svc = createSyncService(fakeSql, "s.files", tempDir);
    for (const bad of ["data/../x", "/data/x", "", "C:/data/x"]) {
      await assertRejects(() => svc.fetchContent!(bad));
    }
    await assertRejects(() =>
      svc.fetchContent!("data/x", { signal: AbortSignal.abort() })
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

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

/**
 * A fake postgres.js `sql` for fetchContent: each query is a thenable with
 * `cancel`, answered by `answer` or left pending, and every query is recorded.
 */
function fakeFetchSql(answer: (query: string) => Promise<unknown[]> | null) {
  const queries: string[] = [];
  let cancelled = 0;
  const sql = {
    unsafe(query: string) {
      queries.push(query);
      const pending = answer(query) ?? new Promise<unknown[]>(() => {});
      return Object.assign(pending, {
        cancel: () => {
          cancelled++;
        },
      });
    },
  };
  // deno-lint-ignore no-explicit-any
  return { sql: sql as any, queries, cancelled: () => cancelled };
}

Deno.test("fetchContent reads one live row, copies its bytes, and runs no DDL", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const content = new Uint8Array([1, 2, 3]);
    const fake = fakeFetchSql(() => Promise.resolve([{ content }]));
    const svc = createSyncService(fake.sql, "s.files", tempDir);
    const bytes = await svc.fetchContent!("data/t/m/d/1/raw");
    assertEquals(bytes, new Uint8Array([1, 2, 3]));
    assertEquals(bytes === content, false);
    assertEquals(fake.queries.length, 1);
    assertEquals(fake.queries[0].includes("deleted_at IS NULL"), true);
    // Nothing was written to the cache.
    assertEquals([...Deno.readDirSync(tempDir)].length, 0);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("fetchContent reads no live row as a missing file", async () => {
  const fake = fakeFetchSql(() => Promise.resolve([]));
  const svc = createSyncService(fake.sql, "s.files", "/tmp/pg-cache");
  assertEquals(await svc.fetchContent!("data/t/m/d/1/raw"), null);
});

Deno.test("fetchContent rejects a failed query, never resolving null", async () => {
  const fake = fakeFetchSql(() =>
    Promise.reject(new Error('relation "s.files" does not exist'))
  );
  const svc = createSyncService(fake.sql, "s.files", "/tmp/pg-cache");
  await assertRejects(() => svc.fetchContent!("data/t/m/d/1/raw"));
});

Deno.test("fetchContent rejects and cancels the query when its signal aborts mid-read", async () => {
  const fake = fakeFetchSql(() => null);
  const svc = createSyncService(fake.sql, "s.files", "/tmp/pg-cache");
  const controller = new AbortController();
  const read = svc.fetchContent!("data/t/m/d/1/raw", {
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error("deadline")), 20);
  const started = Date.now();
  await assertRejects(() => read);
  // Promptly, not after a client timeout.
  assertEquals(Date.now() - started < 1_000, true);
  assertEquals(fake.cancelled(), 1);
});
