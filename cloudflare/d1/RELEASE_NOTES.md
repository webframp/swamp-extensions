## 2026.12.15.1

**Added:** `d1_undelete_database` restores a deleted database
(`POST /accounts/{account_id}/d1/database/{database_id}/undelete`). The
generator used to drop any endpoint whose method name was already taken by
another one, without a warning. It now names such an endpoint after its
Cloudflare operationId, and fails instead of dropping one. Existing methods are
unchanged.
