## 2026.12.14.1

**Added:** `queues_purge_get` reads a queue's purge status
(`GET /accounts/{account_id}/queues/{queue_id}/purge`). The generator used to
drop any endpoint whose method name was already taken by another one, without a
warning. It now names such an endpoint after its Cloudflare operationId, and
fails instead of dropping one. Existing methods are unchanged.
