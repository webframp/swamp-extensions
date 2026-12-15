## 2026.12.15.1

**Fixed:** `aig_billing_set_topup_config` always sent an empty body, because
Cloudflare declares its body as a choice of two shapes the generator turned into
an argument schema with no fields. It now takes a `body` argument with `amount`
and `threshold`, plus `payment_method_id` and `setup_idempotency_key` when a
payment method is being set up.

**Fixed:** `workers_ai_post_run_model` sent the wrong body for most requests,
because the body matched an earlier model's shape and was reduced to that
shape's fields. Chat and summarization requests were sent as `{}`. A
text-generation request lost `max_tokens` and gained image settings
(`guidance: 7.5`, `num_steps: 20`, `strength: 1`). A translation request lost
`source_lang` and `target_lang`. Every body now reaches the model as given,
including `messages`, `max_tokens`, `target_lang` and
`response_format.json_schema`, and swamp adds no defaults; the model applies its
own.

**Fixed:** `create_workers_ai_post_run_generic` always sent an empty `input`,
and the `conditions` of dynamic routes arrived empty. Both now reach the API as
given.

**Fixed:** `create_ai_search_namespace_instance_chat_completion` and
`create_ai_search_namespace_multi_instance_chat_completion` dropped every
argument the spec does not list but the API accepts, such as `temperature` and
`max_tokens`. They now send them, and so do the four AI Search chat and search
methods for undeclared keys inside each of `messages` (such as a message's
`name`) and inside `metadata.created_from_emdash_plugin` on `create_instance`
and `update_instance`.

**Fixed:** `create_gateway` and `create_instance` dropped the `id` you choose
for the new gateway or AI Search instance, so Cloudflare rejected the request.
They now take `id` as a required argument.
