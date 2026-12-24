## 2026.12.23.1

**Fixed:** A held lock always read as free. The extension read locks with
`GET …/state/:name/lock`, a route GitLab does not have, and took the resulting
404 to mean "not locked". This broke three things:

- Stale-lock recovery never ran. A process that died holding a lock made every
  later command fail with `Lock timeout after 30000ms` until someone unlocked
  the state in GitLab by hand. A lock older than 60 seconds is now released and
  taken over by the next waiting process.
- `swamp datastore lock status` reported no lock while one was held.
- `swamp datastore lock release --force` returned false and released nothing.

**Changed:** A lock held for more than 60 seconds by a process that is still
running can now be taken by a waiting process, and both then write. Before
this release that never happened, only because stale-lock recovery never ran.
The heartbeat does not refresh the lock in GitLab, and the 60-second threshold
cannot be configured, so keep operations that take the lock under 60 seconds.

**Changed:** A lock's age is measured on GitLab's clock (its creation time
against the `Date` of GitLab's response), so clock skew between machines can
neither steal a fresh lock nor keep a dead one.

**Changed:** `lock status` shows the GitLab username of the token that holds the
lock, not `user@host`, because GitLab stores only the lock ID, the username and
the creation time. Machines that share a token show the same name. Hostname
and pid show as unknown.

**Changed:** `lock status` reads the holder with `POST /lock` under a throwaway
lock ID, which it releases at once when the lock is free. It therefore needs
permission to lock Terraform state; a read-only token gets 403.
`lock release --force` unlocks by lock ID without probing.

**Changed:** A 5xx from `POST /lock` is retried until the lock wait times out,
instead of failing the command. An unlock answered with 404 (project not found)
now fails instead of counting as released.

**Changed:** The `GitLab getLockInfo` span is gone. Lock reads appear as
`GitLab lock` and `GitLab unlock` spans, and 5xx retries as `retry` events
with `retry.reason` `server_error`.

**Upgrade note:** No configuration or data changes. Pull the new version on
every machine that shares the datastore so all of them recover stale locks.
