## 2026.12.17.2

**Changed:** The config-snapshot report now includes the latest
`securityPosture` as a `securityPosture` key: `commentsStatus` and every control
sorted by `id`, with its section, setting, `status`, `rating`, current and
recommended values, and attestation state and time. It leaves out who attested
(`attested_by`), for the same reason the snapshot leaves out the user roster,
and `evaluatedAt`, which changes on every request. A posture whose `controls`
array is empty, is not an array, or has an entry without an `id` or `rating` is
left out, not exported as all-clear. The markdown summary counts controls by
rating and lists each control that is not `passed` or `descriptive`.

**Fixed:** In the settings, roles, groups, and organizations lists, a `null` or
other non-object entry, or a missing `name`, could make the whole report throw,
depending on where it sat in the list, so the export lost every section. Any
non-object entry now leaves out only its section and logs a warning naming it,
including the cases that used to be exported (such as a lone `null`). A missing
`name` now sorts as `""`, the value the model stores when the API omits one.

**Upgrade note:** Existing resources are unchanged. A snapshot export taken
after `sync_security_posture` has run gains the `securityPosture` key.

## 2026.12.17.1

**Added:** `sync_security_posture` method and `securityPosture` resource. The
method reads `GET /v1/compliance/organizations/{id}/security_posture` and stores
every Security Center control with its section, the effective setting it reads,
its current value, Anthropic's recommended value (`desired_state`), its `status`
and `rating`, and any attestation (state, time, and attesting user ID; the
endpoint never returns comment text). The request sends the
`anthropic-version: 2026-10-21` header this endpoint requires and no query
parameters. A 404 error explains that the Security posture page may be off for
the organization. A response with a missing or empty `controls` array, a control
without an `id` or `rating`, or a different `organization_id` than the one
requested throws instead of writing a posture that could read as all-clear.

**Changed:** Every Compliance API request now retries a 429, 503, or 504 up to 3
times. It waits for a `retry-after` given in seconds or as an HTTP-date (capped
at 60 seconds), or backs off 1, 2, then 4 seconds when the header is absent or
malformed. After the last retry the error says
`transient; gave up after 3 retries`. Other errors and network failures still
throw at once.

**Upgrade note:** Existing resources are unchanged. Methods that used to fail on
the first 429 or 503 now retry first. Each request can wait up to about 3
minutes before it fails, so a paginated method can take that long for every page
it reads.

## 2026.11.03.1

**Changed:** Bump zod 4.6.5 → 4.6.7

## 2026.10.21.1

**Changed:** Documentation only: the README, the registry description, and the
`complianceKey` global argument description no longer print a token-shaped key
prefix. The argument description now says to supply the key as
`${{ vault.get("anthropic", "COMPLIANCE_KEY") }}`. The README and the registry
Quick Start now create the vault if needed and store the key with the
interactive `swamp vault put anthropic COMPLIANCE_KEY` prompt before creating
the model.

**Upgrade note:** No code, schema, or behavioral changes. The model version
moves to 2026.10.21.1 with an identity upgrade.
