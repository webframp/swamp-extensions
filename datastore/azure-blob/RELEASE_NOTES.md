## 2026.12.10.1

**Fixed:** A full-walk push deleted every remote file under `config/` and
`auto-definitions/` that predated the cache's last pull. A full walk runs after
a bulk mark, an overflowed mark set, or on a fresh cache. It never read those
two directories locally, so it took their files for local deletes. With managed
config this removed definitions from the datastore. Both directories are now
walked, and a full walk no longer deletes anything outside the directories it
read, such as a namespace's files. The same walk never uploaded those
directories either, so managed-config edits, which swamp pushes with a bulk
mark, did not reach the datastore. They now do.

**Fixed:** After a refused push, a later push could delete or overwrite the
version another run wrote (swamp-club#4091). A push is refused when another run
holds the lock or a precondition fails. Swamp then undoes the push's local
writes, restores the remote's copy, and drops the dirty marks the push left.
This datastore offered neither method that cleanup needs, so the marks stayed
and the next push sent those paths over the other run's version. Reported by
@NeilHanlon in #590.

**Fixed:** A change could go unpushed when its path was marked again while a
push was under way, for example a file rewritten between `preparePush` and
`commitPush`, or when a bulk mark was made during a push. Marks made after a
push takes its snapshot now outlive that push. Sync services opened on the same
cache in one process now share one queue for sync-state updates, so they no
longer lose each other's marks.

**Added:** `clearDirty(relPaths)` on the sync service. It drops only the marks
whose paths match the given ones exactly. Marks on parent or child paths, a bulk
mark and an overflowed mark set are kept, and a mark this process records after
the call is never dropped. It changes local sync state only.

**Added:** `fetchContent(relPath)` on the sync service. It returns a file's
bytes as Azure Blob Storage holds them, or `null` when the file is missing or
deleted (a missing container also reads as `null`, not as an error), and writes
nothing to the local cache. It checks the bytes against the stored hash and
rejects a mismatch, such as a push still in flight. Any other failure rejects,
as does an absolute path or one with a `..` segment. It writes nothing remotely,
honours the caller's abort signal, and emits a `azure-blob-datastore
fetchContent` span.

**Changed:** With `fetchContent` available, swamp also uses it for this
datastore to compare local copies and run records with the remote, to check that
the remote is reachable before comparing, to confirm that versions a timed-out
push sent were published, to refresh token records under `swamp serve`, and to
check for v2 data when setting up v3.

**Upgrade note:** No configuration change. The local sync-state file gains
optional mark counters; a file written by an earlier version still loads. The
next full walk uploads every local file under `config/` or `auto-definitions/`
whose content differs from the remote's copy, including files the remote lacks
or has deleted. Pull first if this cache's copies may be older than the
datastore's.
