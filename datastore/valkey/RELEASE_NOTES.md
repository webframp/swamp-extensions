## 2026.12.10.1

**Fixed:** A full-walk push deleted every remote file under `config/` and
`auto-definitions/`. A full walk runs after a bulk mark, an overflowed mark set,
or on a fresh cache. It never read those two directories locally, so it took
their files for local deletes. With managed config this removed definitions from
the datastore. Both directories are now walked, and a full walk no longer
deletes anything outside the directories it read, such as a namespace's files.

**Fixed:** A full-walk push also deleted every remote file the local cache did
not hold, with no regard for whether the cache had ever pulled. A fresh checkout
that pushed before pulling could empty the datastore, a lazily hydrated cache
deleted everything it had not downloaded, and a file a peer wrote after this
cache's last pull was deleted too. A full walk now deletes a remote file only
when the cache's last full pull saw it.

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
mark and an overflowed mark set are kept, and a mark recorded after the call is
never dropped. It changes local sync state only.

**Added:** `fetchContent(relPath)` on the sync service. It returns a file's
bytes as Valkey holds them, or `null` when the file is missing or deleted, and
writes nothing to the local cache. It checks the bytes against the stored hash
and rejects a mismatch, such as a push still in flight. Any other failure
rejects, as does an absolute path or one with a `..` segment. It never creates
tables, honours the caller's abort signal, and emits a `valkey-datastore
fetchContent` span.

**Changed:** With `fetchContent` available, swamp also uses it for this
datastore to compare local copies and run records with the remote, to check that
the remote is reachable before comparing, and to confirm that versions a
timed-out push sent were published.

**Changed:** A full-walk push from a cache that has not pulled no longer deletes
remote files. Pull first if you meant to delete files by removing them locally.

**Upgrade note:** No configuration change. The local sync-state file gains
optional mark counters; a file written by an earlier version still loads. The
next full walk pushes any local files under `config/` or `auto-definitions/`
that the remote lacks.
