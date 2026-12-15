## 2026.12.15.1

**Fixed:** `patch_discovered_operations` always sent `PATCH {}`, because
Cloudflare declares its body as a map of operation IDs without fixed fields. It
now takes the map as a `body` argument
(`{"<operation_id>": {"state": "review"}}`) and sends it as given.
