import {
  assertEquals,
  assertExists,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { DynamoDBClient } from "npm:@aws-sdk/client-dynamodb@3.1179.0";
import { DynamoDBDocumentClient } from "npm:@aws-sdk/lib-dynamodb@3.1179.0";
import { createSyncService } from "./sync.ts";
import { Sidecar } from "./sidecar.ts";
import { FakeDynamoTable, installFakeDynamo } from "./_lib/fake_dynamo.ts";

const TABLE_NAME = "swamp-test-table";
const MAX_CHUNK_BYTES = 64; // tiny, so multi-chunk behavior is exercised cheaply

async function withHarness(
  fn: (
    ctx: {
      doc: DynamoDBDocumentClient;
      cachePath: string;
      table: FakeDynamoTable;
    },
  ) => Promise<void>,
): Promise<void> {
  const table = new FakeDynamoTable();
  const restore = installFakeDynamo(
    DynamoDBDocumentClient,
    DynamoDBClient,
    table,
  );
  const cachePath = await Deno.makeTempDir();
  try {
    const client = new DynamoDBClient({ region: "us-east-1" });
    const doc = DynamoDBDocumentClient.from(client);
    await fn({ doc, cachePath, table });
  } finally {
    restore();
    await Deno.remove(cachePath, { recursive: true });
  }
}

function sync(doc: DynamoDBDocumentClient, cachePath: string) {
  return createSyncService(
    doc,
    TABLE_NAME,
    cachePath,
    MAX_CHUNK_BYTES,
    () => Promise.resolve(),
  );
}

Deno.test("push then pull round-trips a file larger than one chunk", async () => {
  await withHarness(async ({ doc, cachePath }) => {
    const svc = sync(doc, cachePath);
    const relPath = "data/model/instance/big.json";
    const content = new TextEncoder().encode("x".repeat(200)); // > MAX_CHUNK_BYTES

    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(`${cachePath}/${relPath}`, content);
    await svc.markDirty({ relPath });
    const pushed = await svc.pushChanged();
    assertEquals(pushed, 1);

    // Simulate a second checkout pulling into an empty cache.
    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = createSyncService(
        doc,
        TABLE_NAME,
        cachePath2,
        MAX_CHUNK_BYTES,
        () => Promise.resolve(),
      );
      const pulled = await svc2.pullChanged();
      assertEquals(pulled, 1);
      const roundTripped = await Deno.readFile(`${cachePath2}/${relPath}`);
      assertEquals(roundTripped, content);
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("pushChanged is a no-op when nothing is dirty", async () => {
  await withHarness(async ({ doc, cachePath }) => {
    const svc = sync(doc, cachePath);
    assertEquals(await svc.pushChanged(), 0);
  });
});

Deno.test("tombstone: deleting a local file and pushing removes it remotely, then pull deletes the local copy elsewhere", async () => {
  await withHarness(async ({ doc, cachePath }) => {
    const svc = sync(doc, cachePath);
    const relPath = "data/model/instance/gone.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("hi"),
    );
    await svc.markDirty();
    await svc.pushChanged();
    // The pushing client must also pull once, to establish its own watermark —
    // tombstone detection is gated on lastPulledAt (see collectDiff), so a client
    // that has never pulled can't safely infer "this path used to exist remotely."
    await svc.pullChanged();

    // Second client pulls it down first, establishing a watermark.
    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = createSyncService(
        doc,
        TABLE_NAME,
        cachePath2,
        MAX_CHUNK_BYTES,
        () => Promise.resolve(),
      );
      await svc2.pullChanged();
      assertExists(await Deno.stat(`${cachePath2}/${relPath}`));

      // Original client deletes the file locally and pushes a bulk-invalidated diff.
      await Deno.remove(`${cachePath}/${relPath}`);
      await svc.markDirty();
      await svc.pushChanged();

      // Second client's next pull must remove its local copy.
      await svc2.pullChanged();
      let removed = false;
      try {
        await Deno.stat(`${cachePath2}/${relPath}`);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) removed = true;
        else throw err;
      }
      assertEquals(removed, true);
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("preparePush/commitPush two-phase produces the same result as pushChanged", async () => {
  await withHarness(async ({ doc, cachePath }) => {
    const relPath = "data/model/instance/two-phase.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("two-phase"),
    );

    const svc = sync(doc, cachePath);
    await svc.markDirty({ relPath });
    const manifest = await svc.preparePush();
    const changes = await svc.commitPush(manifest);
    assertEquals(changes, 1);

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = createSyncService(
        doc,
        TABLE_NAME,
        cachePath2,
        MAX_CHUNK_BYTES,
        () => Promise.resolve(),
      );
      await svc2.pullChanged();
      const bytes = await Deno.readFile(`${cachePath2}/${relPath}`);
      assertEquals(new TextDecoder().decode(bytes), "two-phase");
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("scoped pull via context.models only fetches matching paths", async () => {
  await withHarness(async ({ doc, cachePath }) => {
    const svc = sync(doc, cachePath);
    await Deno.mkdir(`${cachePath}/data/widget/a`, { recursive: true });
    await Deno.mkdir(`${cachePath}/data/widget/b`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/data/widget/a/state.json`,
      new TextEncoder().encode("a"),
    );
    await Deno.writeFile(
      `${cachePath}/data/widget/b/state.json`,
      new TextEncoder().encode("b"),
    );
    await svc.markDirty();
    await svc.pushChanged();

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = createSyncService(
        doc,
        TABLE_NAME,
        cachePath2,
        MAX_CHUNK_BYTES,
        () => Promise.resolve(),
      );
      await svc2.pullChanged({
        context: { models: [{ modelType: "widget", modelId: "a" }] },
      });
      assertExists(await Deno.stat(`${cachePath2}/data/widget/a/state.json`));
      let missingB = false;
      try {
        await Deno.stat(`${cachePath2}/data/widget/b/state.json`);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) missingB = true;
        else throw err;
      }
      assertEquals(missingB, true);
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("hydrateFile fetches a single path on demand", async () => {
  await withHarness(async ({ doc, cachePath }) => {
    const svc = sync(doc, cachePath);
    const relPath = "data/model/instance/lazy.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("lazy"),
    );
    await svc.markDirty({ relPath });
    await svc.pushChanged();

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = createSyncService(
        doc,
        TABLE_NAME,
        cachePath2,
        MAX_CHUNK_BYTES,
        () => Promise.resolve(),
      );
      const found = await svc2.hydrateFile!(relPath);
      assertEquals(found, true);
      const bytes = await Deno.readFile(`${cachePath2}/${relPath}`);
      assertEquals(new TextDecoder().decode(bytes), "lazy");
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("capabilities reports scoped sync, lazy hydration, and two-phase sync", async () => {
  await withHarness(({ doc, cachePath }): Promise<void> => {
    const svc = sync(doc, cachePath);
    assertEquals(svc.capabilities!(), {
      scopedSync: true,
      lazyHydration: true,
      twoPhaseSync: true,
    });
    return Promise.resolve();
  });
});

Deno.test("overwriting a file with fewer chunks cleans up the stale trailing chunks", async () => {
  await withHarness(async ({ doc, cachePath, table }) => {
    const svc = sync(doc, cachePath);
    const relPath = "data/model/instance/shrink.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });

    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("x".repeat(200)),
    );
    await svc.markDirty({ relPath });
    await svc.pushChanged();
    const chunkCountBefore = [...table.items.keys()].filter((k) =>
      k.startsWith(`FILE#${relPath} CHUNK#`)
    ).length;
    assertEquals(chunkCountBefore > 1, true);

    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("short"),
    );
    await svc.markDirty({ relPath });
    await svc.pushChanged();
    const chunkCountAfter = [...table.items.keys()].filter((k) =>
      k.startsWith(`FILE#${relPath} CHUNK#`)
    ).length;
    assertEquals(chunkCountAfter, 1);
  });
});

Deno.test("pull/push round-trip survives real multi-page Query pagination (GSI listing and chunk fetch)", async () => {
  await withHarness(async ({ doc, cachePath, table }) => {
    const svc = sync(doc, cachePath);
    // 5 files, each split into several chunks at MAX_CHUNK_BYTES=64 — forces
    // both queryAllFileMeta's GSI listing and fetchChunks' per-file chunk
    // query to paginate across multiple pages when queryPageSize is tiny.
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    const contents: Record<string, string> = {};
    for (let i = 0; i < 5; i++) {
      const relPath = `data/model/instance/page-${i}.json`;
      const content = `${i}-`.repeat(50); // > MAX_CHUNK_BYTES, multiple chunks
      contents[relPath] = content;
      await Deno.writeFile(
        `${cachePath}/${relPath}`,
        new TextEncoder().encode(content),
      );
    }
    await svc.markDirty();
    const pushed = await svc.pushChanged();
    assertEquals(pushed, 5);

    table.queryPageSize = 1; // force every query() call to paginate

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = createSyncService(
        doc,
        TABLE_NAME,
        cachePath2,
        MAX_CHUNK_BYTES,
        () => Promise.resolve(),
      );
      const pulled = await svc2.pullChanged();
      assertEquals(pulled, 5);
      for (const [relPath, expected] of Object.entries(contents)) {
        const bytes = await Deno.readFile(`${cachePath2}/${relPath}`);
        assertEquals(new TextDecoder().decode(bytes), expected);
      }
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("pushing a dirty file does not tombstone a sibling whose name is a string-prefix match", async () => {
  await withHarness(async ({ doc, cachePath }) => {
    const svc = sync(doc, cachePath);
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/data/model/instance/report.json`,
      new TextEncoder().encode("report"),
    );
    await Deno.writeFile(
      `${cachePath}/data/model/instance/report.json.bak`,
      new TextEncoder().encode("backup"),
    );
    await svc.markDirty();
    await svc.pushChanged();
    await svc.pullChanged(); // establish this client's own watermark

    // Now mark ONLY report.json dirty (not the .bak sibling) and push again —
    // a begins_with-based lookup for "report.json" would also match
    // "report.json.bak" and could incorrectly tombstone it as "remote-only".
    await svc.markDirty({ relPath: "data/model/instance/report.json" });
    await svc.pushChanged();

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = createSyncService(
        doc,
        TABLE_NAME,
        cachePath2,
        MAX_CHUNK_BYTES,
        () => Promise.resolve(),
      );
      await svc2.pullChanged();
      assertExists(
        await Deno.stat(`${cachePath2}/data/model/instance/report.json`),
      );
      assertExists(
        await Deno.stat(`${cachePath2}/data/model/instance/report.json.bak`),
      );
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("pull rejects a file whose reassembled content hash doesn't match its metadata", async () => {
  await withHarness(async ({ doc, cachePath, table }) => {
    const svc = sync(doc, cachePath);
    const relPath = "data/model/instance/tampered.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("original"),
    );
    await svc.markDirty({ relPath });
    await svc.pushChanged();

    // Simulate a stale/corrupted chunk: overwrite chunk 0's content directly
    // without updating META's hash, mimicking a partially-applied write.
    // After push, chunks are stored under version 1 (incremented from 0).
    const chunkKey = `FILE#${relPath} CHUNK#v1#0000000`;
    const chunk = table.items.get(chunkKey);
    assertExists(chunk);
    table.items.set(chunkKey, {
      ...chunk,
      content: new TextEncoder().encode("corrupted"),
    });

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = createSyncService(
        doc,
        TABLE_NAME,
        cachePath2,
        MAX_CHUNK_BYTES,
        () => Promise.resolve(),
      );
      await assertRejects(
        () => svc2.pullChanged(),
        Error,
        "does not match expected",
      );
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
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

Deno.test("clearDirty drops a refused push's marks, so the next push keeps the peer's version", async () => {
  await withHarness(async ({ doc }) => {
    await assertClearDirtyKeepsPeerVersion((p) => sync(doc, p));
  });
});

Deno.test("clearDirty keeps marks it was not given and a mark made after the call", async () => {
  await withHarness(async ({ doc }) => {
    await assertClearDirtyKeepsOtherMarks((p) => sync(doc, p));
  });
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

Deno.test("fetchContent returns the remote's bytes and null for missing or deleted files, and writes nothing locally", async () => {
  await withHarness(async ({ doc }) => {
    await assertFetchContentContract((p) => sync(doc, p));
  });
});

Deno.test("fetchContent rejects, never null, when the remote cannot be read", async () => {
  await withHarness(async ({ doc, cachePath, table }) => {
    const svc = sync(doc, cachePath);
    table.tableStatus = "MISSING";
    await assertRejects(() => svc.fetchContent!("data/t/m/d/1/raw"));
  });
});

Deno.test("a refused push restored through fetchContent and cleared by clearDirty keeps the peer's version", async () => {
  await withHarness(async ({ doc }) => {
    await assertRefusedPushRestore((p) => sync(doc, p));
  });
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

Deno.test("marks made while a push is under way outlive it", async () => {
  await withHarness(async ({ doc }) => {
    await assertMarksDuringPushSurvive((p) => sync(doc, p));
  });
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

Deno.test("a full walk deletes only what this cache's last pull saw, config included", async () => {
  await withHarness(async ({ doc }) => {
    await assertFullWalkDeletesOnlyWhatItSaw((p) => sync(doc, p));
  });
});

Deno.test("fetchContent rejects when its signal aborts mid-read", async () => {
  // Answers nothing until aborted, as a stalled DynamoDB call would.
  const stalled = {
    send: (_command: unknown, options?: { abortSignal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener(
          "abort",
          () => reject(options.abortSignal!.reason),
        );
      }),
  } as unknown as DynamoDBDocumentClient;
  const cachePath = await Deno.makeTempDir();
  try {
    const controller = new AbortController();
    const read = sync(stalled, cachePath).fetchContent!("data/t/m/d/1/raw", {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error("deadline")), 20);
    const started = Date.now();
    await assertRejects(() => read);
    // Promptly, not after a client timeout.
    assertEquals(Date.now() - started < 1_000, true);
  } finally {
    await Deno.remove(cachePath, { recursive: true });
  }
});
