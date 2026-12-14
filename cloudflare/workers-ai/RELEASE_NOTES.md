## 2026.12.14.1

**Fixed:** `aig_billing_set_topup_config` always sent an empty body, because
Cloudflare declares its body as a choice of two shapes the generator turned into
an argument schema with no fields. It now takes a `body` argument with `amount`
and `threshold`, plus `payment_method_id` and `setup_idempotency_key` when a
payment method is being set up.

**Fixed:** `workers_ai_post_run_model` sent `{}` for every chat,
text-generation, translation and summarization request, because the body matched
an earlier model shape that declares none of those fields. Every body now
reaches the model as given, including `messages`, `max_tokens`, `target_lang`
and `response_format.json_schema`. Swamp no longer adds another shape's
defaults, such as `num_steps: 20`, `guidance: 7.5` or `temperature: 0.6`; the
model applies its own.

**Fixed:** `create_workers_ai_post_run_generic` always sent an empty `input`,
and the `conditions` of dynamic routes arrived empty. Both now reach the API as
given.
