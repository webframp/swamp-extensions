import {
  assertEquals,
  assertExists,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { BlobClient } from "./rest_client.ts";
import { createSyncService, encodeBlobName } from "./sync.ts";
import { Sidecar } from "./sidecar.ts";
import {
  createMockAzureServer,
  type MockAzureServer,
} from "./_lib/mock_server.ts";

const CONTAINER = "swamp-datastore";
const PREFIX = "swamp";

async function withHarness(
  fn: (
    ctx: { client: BlobClient; cachePath: string; mock: MockAzureServer },
  ) => Promise<void>,
): Promise<void> {
  const mock = createMockAzureServer();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const rewritten =
      `http://localhost:${mock.port}${url.pathname}${url.search}`;
    return originalFetch(rewritten, input instanceof Request ? input : init);
  }) as typeof fetch;

  const client = BlobClient.fromAuth({
    mode: "sharedKey",
    accountName: "test",
    accountKey: "c3VwZXJzZWNyZXQ=",
    endpointSuffix: "core.windows.net",
  });
  const cachePath = await Deno.makeTempDir();
  try {
    await fn({ client, cachePath, mock });
  } finally {
    globalThis.fetch = originalFetch;
    await mock.server.shutdown();
    await Deno.remove(cachePath, { recursive: true });
  }
}

function sync(client: BlobClient, cachePath: string) {
  return createSyncService(client, CONTAINER, PREFIX, cachePath);
}

