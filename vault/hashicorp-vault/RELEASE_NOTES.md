## 2026.12.11.1

**Added:** Kubernetes authentication. With `auth.method: kubernetes` the
provider logs in to Vault with the pod's service-account token
(`/v1/auth/<mount>/login`), uses the Vault token it gets back, and logs in again
before that token expires or when Vault rejects it with a 403. With
`auth.method: jwt` it does the same through the `jwt` auth method, for clusters
that use Kubernetes as an OIDC provider. Configure `role`, and optionally
`mount`, `tokenPath` (default: the kubelet's token path), `namespace` (the auth
mount's Enterprise namespace; defaults to the top-level `namespace`, and `""`
selects the root namespace) and `loginTimeoutSeconds` (default 30). The token
file is re-read on every login, so a rotated token is picked up; it must be a
regular file of at most 64 KiB. Requests keep using the current token while it
is refreshed, and, if the refresh fails, until it actually expires.

**Added:** `auth.method: auto` logs in through Kubernetes when
`KUBERNETES_SERVICE_HOST` is set and the token file is readable, and uses the
existing token chain otherwise, so one committed vault config works on a laptop
and in a pod. It is opt-in. A failed Kubernetes login under `auto` is reported
as an error, never retried with `VAULT_TOKEN` or `~/.vault-token`.

**Added:** `caCertPath` trusts a private CA for every request, including logins,
without the process-wide `DENO_CERT`.

**Added:** `address` may be left out; the provider then reads `VAULT_ADDR`. The
README already said this worked, but `address` was required and `VAULT_ADDR` was
never read.

**Added:** A `Vault login` span with `vault.auth_method`, `vault.auth_mount` and
`vault.auth_role`, and `vault.auth_relogin` on a request that a 403 made log in
again. The service-account JWT and the Vault token are never recorded, and the
JWT is stripped from login error messages.

**Added:** A warning on stderr when the pod's default service-account token is
about to be sent over plain `http://`, unless the address is loopback or an
absolute in-cluster name (`vault.vault.svc.cluster.local.`). That token can be
replayed against the Kubernetes API. Relative names such as `http://vault:8200`
warn too, because the resolver can send them outside the cluster; use `https` or
a projected token to avoid both the risk and the warning.

**Changed:** Redirects are no longer followed blindly. Previously `fetch`
followed any redirect and resent the `X-Vault-Token` header, even from `https`
to `http`. Now only 307 and 308 are followed, up to three, with the same method
and body, so HA standby redirects keep working; 301, 302 and 303 are errors. A
redirect from `https` to `http` is refused, and so is a Kubernetes or JWT login
redirected to another host over plain `http`. On a plain-`http` address, data
requests still follow redirects to other plain-`http` hosts with the token; use
`https` to avoid that.

**Changed:** A config `address` (or `VAULT_ADDR`) that is not `http://` or
`https://` is rejected. `vault.internal:8200` used to pass as a URL.

**Added:** `tokenFile`: a path to a file holding a Vault token, such as a Vault
Agent sink. It is read on every request, so a rotated token is picked up, and a
403 re-reads it and retries once if the token changed.

**Changed:** A token from any source (`tokenFile`, `VAULT_TOKEN`,
`~/.vault-token`, the config) with whitespace or control characters inside it is
refused before any request, without quoting it. A config field spelled close to
a known one (`token_file`) is rejected instead of silently ignored.

**Deprecated:** The config `token` field. swamp stores vault configs as plain
text by design, so a literal token there sits in cleartext in a committed file.
Setting it now prints a warning on stderr (never the value). It still works and
will be removed in a later release; use `vault login`, `tokenFile`, or
Kubernetes authentication.

**Changed:** A config with a top-level `token` and `auth.method` of
`kubernetes`, `jwt` or `auto` is rejected rather than letting one silently win.
Unknown fields inside `auth` are rejected, so a misspelled field is an error.

**Upgrade note:** No change for existing configs. Without an `auth` block the
provider authenticates exactly as before, and a config with `address` set
behaves as before. See the README's "Kubernetes authentication" section for the
Vault role (`token_type=batch`, a short `token_ttl`) and the projected token
with audience `vault` that it recommends.
