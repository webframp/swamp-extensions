## 2026.12.15.1

**Fixed:** `create_hyperdrive` sent an `integration` body
(`{provider, database_id, ...}`) with `integration` emptied to `{}`, so a
configuration created through an integration partner never reached Cloudflare
intact. `integration` and `origin` now reach the API as given.

**Changed:** A configuration's `origin` argument, which holds the database
`password` and `access_client_secret`, is now marked sensitive as a whole on
create, update and patch: pass it with a `vault.get` expression. Swamp redacts
the entire `origin` value. Before, only the README mentioned the password and
the argument was recorded as given.
