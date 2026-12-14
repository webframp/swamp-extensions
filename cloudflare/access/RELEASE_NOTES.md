## 2026.12.14.1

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
application, policy or identity provider, typed by its kind.

**Changed:** An identity provider's `config`, which holds its `client_secret`,
is marked sensitive as a whole: pass it with a `vault.get` expression. Swamp
redacts the entire `config`, not only the secret inside it.
