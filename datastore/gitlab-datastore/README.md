# @webframp/gitlab-datastore

A swamp datastore extension that stores runtime data in GitLab using the
Terraform state HTTP API. This extension provides distributed locking through
GitLab's native state locking mechanism and supports bidirectional sync between
a local cache and GitLab-hosted state.

Data is wrapped in a Terraform state envelope so that GitLab treats each piece
of swamp data as a first-class Terraform state object. The extension encodes
file paths into state names, handles serial-number management automatically, and
detects stale locks to recover from crashes.

## Prerequisites

- A GitLab project with API access (GitLab.com or self-hosted)
- A personal access token (or CI job token) with the `api` scope
- The project ID (numeric) or URL-encoded path (e.g., `mygroup/myproject`)

## Installation

```bash
swamp extension pull @webframp/gitlab-datastore
```

## Configuration

Store the access token in a swamp vault and reference it from the datastore
config with a `vault.get` expression; never write the literal token into
`.swamp.yaml` or `SWAMP_DATASTORE`. Any vault type works — `local_encryption`,
or an extension such as `@webframp/pass`, `@webframp/gopass`,
`@webframp/hashicorp-vault` or `@webframp/macos-keychain`. Vault expressions are
not supported with `managedConfig: true`.

```bash
swamp vault create local_encryption gitlab   # once, if you have no vault yet
swamp vault put gitlab TOKEN                 # prompts; the value never touches shell history
```

Then add a datastore block to your repo configuration that points to this
extension:

```yaml
datastore:
  type: "@webframp/gitlab-datastore"
  config:
    projectId: "12345" # numeric ID or "group/project"
    baseUrl: "https://gitlab.com" # optional, defaults to gitlab.com
    token: "${{ vault.get(gitlab, TOKEN) }}" # API-scoped access token, read from the vault
    username: "my-user" # optional
    statePrefix: "swamp" # optional namespace prefix
```

The same expression works inside `SWAMP_DATASTORE`, which swamp resolves at
startup:

```bash
export SWAMP_DATASTORE='@webframp/gitlab-datastore:{"projectId":"12345","token":"${{ vault.get(gitlab, TOKEN) }}"}'
```

## Usage

Once the datastore is configured, swamp operations that require persistent
storage or distributed locking will use GitLab automatically.

```bash
# Verify connectivity and health
swamp datastore verify

# Pull remote state into the local cache
swamp datastore pull

# Push local changes back to GitLab
swamp datastore push
```

The extension exposes the standard swamp datastore provider interface:

- **createLock** -- acquire and release distributed locks via GitLab state
  locking
- **createVerifier** -- run a health check against the GitLab API
- **createSyncService** -- pull and push changed files between local cache and
  GitLab
- **resolveDatastorePath / resolveCachePath** -- resolve the local cache
  directory

## Observability

