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
