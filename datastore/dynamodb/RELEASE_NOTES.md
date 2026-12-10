## 2026.12.10.1

**Fixed:** After a refused push, a later push could delete or overwrite the
version another run wrote (swamp-club#4091). A push is refused when another run
holds the lock or a precondition fails. Swamp then undoes the push's local
writes, restores the remote's copy, and drops the dirty marks the push left.
This datastore offered neither of the two methods that cleanup needs, so the
marks stayed and the next push sent those paths over the other run's version.
Reported by @NeilHanlon in #590.

**Fixed:** A change could go unpushed when its path was marked again while a
push was under way, for example a file rewritten between `preparePush` and
`commitPush`. A bulk (full-walk) mark made during a push was lost the same way.
The finished push cleared marks it had not sent, so the change stayed local
until something marked the path again. Marks made after a push takes its
snapshot now outlive that push.

**Added:** `clearDirty(relPaths)` on the sync service. It drops only the marks
whose paths match the given ones exactly. Marks on parent or child paths, a bulk
mark and an overflowed mark set are kept, and a mark recorded after the call is
never dropped. It changes local sync state only.

**Added:** `fetchContent(relPath)` on the sync service. It returns a file's
bytes as DynamoDB holds them, read with strong consistency, or `null` when the
file is missing or deleted, and writes nothing to the local cache. Any other
failure rejects, as does an absolute path or one with a `..` segment. It honours
the caller's abort signal and emits a `dynamodb-datastore fetchContent` span.

**Changed:** With `fetchContent` available, swamp also uses it for this
datastore to compare local copies and run records with the remote, to check that
the remote is reachable before comparing, and to confirm that versions a
timed-out push sent were published.

**Upgrade note:** No configuration change. The local sync-state file gains
optional mark counters; a file written by an earlier version still loads.
