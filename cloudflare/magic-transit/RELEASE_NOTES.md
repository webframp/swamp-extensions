## 2026.12.15.1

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
recorded its `psks` argument, which holds each tunnel's pre-shared key, as
given, and named its stored instance by a hash that included the keys. `psks` is
now marked sensitive, so pass it with a `vault.get` expression; swamp redacts
the whole list. The instance name is still a hash of the tunnel IDs, without the
keys.

**Fixed:** `update_multiple_gre_tunnels`, `update_multiple_interconnects` and
`update_multiple_ipsec_tunnels` always sent an empty body, because Cloudflare
declares it without fields. They now take the request as a required `body`
argument holding at least an `id`, and send it as given. The
`update_multiple_ipsec_tunnels` body can carry tunnel pre-shared keys, so it is
marked sensitive: pass it with a `vault.get` expression, and swamp redacts it
whole.
