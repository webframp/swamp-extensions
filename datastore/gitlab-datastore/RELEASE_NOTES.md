## 2026.12.23.1

**Fixed:** A held lock always read as free. The extension read locks with
`GET …/state/:name/lock`, a route GitLab does not have, and took the resulting
404 to mean "not locked". This broke three things:

- Stale-lock recovery never ran. A process that died holding a lock made every
  later command fail with `Lock timeout after 30000ms` until someone unlocked
  the state in GitLab by hand. A lock older than `staleLockThresholdMs` (60s by
  default) is now released and taken over, as documented.
- `swamp datastore lock status` reported no lock while one was held.
- `swamp datastore lock release --force` returned false and released nothing.

**Changed:** Lock contention now reads the holder from the 409 that GitLab
returns when `POST /lock` is refused. `lock status` and `lock release --force`
probe with `POST /lock` under a throwaway lock ID. When the lock is free, the
probe holds it for one round trip and releases it at once.

**Changed:** `lock status` shows the GitLab username of the token that holds the
lock, not `user@host`, because GitLab stores only the lock ID, the username and
the creation time. Machines that share a token show the same name. Hostname
and pid show as unknown.

**Changed:** The `GitLab getLockInfo` span is gone. Lock reads appear as
`GitLab lock` and `GitLab unlock` spans.

**Upgrade note:** No configuration or data changes. Pull the new version on
every machine that shares the datastore so all of them recover stale locks.
