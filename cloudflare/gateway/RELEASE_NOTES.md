## 2026.12.15.1

**Added:** Gateway lists can now be created, replaced, patched and deleted:
`zero_trust_lists_create_zero_trust_list`,
`zero_trust_lists_update_zero_trust_list`,
`zero_trust_lists_patch_zero_trust_list` and
`zero_trust_lists_delete_zero_trust_list`. PAC files gain
`zero_trust_gateway_pacfiles_list` and `zero_trust_gateway_pacfiles_update`. The
generator used to drop any endpoint whose method name was already taken by
another one, without a warning. It now names such an endpoint after its
Cloudflare operationId, and fails instead of dropping one. Existing method names
are unchanged.

**Changed:** Regenerated from the Cloudflare API schema pinned in #582, which
this extension had not been regenerated from until now. Response schemas gain
optional fields such as `region`, `regions` and `dns64_enabled`. The lists,
locations, proxy endpoints and rules list methods gain `filter`, `search`,
`order_by` and `direction` arguments, and certificate creation gains `region`.
Descriptions follow Cloudflare's current wording.
