// ABOUTME: Local-only sync-state sidecar for per-path dirty tracking.
// ABOUTME: Tracks pending local changes until pushed; DB holds team-global watermark.

const SIDECAR_FILENAME = ".datastore-sync-state.json";
const SCHEMA_VERSION = 1;

// DynamoDB's BatchGetItem fetches up to 100 keys per request, making 1000
// dirty paths cost only 10 batch round-trips — each executed in parallel at
// the DynamoDB layer. Other datastores (postgres, valkey, azure-blob) use a
// cap of 200 because their per-path query cost is higher. The elevated cap
// here is intentional: it delays the expensive full-walk fallback while
// remaining well within DynamoDB's batch-get efficiency window.
const DIRTY_PATHS_CAP = 1000;

export interface SidecarState {
  version: number;
  dirtyPaths: string[];
  /** Counts marks; a mark's sequence says when it was last made. */
  markSeq: number;
  pathSeq: Record<string, number>;
  bulkSeq: number;
  bulkInvalidated: boolean;
  lastPulledAt: string | null;
  lastPulledSeq: number;
  lazyPullActive: boolean;
}

function emptyState(): SidecarState {
  return {
    version: SCHEMA_VERSION,
    dirtyPaths: [],
    markSeq: 0,
    pathSeq: {},
    bulkSeq: 0,
    bulkInvalidated: false,
    lastPulledAt: null,
    lastPulledSeq: 0,
    lazyPullActive: false,
  };
}

function sidecarPath(cachePath: string): string {
  return `${cachePath}/${SIDECAR_FILENAME}`;
}

function isTraversal(p: string): boolean {
  return p.split("/").some((s) => s === "..");
}

function seqOf(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function pathSeqOf(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [p, seq] of Object.entries(value)) out[p] = seqOf(seq);
  return out;
}

async function readState(cachePath: string): Promise<SidecarState> {
  let raw: string;
  try {
    raw = await Deno.readTextFile(sidecarPath(cachePath));
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      return { ...emptyState(), bulkInvalidated: true };
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...emptyState(), bulkInvalidated: true };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { ...emptyState(), bulkInvalidated: true };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== SCHEMA_VERSION) {
    return { ...emptyState(), bulkInvalidated: true };
  }
  return {
    version: SCHEMA_VERSION,
    dirtyPaths: Array.isArray(obj.dirtyPaths)
      ? (obj.dirtyPaths as unknown[]).filter(
        (x) => typeof x === "string" && !isTraversal(x as string),
      ) as string[]
      : [],
    markSeq: seqOf(obj.markSeq),
    pathSeq: pathSeqOf(obj.pathSeq),
    bulkSeq: seqOf(obj.bulkSeq),
    bulkInvalidated: obj.bulkInvalidated === true,
    lastPulledAt: typeof obj.lastPulledAt === "string"
      ? obj.lastPulledAt
      : null,
    lastPulledSeq: typeof obj.lastPulledSeq === "number"
      ? obj.lastPulledSeq
      : 0,
    lazyPullActive: obj.lazyPullActive === true,
  };
}

async function writeState(
  cachePath: string,
  state: SidecarState,
): Promise<void> {
  await Deno.mkdir(cachePath, { recursive: true });
  const path = sidecarPath(cachePath);
  const tmp = `${path}.tmp.${Deno.pid}.${crypto.randomUUID()}`;
  await Deno.writeTextFile(tmp, JSON.stringify(state));
  await Deno.rename(tmp, path);
}

// One update chain per cache directory, shared by every Sidecar on it: core
// opens several sync services on one cache in a process, and each update is
// a read-modify-write of the same state file.
const chains = new Map<string, Promise<unknown>>();

/**
 * Serialized sidecar for sync state mutations.
 * Concurrent calls within one process are serialized via a Promise chain.
 * Cross-process serialization is the distributed lock's job.
 */
export class Sidecar {
  constructor(private readonly cachePath: string) {}

  read(): Promise<SidecarState> {
    return readState(this.cachePath);
  }

