## 2026.12.15.1

**Added:** Eight endpoints that had no method:
`access_applications_patch_update_access_application_settings` (PATCH an
application's settings), `access_idp_federation_grants_list`,
`access_jit_request_logs_list`, `access_jit_request_logs_get`, and
`zero_trust_users_create_user`, `zero_trust_users_get_user`,
`zero_trust_users_update_user` and `zero_trust_users_delete_user` for
account-level users (`/access/users`). The generator used to drop any endpoint
whose method name was already taken by another one, without a warning. It now
names such an endpoint after its Cloudflare operationId, and fails instead of
dropping one. Existing methods are unchanged.

**Fixed:** `access_applications_add_an_application`,
`update_an_access_application`, `create_an_access_policy`,
`update_an_access_policy`,
`access_identity_providers_add_an_access_identity_provider` and
`update_an_access_identity_provider` always sent an empty body, because
Cloudflare declares their bodies as a choice of shapes the generator turned into
an argument schema with no fields. They now take a `body` argument holding the
application, policy or identity provider, typed by its kind. A policy keeps its
approval, MFA, isolation, session and connection settings, which the generator
used to drop because Cloudflare declares them beside a shared base.
`create_an_access_reusable_policy` and `update_an_access_reusable_policy` take
those settings too (`approval_groups`, `mfa_config`, and so on); before, they
were missing from the arguments.

**Changed:** These arguments hold secrets and are now marked sensitive as a
whole, so pass them with a `vault.get` expression: an identity provider's
`config` (its `client_secret`), and an application's `saas_app` (the OIDC
`client_secret`) and `scim_config`. Swamp redacts the entire value, not only the
secret inside it.

**Changed:** In an application body, swamp no longer fills in Cloudflare's
defaults, such as `name: "App Launcher"` or `session_duration: "24h"`;
Cloudflare applies them itself when a field is left out. The infrastructure
application shape now documents `type` and `target_criteria` as required;
Cloudflare enforces them. `update_user` sends each operation's `value` as given;
before, an object value arrived empty. `create_user` and
`update_access_user_populations_replace_user` now send attributes the spec does
not list, such as SCIM extension attributes; before, they were dropped.

**Fixed:** `create_portals` and `create_servers` dropped the `id` you choose for
the new MCP portal or server, so Cloudflare rejected the request. They now take
`id` as a required argument.
