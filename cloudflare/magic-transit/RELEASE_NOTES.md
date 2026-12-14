## 2026.12.14.1

**Added:** Eight Magic Connector endpoints that had no method:
`mconn_connector_interrupts_list`, `mconn_connector_interrupts_create`,
`mconn_connector_telemetry_events_list`, `mconn_connector_telemetry_events_get`,
`mconn_connector_telemetry_events_latest_get`,
`mconn_connector_telemetry_snapshots_list`,
`mconn_connector_telemetry_snapshots_get` and
`mconn_connector_telemetry_snapshots_latest_get`. The generator used to drop any
endpoint whose method name was already taken by another one, without a warning.
It now names such an endpoint after its Cloudflare operationId, and fails
instead of dropping one. Existing methods are unchanged.

**Fixed:** `create_magic_ipsec_tunnels_set_pre_shared_keys_for_ipsec_tunnels`
named its stored instance by a hash that included each tunnel's `psk`. The hash
now leaves the pre-shared keys out.