  update(
    mutator: (state: SidecarState) => SidecarState | void,
  ): Promise<SidecarState> {
    const prev = chains.get(this.cachePath) ?? Promise.resolve();
    const next = prev.then(async () => {
      const current = await readState(this.cachePath);
      const result = mutator(current) ?? current;
      await writeState(this.cachePath, result);
      return result;
    });
    const tail = next.catch(() => undefined);
    chains.set(this.cachePath, tail);
    tail.then(() => {
      if (chains.get(this.cachePath) === tail) chains.delete(this.cachePath);
    });
    return next;
  }

  recordDirty(relPath: string | undefined): Promise<SidecarState> {
    return this.update((state) => {
      if (relPath === undefined) {
        state.bulkSeq = ++state.markSeq;
        state.bulkInvalidated = true;
      } else if (!isTraversal(relPath)) {
        // A path marked again gets a new sequence, so a push already under
        // way when the mark was made does not clear it.
        const seq = ++state.markSeq;
        if (state.dirtyPaths.includes(relPath)) {
          state.pathSeq[relPath] = seq;
        } else if (state.dirtyPaths.length >= DIRTY_PATHS_CAP) {
          state.bulkSeq = seq;
          state.bulkInvalidated = true;
        } else {
          state.dirtyPaths.push(relPath);
          state.pathSeq[relPath] = seq;
        }
      }
    });
  }

  /** Drops every mark, the bulk mark included. */
  resetDirty(): Promise<SidecarState> {
    return this.update((state) => {
      state.dirtyPaths = [];
      state.pathSeq = {};
      state.bulkInvalidated = false;
    });
  }

  /**
   * Drops the marks whose keys equal `relPaths` exactly, for changes swamp
   * undid after a refused push. A parent's or child's mark, a bulk mark and
   * an overflowed path set are kept. Queued behind earlier mutations, so a
   * mark recorded after the call survives.
   */
  clearPaths(relPaths: readonly string[]): Promise<SidecarState> {
    return this.update((state) => {
      const cleared = new Set(relPaths);
      state.dirtyPaths = state.dirtyPaths.filter((p) => !cleared.has(p));
      for (const p of cleared) delete state.pathSeq[p];
    });
  }

  /**
   * Drops the marks a finished push sent: each path in its snapshot not marked
   * again after `markSeq`, and the bulk mark when none was made after it. A
   * snapshot without `markSeq` counts every mark so far as sent, and keeps
   * the bulk mark while any path mark remains.
   */
  clearPushed(pushed: {
    dirtyPaths: string[];
    bulkInvalidated: boolean;
    markSeq?: number;
  }): Promise<SidecarState> {
    return this.update((state) => {
      // A state file reset since the snapshot (missing, corrupt or another
      // version) restarts the counter, so its marks cannot be compared.
      if (pushed.markSeq !== undefined && state.markSeq < pushed.markSeq) {
        return;
      }
      const upTo = pushed.markSeq ?? state.markSeq;
      const pushedSet = new Set(pushed.dirtyPaths);
      state.dirtyPaths = state.dirtyPaths.filter((p) => {
        if (!pushedSet.has(p) || (state.pathSeq[p] ?? 0) > upTo) return true;
        delete state.pathSeq[p];
        return false;
      });
      // A path marked after the snapshot keeps its own mark, so with a
      // sequence the bulk mark can go even while such marks remain.
      if (
        pushed.bulkInvalidated && state.bulkSeq <= upTo &&
        (pushed.markSeq !== undefined || state.dirtyPaths.length === 0)
      ) {
        state.bulkInvalidated = false;
      }
    });
  }

  setLastPulledAt(iso: string): Promise<SidecarState> {
    return this.update((state) => {
      state.lastPulledAt = iso;
    });
  }

  setLazyPullActive(active: boolean): Promise<SidecarState> {
    return this.update((state) => {
      state.lazyPullActive = active;
    });
  }

  setLastPulledSeq(seq: number): Promise<SidecarState> {
    return this.update((state) => {
      state.lastPulledSeq = seq;
    });
  }
}
