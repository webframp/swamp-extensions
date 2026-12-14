## 2026.12.14.1

**Fixed:** `create_source` and
`create_cloudflare_images_sourcingkit_precheck_source_connectivity` sent the
storage `secret` (the bucket credentials) as an empty object, so Cloudflare
never received them. `update_image` sent `metadata` as an empty object the same
way. All three now reach the API as given. `secret` stays marked sensitive: pass
it with a `vault.get` expression.
