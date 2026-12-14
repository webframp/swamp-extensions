## 2026.12.14.1

**Fixed:** `aig_billing_set_topup_config` always sent an empty body, because
Cloudflare declares its body as a choice of two shapes the generator turned into
an argument schema with no fields. It now takes a `body` argument with `amount`
and `threshold`, plus `payment_method_id` and `setup_idempotency_key` when a
payment method is being set up. Nothing else changed.