Deno.test("push then pull round-trips a file", async () => {
  await withHarness(async ({ client, cachePath }) => {
    const svc = sync(client, cachePath);
    const relPath = "data/model/instance/big.json";
    const content = new TextEncoder().encode("x".repeat(2000));

    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(`${cachePath}/${relPath}`, content);
    await svc.markDirty({ relPath });
    const pushed = await svc.pushChanged();
    assertEquals(pushed, 1);

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = sync(client, cachePath2);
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
  await withHarness(async ({ client, cachePath }) => {
    const svc = sync(client, cachePath);
    assertEquals(await svc.pushChanged(), 0);
  });
});

Deno.test("tombstone: deleting a local file and pushing removes it remotely, then pull deletes the local copy elsewhere", async () => {
  await withHarness(async ({ client, cachePath }) => {
    const svc = sync(client, cachePath);
    const relPath = "data/model/instance/gone.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("hi"),
    );
    await svc.markDirty();
    await svc.pushChanged();
    // The pushing client must also pull once to establish its own watermark —
    // tombstone detection is gated on lastPulledAt (see collectDiff).
    await svc.pullChanged();

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = sync(client, cachePath2);
      await svc2.pullChanged();
      assertExists(await Deno.stat(`${cachePath2}/${relPath}`));

      await Deno.remove(`${cachePath}/${relPath}`);
      await svc.markDirty();
      await svc.pushChanged();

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
  await withHarness(async ({ client, cachePath }) => {
    const relPath = "data/model/instance/two-phase.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("two-phase"),
    );

    const svc = sync(client, cachePath);
    await svc.markDirty({ relPath });
    const manifest = await svc.preparePush();
    const changes = await svc.commitPush(manifest);
    assertEquals(changes, 1);

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = sync(client, cachePath2);
      await svc2.pullChanged();
      const bytes = await Deno.readFile(`${cachePath2}/${relPath}`);
      assertEquals(new TextDecoder().decode(bytes), "two-phase");
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("scoped pull via context.models only fetches matching paths", async () => {
  await withHarness(async ({ client, cachePath }) => {
    const svc = sync(client, cachePath);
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
      const svc2 = sync(client, cachePath2);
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
  await withHarness(async ({ client, cachePath }) => {
    const svc = sync(client, cachePath);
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
      const svc2 = sync(client, cachePath2);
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
  await withHarness(({ client, cachePath }): Promise<void> => {
    const svc = sync(client, cachePath);
    assertEquals(svc.capabilities!(), {
      scopedSync: true,
      lazyHydration: true,
      twoPhaseSync: true,
    });
    return Promise.resolve();
  });
});

Deno.test("two files landing in the same shard bucket both survive the read-modify-write index update", async () => {
  await withHarness(async ({ client, cachePath }) => {
    // Brute-force two relPaths whose shard key (first byte of sha256) collides,
    // to actually exercise the shard's read-modify-write merge logic — proves
    // the second updateShard() doesn't clobber the first file's index entry.
    async function shardOf(relPath: string): Promise<string> {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(relPath),
      );
      return Array.from(new Uint8Array(digest).slice(0, 1))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    const pathA = "data/model/instance/candidate-0.json";
    let pathB = "";
    const shardA = await shardOf(pathA);
    for (let i = 1; i < 5000; i++) {
      const candidate = `data/model/instance/candidate-${i}.json`;
      if (await shardOf(candidate) === shardA) {
        pathB = candidate;
        break;
      }
    }
    if (!pathB) {
      // Extremely unlikely with 5000 candidates against 256 shards, but don't
      // fail the suite over a birthday-problem miss — fall back to two paths
      // and just assert both round-trip (weaker, but never flaky).
      pathB = "data/model/instance/candidate-fallback.json";
    }

    const svc = sync(client, cachePath);
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${pathA}`,
      new TextEncoder().encode("A"),
    );
    await Deno.writeFile(
      `${cachePath}/${pathB}`,
      new TextEncoder().encode("B"),
    );
    await svc.markDirty();
    const pushed = await svc.pushChanged();
    assertEquals(pushed, 2);

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = sync(client, cachePath2);
      const pulled = await svc2.pullChanged();
      assertEquals(pulled, 2);
      assertEquals(
        new TextDecoder().decode(await Deno.readFile(`${cachePath2}/${pathA}`)),
        "A",
      );
      assertEquals(
        new TextDecoder().decode(await Deno.readFile(`${cachePath2}/${pathB}`)),
        "B",
      );
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("metadataOnly pull skips downloading content bytes", async () => {
  await withHarness(async ({ client, cachePath }) => {
    const svc = sync(client, cachePath);
    const relPath = "data/model/instance/lazy-meta.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("content"),
    );
    await svc.markDirty({ relPath });
    await svc.pushChanged();

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = sync(client, cachePath2);
      const pulled = await svc2.pullChanged({ metadataOnly: true });
      // Nothing counted as "changed" — metadataOnly must not download bytes.
      assertEquals(pulled, 0);
      let contentWritten = true;
      try {
        await Deno.stat(`${cachePath2}/${relPath}`);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) contentWritten = false;
        else throw err;
      }
      assertEquals(contentWritten, false);

      // hydrateFile can still fetch it on demand afterward.
      const found = await svc2.hydrateFile!(relPath);
      assertEquals(found, true);
      const bytes = await Deno.readFile(`${cachePath2}/${relPath}`);
      assertEquals(new TextDecoder().decode(bytes), "content");
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("push then pull round-trips a %00-escaped data name", async () => {
  await withHarness(async ({ client, cachePath, mock }) => {
    const svc = sync(client, cachePath);
    // swamp stores "snapshot:Foo/Bar Baz" on disk with / and space escaped.
    const relPath = "data/model/instance/snapshot:Foo%002FBar%0020Baz.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("escaped"),
    );
    await svc.markDirty({ relPath });
    assertEquals(await svc.pushChanged(), 1);

    // The mock decodes the request path once, as Azure does. The blob name
    // must be the literal on-disk name, with no NUL byte from a raw "%00".
    const key = `/${CONTAINER}/${PREFIX}/${relPath}`;
    assertExists(mock.blobs.get(key));
    for (const name of mock.blobs.keys()) {
      assertEquals(name.includes("\u0000"), false);
    }

    const cachePath2 = await Deno.makeTempDir();
    try {
      const svc2 = sync(client, cachePath2);
      await svc2.pullChanged();
      const bytes = await Deno.readFile(`${cachePath2}/${relPath}`);
      assertEquals(new TextDecoder().decode(bytes), "escaped");
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("push then pull round-trips a name with ? # + & =", async () => {
  await withHarness(async ({ client, cachePath, mock }) => {
    const svc = sync(client, cachePath);
    const relPath = "data/model/instance/a?b#c+d&e=f.json";
    await Deno.mkdir(`${cachePath}/data/model/instance`, { recursive: true });
    await Deno.writeFile(
      `${cachePath}/${relPath}`,
      new TextEncoder().encode("odd"),
    );
    await svc.markDirty({ relPath });
    assertEquals(await svc.pushChanged(), 1);
    assertExists(mock.blobs.get(`/${CONTAINER}/${PREFIX}/${relPath}`));

    const cachePath2 = await Deno.makeTempDir();
    try {
      await sync(client, cachePath2).pullChanged();
      const bytes = await Deno.readFile(`${cachePath2}/${relPath}`);
      assertEquals(new TextDecoder().decode(bytes), "odd");
    } finally {
      await Deno.remove(cachePath2, { recursive: true });
    }
  });
});

Deno.test("encodeBlobName escapes % and unsafe characters", () => {
  assertEquals(encodeBlobName("a%002Fb%0020c"), "a%25002Fb%250020c");
  assertEquals(encodeBlobName("a b"), "a%20b");
  assertEquals(encodeBlobName("a?b#c"), "a%3Fb%23c");
  assertEquals(encodeBlobName("é"), "%C3%A9");
});

Deno.test("encodeBlobName preserves characters existing blob names use", () => {
  const preserved = "data/m/i/snap@1:a.b-c_d~e+(f),g;h=i!j$k&l'm*n[o]p.json";
  assertEquals(encodeBlobName(preserved), preserved);
});

Deno.test("concurrent first pushes to an empty store both succeed when the create race returns 409 BlobAlreadyExists", async () => {
  await withHarness(async ({ client }) => {
    const dirs = [await Deno.makeTempDir(), await Deno.makeTempDir()];
    try {
      const pushes = dirs.map(async (dir, i) => {
        const relPath = `data/model/instance/racer-${i}.json`;
        await Deno.mkdir(`${dir}/data/model/instance`, { recursive: true });
        await Deno.writeFile(
          `${dir}/${relPath}`,
          new TextEncoder().encode(`racer ${i}`),
        );
        const svc = sync(client, dir);
        await svc.markDirty({ relPath });
        return await svc.pushChanged();
      });
      assertEquals(await Promise.all(pushes), [1, 1]);
    } finally {
      for (const dir of dirs) await Deno.remove(dir, { recursive: true });
    }
  });
});

Deno.test("unscoped pull handles a datastore larger than the spread-argument limit", async () => {
  await withHarness(async ({ client, cachePath, mock }) => {
    // Tombstoned entries keep the pull from fetching content; the point is the
    // entry count, which must exceed V8's call-argument limit (~120k).
    const shard: Record<string, unknown> = {};
    for (let i = 0; i < 150_000; i++) {
      shard[`data/model/instance/${i}.json`] = {
        hash: "",
        size: 0,
        updatedAt: "2026-11-16T00:00:00.000Z",
        deletedAt: "2026-11-16T00:00:00.000Z",
      };
    }
    mock.blobs.set(`/${CONTAINER}/${PREFIX}/_index/00.json`, {
      content: new TextEncoder().encode(JSON.stringify(shard)),
      etag: '"0x1"',
      leaseState: "available",
      metadata: {},
    });

    const svc = sync(client, cachePath);
    // Previously threw RangeError: Maximum call stack size exceeded.
    const changes = await svc.pullChanged();
    // Every entry is a tombstone for a file that was never cached locally.
    assertEquals(changes, 0);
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
  await withHarness(async ({ client }) => {
    await assertClearDirtyKeepsPeerVersion((p) => sync(client, p));
  });
});

Deno.test("clearDirty keeps marks it was not given and a mark made after the call", async () => {
  await withHarness(async ({ client }) => {
    await assertClearDirtyKeepsOtherMarks((p) => sync(client, p));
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
  await withHarness(async ({ client }) => {
    await assertFetchContentContract((p) => sync(client, p));
  });
});

Deno.test("fetchContent rejects, never null, when the index lists a file whose blob is gone", async () => {
  await withHarness(async ({ client, cachePath, mock }) => {
    const svc = sync(client, cachePath);
    const rel = "data/t/m/d/1/raw";
    await writeRel(cachePath, rel, "bytes");
    await svc.markDirty({ relPath: rel });
    assertEquals(await svc.pushChanged(), 1);
    mock.blobs.delete(`/${CONTAINER}/${PREFIX}/${rel}`);
    await assertRejects(() => svc.fetchContent!(rel));
  });
});

Deno.test("a refused push restored through fetchContent and cleared by clearDirty keeps the peer's version", async () => {
  await withHarness(async ({ client }) => {
    await assertRefusedPushRestore((p) => sync(client, p));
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
  await withHarness(async ({ client }) => {
    await assertMarksDuringPushSurvive((p) => sync(client, p));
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
  await withHarness(async ({ client }) => {
    await assertFullWalkDeletesOnlyWhatItSaw((p) => sync(client, p));
  });
});

Deno.test("fetchContent rejects a blob that does not match its index entry", async () => {
  await withHarness(async ({ client, cachePath, mock }) => {
    const svc = sync(client, cachePath);
    const rel = "data/t/m/d/1/raw";
    await writeRel(cachePath, rel, "committed");
    await svc.markDirty({ relPath: rel });
    assertEquals(await svc.pushChanged(), 1);
    // As a push in flight leaves it: the blob rewritten, the shard not yet.
    mock.blobs.get(`/${CONTAINER}/${PREFIX}/${rel}`)!.content =
      new TextEncoder()
        .encode("in flight");
    await assertRejects(() => svc.fetchContent!(rel));
  });
});

Deno.test("fetchContent rejects when its signal aborts mid-read", async () => {
  const stalled: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal!.reason),
      );
    });
  const client = BlobClient.fromAuth({
    mode: "sharedKey",
    accountName: "test",
    accountKey: "c3VwZXJzZWNyZXQ=",
    endpointSuffix: "core.windows.net",
  }, stalled);
  const cachePath = await Deno.makeTempDir();
  try {
    const controller = new AbortController();
    const read = sync(client, cachePath).fetchContent!("data/t/m/d/1/raw", {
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
