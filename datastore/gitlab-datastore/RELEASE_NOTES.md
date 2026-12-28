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
running can now be taken by a waiting process, and both then write; swamp also
treats such a run as abandoned when another command settles its records. Before
this release that never happened, only because stale-lock recovery never ran.
The heartbeat does not refresh the lock in GitLab, and the 60-second threshold
cannot be configured, so keep operations that take the lock under 60 seconds.

**Changed:** `lock status` reports a lock's TTL as 60 seconds, the stale
threshold, because swamp force-releases a lock older than its TTL and GitLab
never refreshes one. A lock's age is measured on GitLab's clock (its creation
time against the `Date` of GitLab's response), so clock skew between machines
neither steals a fresh lock nor keeps a dead one.

**Changed:** `lock status` shows the GitLab username of the token that holds the
lock, not `user@host`, because GitLab stores only the lock ID, the username and
the creation time. Machines that share a token show the same name. Hostname
and pid show as unknown.

**Changed:** Reading a lock probes with `POST /lock` under a throwaway lock ID,
released at once when the lock is free. Swamp reads locks on every model run, so
each run makes a few more GitLab calls (two for a free lock, one for a held
one), and the first read of a never-locked key creates an empty Terraform state.
Reading needs the permission to lock Terraform state: the Maintainer or Owner
role, with an `api` token. Without it, swamp runs unlocked reads on the local
cache with a warning instead of pulling. Another process's probe is never
reported as a holder.

**Changed:** A 5xx from GitLab while taking, stealing, probing or releasing a
lock is retried instead of failing the command. A lock wait that times out
names the last GitLab error and the holder, and swamp now reports it as its own
lock timeout. A lock GitLab stored behind a failed response is released
when the wait gives up. Waiting for a lock now stops when swamp cancels it.
An unlock answered with 404 (project not found) fails instead of counting as
released.

**Changed:** The `GitLab getLockInfo` span is gone. Lock reads appear as
`GitLab lock` and `GitLab unlock` spans, and 5xx retries as `retry` events
with `retry.reason` `server_error`.

**Upgrade note:** No configuration or data changes. The token must have the
Maintainer role (it already needed it to take locks). Pull the new version on
every machine that shares the datastore so all of them recover stale locks.
