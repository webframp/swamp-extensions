## 2026.12.10.1

**Fixed:** The sync service had no `clearDirty` method, so swamp could not drop
the dirty marks a refused push left behind. A refused push happens when another
run holds the lock or a precondition fails. Swamp then undoes that push's local
writes, but the marks stayed, and a later push could send those paths over the
version the other run wrote, deleting or overwriting it (swamp-club#4091). Swamp
also logged a warning that this datastore "cannot clear the dirty marks".
Reported by @NeilHanlon in #590.

**Added:** `clearDirty(relPaths)` on the sync service. It drops only the marks
whose paths match the given ones exactly. Marks on parent or child paths, a bulk
(full-walk) mark, and an overflowed mark set are kept, and a mark recorded after
the call is never dropped. It changes local sync state only and sends nothing
to Azure Blob Storage.

**Upgrade note:** No configuration change. Pull this version, and swamp's
refused-push cleanup uses the new method automatically.
