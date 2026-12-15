## 2026.12.15.1

**Fixed:** `create_signed_url_tokens_for_videos` dropped the optional `id` of
the signing key to use, so a token could never be signed with a key you chose.
It now takes `id`, alongside `pem`.
