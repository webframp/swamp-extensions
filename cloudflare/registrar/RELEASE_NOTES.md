## 2026.12.15.1

**Fixed:** `list`, `get`, `create`, `update`, `get_status` and
`get_update_status` called Cloudflare's Registrar sandbox
(`/accounts/{account_id}/registrar-sandbox/...`) instead of the live Registrar
API. So `create` could not register a real domain, and the others could not see
or change domains on the account. They now call the live
`/accounts/{account_id}/registrar/...` endpoints (#594).

**Added:** Live endpoints that had no method:
`registrar_domain_registration_list`, `registrar_domain_registration_get`,
`registrar_domain_transfer_in_create` (start an inbound transfer) and
`registrar_domain_transfer_get_status`.

**Added:** Every sandbox endpoint, under names that say so:
`sandbox_registrar_extension_list`, `sandbox_registrar_extension_get`,
`sandbox_registrar_domain_registration_list`,
`sandbox_registrar_domain_registration_get`,
`sandbox_registrar_domain_registration_create`,
`sandbox_registrar_domain_registration_update`,
`sandbox_registrar_domain_registration_get_status` and
`sandbox_registrar_domain_registration_get_update_status`.
`create_sandbox_registrar_domain_discovery_check` and
`get_sandbox_registrar_domain_discovery_search` keep their names.

**Fixed:** The domain's EPP/authorization code (`auth_code`) in
`create_registrar_domain_discovery_transfer_check` was a plain argument, so it
was recorded in cleartext. It is now marked sensitive (pass it with a
`vault.get` expression), as it is in the new
`registrar_domain_transfer_in_create`.

**Fixed:** `contacts` on `create`, `registrar_domain_transfer_in_create` and
`sandbox_registrar_domain_registration_create` was an empty object, so any
registrant or other contact you passed was silently dropped and Cloudflare used
the account's default address-book entry. Contacts now reach the API as given.

**Fixed:** `create_registrar_domain_discovery_transfer_check` named its stored
instance by a hash that included each domain's `auth_code`. The hash now leaves
the code out.

**Changed:** Every sandbox method's description now ends in "(sandbox)".

**Changed:** The six methods above now act on the live account. If you used them
to test an integration against the sandbox, switch to the `sandbox_registrar_*`
methods: `create` now registers, and bills for, a real domain.

**Upgrade note:** Resources that earlier versions stored under `list`, `get`,
`create`, `update`, `get_status` and `get_update_status` came from the sandbox.
Run the methods again to replace them with live data.