The extension emits [OpenTelemetry](https://opentelemetry.io/) spans for GitLab
API calls, lock acquisition/release, and push/pull sync. It depends on
`@opentelemetry/api` only — the host process owns the `TracerProvider`, so every
span is a no-op when none is registered. When swamp runs with OTel enabled,
datastore activity appears in traces nested under swamp's own
`swamp.datastore.*` spans.

Three layers are instrumented:

- **API calls** — every request passes through one choke point, so each round
  trip emits exactly one span (`GitLab getState`, `GitLab putState`,
  `GitLab readStateSerial`, `GitLab listStates`, `GitLab getProject`,
  `GitLab lock`, `GitLab unlock`, `GitLab deleteState`,
  `GitLab healthCheck`) with `http.request.method`, `http.response.status_code`,
  `gitlab.project_id`, `gitlab.state_name`, and `server.address`.
- **Lock** — `gitlab-datastore lock acquire` / `release` / `withLock` /
  `inspect` / `forceRelease`. Acquire records `lock.wait_duration_ms`,
  `lock.contended`, and `lock.holder`.
- **Sync** — `gitlab-datastore pullChanged` / `pushChanged` / `hydrateFile` /
  `preparePush` / `commitPush`, with `datastore.files_pulled`,
  `datastore.files_pushed`, `datastore.states`, and `datastore.fast_path_hit`.

Non-2xx responses mark their span as an error, except where the status is normal
control flow: a 404 from `getState` means the state does not exist, a 409 or 423
from `lock` means another holder has it, and a 409 from `unlock` means the lock
ID did not match (another holder, or no lock). Retries appear as `retry` events
with `retry.reason` set to `lock_contended`, `stale_lock_stolen`,
`server_error` (a 5xx from `POST /lock`, retried until `maxWaitMs`), or — for a
`429` rate-limited API call — `rate_limited`. Rate-limited calls retry up to 5 times,
honoring the `Retry-After` header when GitLab sends one and otherwise backing
off exponentially, before the call is allowed to fail.

The access token is never recorded. Every request carries a PRIVATE-TOKEN header
and bodies carry file content; span attributes hold only the operation name,
HTTP method, status, project ID, state name, and host.

## Troubleshooting

### Lock stolen after ~60 seconds

A lock older than 60 seconds is considered stale, and the next process waiting
for it releases it and takes it over. This is how a lock left by a crashed
process recovers. Swamp itself applies the same rule: `lock status` reports the
lock's TTL as 60 seconds, because GitLab never refreshes a lock. Age is measured
on GitLab's clock, from the lock's creation time to the `Date` of GitLab's
response, so clock skew between machines does not change it. Only a response
with no `Date` header falls back to the local clock.

The same rule applies to a live holder. The heartbeat updates local metadata
only and does not refresh the lock in GitLab, so a model method that holds a
lock for more than 60 seconds can lose it to a waiting process, without notice,
and both then write. Swamp also treats a run whose lock is older than 60 seconds
as abandoned when another command on the same checkout settles its records.
Swamp's lock options have no setting for the threshold, so keep operations that
take the lock under 60 seconds.

### Lock status shows a GitLab username, and inspecting a lock takes it briefly

GitLab's Terraform state API has no route that reads a lock. The extension
learns who holds one from `POST /lock`: GitLab refuses a held lock with 409 and
returns the holder's lock ID, GitLab username and creation time. GitLab keeps no
other lock details, so:

- `swamp datastore lock status` reports the GitLab username of the token that
  took the lock, not the `user@host` of the process. Every machine that shares a
  token shows the same name. Hostname and pid show as unknown.
- Reading a lock probes with a throwaway lock ID. When the lock is free, the
  probe holds it for one round trip and releases it straight away; a process
  acquiring at that moment retries after one retry interval. Swamp reads locks
  often: on every model run (before and after it takes the model lock, and
  before it publishes), for `lock status`, before `lock release --force`, and
  while a run waits for a structural command. Reading a free lock costs two
  GitLab calls (lock and unlock); reading a held one costs one.
- Another process's probe is never reported as a holder: the read waits for it
  to go and looks again, and reports the lock as free if it only ever meets
  probes. A probe lock left behind by a failure is taken by the next acquire
  once it is past the stale threshold. A 5xx from GitLab is retried with the
  same probe ID, and a probe that gives up releases its own lock.
- The first read of a key that was never locked creates an empty Terraform
  state for it, which shows in GitLab's Terraform states page. It holds no
  data.
- Because the probe takes a lock, reading one needs the same permission as
  taking one: GitLab requires the Maintainer or Owner role to lock Terraform
  state, with a token of `api` scope. A token without it gets 403, and swamp
  then runs unlocked reads on the local cache with a warning instead of pulling.
- `lock release --force` itself unlocks by the lock ID it was given, which
  GitLab compares atomically, so it releases only that lock.

### Files larger than 4MB silently skipped during push

GitLab's state API has a per-state size limit. Files exceeding 4MB are silently
omitted from push operations. No warning is logged. If model outputs routinely
exceed this, consider a different datastore backend.

### 429 rate limit retry (up to 5 attempts)

All API calls retry on 429 responses with exponential backoff (1s base,
doubling, max 30s). The `Retry-After` header is honored when present. After 5
attempts, the error propagates. High-frequency push/pull operations on busy
GitLab instances may still exhaust the budget.

### First push is slow (no commit sequence yet)

Until the first successful push writes the `_meta--commit_seq` state, every pull
performs a full state listing. After the first push, subsequent pulls use the
sequence counter for fast-path detection of changes.

### State path encoding

File paths are encoded with `--` replacing `/` separators. A file at
`data/models/foo.json` becomes GitLab state `swamp--data--models--foo.json`.
When inspecting states in the GitLab UI, use this mapping to locate files.

### `projectId` accepts both numeric IDs and URL-encoded paths

Pass either the numeric project ID (e.g., `12345`) or the URL-encoded path
(e.g., `mygroup%2Fmyproject`). URL-encoded paths with special characters must be
properly escaped.

## License

Apache-2.0 -- see [LICENSE.md](LICENSE.md) for details.
