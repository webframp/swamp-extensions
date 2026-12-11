# @webframp/hashicorp-vault

HashiCorp Vault KV secrets engine provider for swamp. This extension integrates
swamp with a HashiCorp Vault server, allowing you to store, retrieve, and list
secrets through the Vault REST API. It supports both KV v1 and KV v2 secrets
engines, custom mount paths, Vault Enterprise namespaces, and logging in from a
Kubernetes pod with its service-account token.

## Prerequisites

- A running HashiCorp Vault server (self-hosted or HCP Vault)
- A valid Vault token with read/write access to the target KV engine, obtained
  with `vault login` (see [Authentication](#authentication)), or, inside
  Kubernetes, a Vault role bound to the pod's service account (see
  [Kubernetes authentication](#kubernetes-authentication))
- An `address` in the vault config, or the `VAULT_ADDR` environment variable
  when `address` is unset

## Installation

```bash
swamp extension pull @webframp/hashicorp-vault
```

## Configuration

Add a vault entry to your `.swamp.yaml` to wire up the provider:

```yaml
vaults:
  hashi:
    type: "@webframp/hashicorp-vault"
    config:
      address: "https://vault.example.com:8200"
      mount: "secret" # default: "secret"
      kvVersion: "2" # "1" or "2" (default: "2")
      namespace: "admin" # optional, Vault Enterprise only
      caCertPath: "/etc/vault-ca/ca.pem" # optional, for a private CA
      # tokenFile: /var/run/vault-agent/token # optional, e.g. a Vault Agent sink
      # No `token` here — see Authentication below.
```

`address` may be left out, in which case the provider reads `VAULT_ADDR`. A
config `address` always wins over the environment.

`caCertPath` names a PEM file holding the CA that signed the Vault server's
certificate. The provider reads it once and trusts it for every request,
including logins. Without it, the only way to trust a private CA is the
process-wide `DENO_CERT` environment variable.

## Authentication

Log in with the Vault CLI and leave the config `token` field unset:

```bash
vault login -method=oidc   # or any auth method your Vault server offers
```

`vault login` stores the token in `~/.vault-token` through Vault's default token
helper, and the provider reads it from there. The token never appears in your
swamp config, in shell history, or in the repository. Run `vault login` again
when the token expires.

To read the token from a file instead, such as the sink of a Vault Agent running
beside swamp, set `tokenFile` to its path. The provider reads the file on every
request, so a token the agent rotates is picked up. A 403 reads it again and, if
the token changed, retries once; an unchanged token's 403 is reported as is. The
file must hold exactly one token: whitespace or control characters inside it are
refused. `tokenFile` replaces the chain below; it cannot be combined with
`token` or with a Kubernetes or JWT login.

Without `tokenFile`, the provider resolves the token in this order: the config
`token` field, the `VAULT_TOKEN` environment variable, then `~/.vault-token`.

**The config `token` field is deprecated and will be removed.** swamp stores
vault configs as plain text by design: its documentation says a vault config
"never holds credentials". The file lives in `vaults/`, which is committed and
readable by anyone on the machine, and expressions such as `vault.get` are not
resolved in it, so a token there sits in cleartext. Setting it prints a
deprecation warning. Use `vault login`, `tokenFile`, or Kubernetes
authentication instead. `VAULT_TOKEN` is read as a fallback, but it is not
recommended; it leaks into every child process and is easy to leave set. A
custom Vault token helper (one configured with `token_helper` in `~/.vault`) is
not consulted, only the `~/.vault-token` file the default helper writes.

## Kubernetes authentication

When swamp runs in a Kubernetes pod (a CI job, a `swamp serve` server, a
workflow runner) it can log in with the pod's service-account token instead of a
stored Vault token. The provider sends the token to Vault's `kubernetes` auth
method, or to the `jwt` auth method for clusters that use Kubernetes as an OIDC
provider, and uses the Vault token it gets back.

```yaml
vaults:
  hashi:
    type: "@webframp/hashicorp-vault"
    config:
      address: "https://vault.vault.svc:8200"
      auth:
        method: kubernetes # token | kubernetes | jwt | auto
        role: swamp-runner
        tokenPath: /var/run/secrets/vault/token # projected token, see below
        # mount: kubernetes  # default: "kubernetes", or "jwt" for method jwt
        # namespace: admin   # Enterprise: namespace of the auth mount;
        #                    # defaults to the top-level `namespace`; "" for root
        # loginTimeoutSeconds: 30  # default 30, at most 300
```

`mount` is a relative path of segments made of letters, digits, `_`, `-` and
`.`. Anything else (`..`, `%2e`, `\`, `?`, `#`) is rejected, because the mount
goes into the login URL and could otherwise send the token to another Vault API.
Unknown fields in `auth` are rejected too, so a misspelled `tokenPath` cannot
silently fall back to the default token. Under `method: token` the login fields
(`role`, `mount`, `tokenPath`, `namespace`, `loginTimeoutSeconds`) are accepted
and ignored.

Or with the CLI:

```bash
swamp vault create @webframp/hashicorp-vault hashi --config '{
  "address": "https://vault.vault.svc:8200",
  "auth": {
    "method": "kubernetes",
    "role": "swamp-runner",
    "tokenPath": "/var/run/secrets/vault/token"
  }
}'
```

No field here is a secret. The service-account token is read from `tokenPath` on
every login, never stored in the config.

### Methods

| `auth.method`  | Behaviour                                                                                                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| unset, `token` | The token chain in [Authentication](#authentication). Unchanged.                                                                                                                                                                                           |
| `kubernetes`   | Log in through the `kubernetes` auth method. `VAULT_TOKEN` and `~/.vault-token` are never read, so a stale token in the pod cannot take over.                                                                                                              |
| `jwt`          | The same login through the `jwt` auth method (default mount `jwt`). Needs no TokenReview, but its tokens cannot be revoked before their TTL ends.                                                                                                          |
| `auto`         | When `KUBERNETES_SERVICE_HOST` is set and `tokenPath` is a readable file, behave as `kubernetes`; otherwise use the token chain. Decided once, when the provider is created. A failed Kubernetes login is reported and never retried with the token chain. |

`role` is required for `kubernetes`, `jwt` and `auto`. A config `token` cannot
be combined with any of them; the config is rejected rather than letting one
silently win.

`auto` is for one committed vault config shared by developer laptops and
in-cluster runners. It misfires in development environments that themselves run
in Kubernetes (Coder workspaces, devcontainers on a cluster): they set
`KUBERNETES_SERVICE_HOST` and mount a service-account token, so a developer who
ran `vault login` there gets a Kubernetes login instead, which fails unless
their service account is bound to the role. In that environment, change
`auth.method` to `token` in the vault config. The other `auth` fields may stay:
under `token` they are accepted and ignored, so switching back is a one-word
edit.

### Vault setup

```bash
vault auth enable kubernetes
# Inside the cluster, Vault can discover the API server and CA itself:
vault write auth/kubernetes/config \
  kubernetes_host="https://kubernetes.default.svc:443"

vault write auth/kubernetes/role/swamp-runner \
  bound_service_account_names=swamp-runner \
  bound_service_account_namespaces=swamp \
  audience=vault \
  token_policies=swamp-secrets \
  token_type=batch \
  token_ttl=10m
```

**Use `token_type=batch` and a short `token_ttl`.** Every swamp CLI invocation
is a new process and logs in again, so a CI job running fifty swamp commands
creates fifty Vault tokens. A service token is a lease Vault stores until its
TTL ends; a batch token is not. The provider never writes the Vault token to
disk to save a login, because that would put a credential at rest.

### Pod setup: use a projected token with audience `vault`

The default service-account token's audience is the Kubernetes API server.
Sending it to Vault hands Vault, or anything answering at `address`, a token
that can be replayed against your cluster's API. Mount a projected token whose
audience is `vault`, match it with `audience=vault` on the role, and point
`tokenPath` at it:

```yaml
spec:
  serviceAccountName: swamp-runner
  containers:
    - name: swamp
      volumeMounts:
        - name: vault-token
          mountPath: /var/run/secrets/vault
          readOnly: true
  volumes:
    - name: vault-token
      projected:
        sources:
          - serviceAccountToken:
              path: token
              audience: vault
              expirationSeconds: 3600
```

Use an `https://` address. Over plain HTTP the token crosses the network in
cleartext. When the default token path is sent over `http://` to a host outside
the cluster, the provider prints a warning to stderr, once per address. A host
counts as local only when no proxy variable (`HTTP_PROXY`, `http_proxy`,
`ALL_PROXY`, `all_proxy`) is set, since `fetch` sends plain-http requests
through it, loopback included, and `NO_PROXY` is not interpreted. Then it counts
as local when it is `localhost`, a `127.x.x.x` address, `[::1]`, or an absolute
name (with a trailing dot) under the pod's cluster domain, such as
`http://vault.vault.svc.cluster.local.:8200`. Every relative name warns, `vault`
and `vault.vault.svc.cluster.local` included: with the kubelet's `ndots:5`,
glibc tries each search suffix first, the node's domains among them
(`ec2.internal` on EKS, for example), and a name nothing answers is finally sent
upstream as written. The cluster domain is the one the pod's `/etc/resolv.conf`
proves: its effective search list (the last `search` or `domain` line, or
`LOCALDOMAIN`, as glibc reads them) must start with the kubelet's
`<namespace>.svc.D svc.D` and contain `D`, `D` must have at least two labels,
and every `nameserver` must be a private, link-local or loopback address.
`cluster.local` gets no special trust. With `dnsPolicy: Default`, host
networking, or a public nameserver, only loopback is local. To silence the
warning for an in-cluster Vault, use `https`, a projected token, or the absolute
Service name. The default token path is recognized as written, through
`/run/...`, through the kubelet's `..data` directory, and, when both files
exist, through any symlink that resolves to it.

### Token lifecycle

- The first secret read logs in; concurrent reads share that one login.
- A login that takes longer than `loginTimeoutSeconds` is abandoned and reported
  as failed.
- A failed login is not remembered, so the next read tries again.
- The token is replaced before it expires: a minute before, or a fifth of its
  lease before when the lease is shorter than five minutes. A `lease_duration`
  of 0 never expires. Requests keep using the old token while the refresh runs,
  so a slow login does not delay them. If the refresh fails, the old token stays
  in use, with another login tried every five seconds, until it actually
  expires.
- A 403 on a request made with a login token logs in again and retries that
  request once. A second 403 (usually a policy denial) is reported as is.
- Login tokens are shared within one process by every vault entry that logs in
  with the same settings (address, auth namespace, mount, role, token path, auth
  method, whether `auto` chose it, the CA certificate and
  `loginTimeoutSeconds`), so an entry never inherits a login made with another
  entry's CA or timeout.
- A refresh that runs in the background can keep a short-lived process alive
  after its work is done, for at most `loginTimeoutSeconds`, if Vault stops
  answering logins at that moment.

## Usage

Once configured, interact with secrets through the standard `swamp vault` CLI
commands:

```bash
# Store a secret (interactive prompt, value hidden)
swamp vault put hashi my-app/db-password

# Retrieve a secret. This prints the plaintext value to your terminal; use it
# only to check a value by hand. Models get secrets through vault.get (below).
swamp vault read-secret hashi my-app/db-password --force --json

# List all secrets
swamp vault list-keys hashi --json
```

## Vault expressions in model definitions

Reference a secret from a model with a `vault.get` expression, either at
`swamp model create` time:

```bash
swamp model create @example/postgres database \
  --global-arg host=db.example.com \
  --global-arg 'password=${{ vault.get("hashi", "my-app/db-password") }}'
```

or in the model definition YAML:

```yaml
globalArguments:
  host: db.example.com
  password: ${{ vault.get("hashi", "my-app/db-password") }}
```

swamp resolves the expression at run time, so the definition never holds the
plaintext.

## How it works

The provider communicates with the Vault HTTP API. For KV v2 engines it uses the
`/v1/<mount>/data/<key>` and `/v1/<mount>/metadata/<key>` paths; for KV v1 it
uses `/v1/<mount>/<key>` directly. Secrets with a single `value` field are
returned as plain strings; multi-field secrets are returned as JSON.

Redirects are followed by the provider, not by `fetch`, because every request
carries a credential. A Vault standby that answers 307 with the active node's
address keeps working: up to three 307 or 308 redirects are followed with the
same method, headers and body, to any host. 301, 302 and 303 are reported as
errors rather than followed. A redirect from `https` to `http` is refused, and
so is a Kubernetes or JWT login redirected to another host over plain `http`.
More than three redirects, or one to a non-HTTP URL, is an error.

That leaves two places a credential can go that the configured address did not
name. Over `https`, a redirect to another host is followed with the token, or
the JWT for a login, so the hosts your trust store (or `caCertPath`) accepts are
where it can go. Over plain `http`, a data request redirected to another
plain-`http` host is followed with the token in cleartext. Use `https` to rule
that out.

## Observability

The provider emits OpenTelemetry spans for every vault operation. It uses
`@opentelemetry/api` only and never configures a TracerProvider — the swamp host
does that. With no provider configured the tracer is a no-op.

| Span          | When                                                                  |
| ------------- | --------------------------------------------------------------------- |
| `Vault get`   | reading a secret                                                      |
| `Vault put`   | writing a secret                                                      |
| `Vault list`  | enumerating keys                                                      |
| `Vault LIST`  | one per HTTP request in the recursive walk                            |
| `Vault login` | a Kubernetes or JWT login, nested under the operation that started it |

Attributes: `vault.name`, `vault.secret_key`, `vault.kv_version`, `rpc.system`,
`rpc.service`, `rpc.method`, `vault.keys_returned` on `list`, `vault.truncated`
on `list`, and `vault.list_depth` on each child request. A `Vault login` span
carries `vault.auth_method`, `vault.auth_mount` and `vault.auth_role`. When a
403 made a request log in again, the span of that request carries
`vault.auth_relogin`. A token served from the cache emits no login span.

`list` walks the metadata tree with a depth cap of 10 and a key cap of 10000.
`vault.truncated` is true when a cap stopped the walk, so a listing that gave up
can be told apart from an empty mount.

These spans cover a case the host does not. swamp emits its own `swamp.vault.*`
spans when you run a `swamp vault` subcommand, but they carry no attributes, and
when a model or workflow resolves a vault expression the host emits no vault
span at all — the read is invisible. The extension's spans appear on both paths
and nest under whatever the host is doing.

**What is never recorded:** secret values, the Vault token, the service-account
JWT, the token accessor and lease, request and response bodies, and error
messages. On failure a span carries `error.type` and an ERROR status, nothing
more. `recordException` is not used, because it publishes the message and stack
of an error whose text comes from Vault rather than from this extension — and
the host already publishes that text once.

**Key names are recorded.** `vault.secret_key` holds the key, because a vault
span without it is close to useless for debugging. Treat key names as visible to
anyone with access to your trace backend, and do not encode sensitive
information in them.

**Verified against the runtime.** The no-token/no-body guarantee was empirically
confirmed against swamp `20260725.210408.0` and Deno 2.7.14: Deno's fetch
auto-instrumentation is present in the binary but inactive, so `X-Vault-Token`
and request bodies never enter a span. This property depends on fetch
instrumentation remaining disabled in the swamp host. If a future swamp or Deno
release activates it, the token becomes a span attribute that nothing in this
extension can suppress, and a Kubernetes or JWT login's request body would
expose the service-account JWT the same way. See
[#276](https://github.com/webframp/swamp-extensions/issues/276) for the full
probe methodology and residual risk inventory.

## Troubleshooting

**"No Vault token found."** `resolveToken` in `hashicorp.ts` checks, in order,
the deprecated config `token` field, the `VAULT_TOKEN` environment variable, and
`~/.vault-token` (the file `vault login` writes). If none resolve, the provider
throws before making any HTTP request and tells you to run `vault login`. This
is a client-side check, not a Vault server error — it fires even if the server
is unreachable. With `auth.method` set to `kubernetes` or `jwt`, or with
`tokenFile` set, this check never runs.

**"Cannot read tokenFile ..."** The file named by `tokenFile` is missing,
unreadable, not a regular file, larger than 64 KiB, or empty. This is checked
when the provider is created and on every request. For a Vault Agent sink, check
that the agent is running and has authenticated.

**"... holds a token with whitespace or control characters inside it, so it is
not sent."** The token from `tokenFile`, `VAULT_TOKEN`, `~/.vault-token` or the
config holds a line break, a space or another control character between its
ends: a hand-edited file, two tokens joined, or a comment line. Make the source
hold exactly one token. The message never includes the token.

**"... a request header was rejected before sending."** A header value, such as
`namespace`, contains a character HTTP does not allow, usually a line break. The
rejected value is not printed, because a header can carry a credential.

**"unknown field "..."; did you mean "..."?"** A config field is spelled close
to a known one, such as `token_file` or `tokneFile` for `tokenFile`, or is an
`auth` field written at the top level, such as `tokenPath`. It is rejected
rather than ignored, because an ignored `tokenFile` would fall back to another
token. Other unknown fields are still allowed.

**"vault ... sets the config token field, which is deprecated."** The vault
config holds a literal token. Remove it with `swamp vault edit`, then run
`vault login`, set `tokenFile`, or configure Kubernetes authentication.

**"No Vault address found."** Neither `address` in the vault config nor the
`VAULT_ADDR` environment variable is set. "VAULT_ADDR is not a valid http:// or
https:// URL" means the variable is set but cannot be parsed, or has another
scheme. A missing scheme is the usual cause: `vault.internal:8200` parses as a
URL with the scheme `vault.internal:`. A config `address` is checked the same
way by the schema.

**"... 301 redirect to `<origin>` not followed (only 307 and 308 are)."** Only
Vault's own standby redirects (307, 308) are followed. A 301, 302 or 303 usually
comes from an ingress or load balancer moving `http://` to `https://`; when it
stays on the same host, the message names the `https://` host and port to set in
`address` (or `VAULT_ADDR`), keeping its path. A redirect to another host is
named but not recommended, because a plain-http response can be forged. A
redirect within the same server, such as an added trailing slash, means
`address` or `mount` points at the wrong path.

**"Cannot read caCertPath ..."** The file named by `caCertPath` does not exist,
is not readable by the swamp process, is not a regular file, or is larger than 1
MiB. This fires when the provider is created, before any request.

In the messages below, `kubernetes` reads `jwt` when `auth.method` is `jwt`.

**"Vault kubernetes login: cannot read the service account token at ..."** The
file at `auth.tokenPath` is missing, unreadable, not a regular file, or larger
than 64 KiB, so no login was attempted. Check that the pod has
`automountServiceAccountToken` enabled, or, for a projected token, that the
volume is mounted at the path `tokenPath` names. "... the service account token
at ... is empty" means the file exists but holds nothing.

**"Vault kubernetes login failed (role: ..., mount: ...): ..."** Vault rejected
the login, and the text after the colon is Vault's own error. A
`permission denied` or `service account name not authorized` error usually means
the role's `bound_service_account_names` or `bound_service_account_namespaces`
do not match the pod, or its `audience` does not match the projected token's. An
`invalid role name` error means the role does not exist on that mount. A message
ending with "set auth.method to token" came from `auto` in a pod: if you meant
to use the token from `vault login`, do that. The service-account JWT is
stripped from these messages if Vault quotes it back.

**"Vault kubernetes login returned no auth.client_token"** or **"... returned an
invalid auth.lease_duration."** Something answered the login with a success
status but not a Vault login response, usually a proxy, or an `address` that
points at something other than Vault.

**"Vault kubernetes login (role: ..., mount: ...) did not complete: ..."** The
login never got an answer. "Vault login request failed: could not reach ..."
after the colon means it never reached Vault: the same checks apply as for any
other "request failed" message below, and a TLS error means the server's CA is
not trusted, which `caCertPath` fixes. A timeout means Vault accepted the
connection but did not answer within `loginTimeoutSeconds`.

**"caCertPath ... holds no PEM certificate."** The file exists but has no
`-----BEGIN CERTIFICATE-----` block. Point `caCertPath` at the PEM-encoded CA
certificate, not a key or a DER file.

**"Vault get request failed: could not reach `<url>`: ..."** This message comes
from `vaultFetch`, which wraps DNS, connection-refused, and TLS failures with
the operation and key involved. It fires before any HTTP status exists — a
`handleResponse`-shaped "Vault get failed: 4xx/5xx" message means the request
_reached_ Vault; this one means it never did. Check `address` in the vault
config and that the server is actually listening there.

**"Secret '`<key>`' not found or has no data."** `get` reads the response
differently depending on `kvVersion`: KV v2 nests the payload under `data.data`,
KV v1 under `data` directly. If `kvVersion` in the config doesn't match how the
mount was actually created, the code looks in the wrong place and throws this
error even though the secret exists — it looks identical to a genuinely missing
key. Verify the mount's actual KV version with `vault secrets list -detailed` on
the server.

**A key is rejected before any request is sent.** `assertSafeKey` throws for
keys that are empty, start with `/`, contain a null byte, or contain a `.` or
`..` path segment — this stops a key from being interpolated into the request
path in a way that reaches a different mount or a different Vault API entirely
(e.g. `secret/data/../../sys`).

**`list` returns fewer keys than expected with no error.** The recursive walk in
`list` stops at `MAX_DEPTH = 10` or `MAX_KEYS = 10000` and does not throw — it
silently caps and sets `vault.truncated` on the emitted span instead (see
Observability below). A deeply nested or very large secret tree can hit either
cap; check the span attribute rather than assuming the listing is complete.

**Vault API errors show the server's own error list.** `handleResponse` parses
the JSON error body Vault returns on non-2xx responses and surfaces
`parsed.errors.join(", ")` in the thrown message when present, falling back to a
generic `<status> <statusText>` line only when the body isn't the expected shape
(e.g. an upstream proxy error page instead of a Vault JSON error).

## License

Apache-2.0 -- see [LICENSE.md](LICENSE.md) for details.
