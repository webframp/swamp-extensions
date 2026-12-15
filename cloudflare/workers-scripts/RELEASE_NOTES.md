## 2026.12.15.1

**Added:** `worker_script_get_settings`
(`GET /workers/scripts/{script_name}/settings`), and
`worker_script_environment_get_settings` and
`worker_script_environment_patch_settings` for a service environment's settings.
The patch takes the settings themselves (`logpush`, `observability`, `tags`,
`tail_consumers`); Cloudflare's spec declares its body as a response envelope,
which the generator now unwraps. The generator used to drop any endpoint whose
method name was already taken by another one, without a warning. It now names
such an endpoint after its Cloudflare operationId, and fails instead of dropping
one. Existing method names are unchanged.

**Fixed:** `patch_script_secrets_bulk` emptied every entry of `secrets` before
sending it, so it could not set a secret; entries now reach the API as given.

**Fixed:** `put_script_secret` with `type: "secret_key"` sent `algorithm` and
`key_jwk` as empty objects, so the key never reached Cloudflare. Both now arrive
as given.

**Changed:** Regenerated from the Cloudflare API schema pinned in #582, which
this extension had not been regenerated from until now. GET methods now send the
query arguments they accept; before, those arguments were accepted and ignored.
When query arguments are given, the stored instance name gains a short hash of
them, so different queries no longer overwrite each other. Response schemas gain
descriptions and fields such as `code_update_strategy` and `subrequests`. In
version details, `bindings` is an array and `compatibility_flags` defaults to
`[]`. Descriptions follow Cloudflare's current wording.
