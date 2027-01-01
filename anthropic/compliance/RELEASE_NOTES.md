## 2026.12.31.1

**Added:** Three artifact methods, for finding and recovering someone's work
when they leave a team without sharing it.

- `list_artifacts` reads `GET /v1/compliance/apps/code/artifacts` and stores an
  `artifacts` resource: each artifact's name, type, owner, `read_mode`, a
  `shared` flag, the published version, `updated_at`, and recent versions. It
  takes `users` as user IDs or email addresses (emails are resolved through the
  directory; an unknown email throws rather than listing everyone), an
  `updated_at` window, and `max_pages`. It follows `next_page` past empty pages
  and sets `has_more` when the page cap stops it.
- `list_chat_artifacts` reads the chats of up to 10 users and each chat's
  messages, and stores a `chatArtifacts` resource: every artifact generated in
  those chats with its title, type, chat, the chat's `deleted_at`, and every
  version ID. A chat whose messages cannot be read is listed in `chats_failed`
  and sets `has_more`; the run fails only when no chat could be read.
- `download_artifacts` downloads up to 50 artifacts in one run, by `cart_...` ID
  (ZIP by default, or one `version_id`) or by `claude_artifact_version_...` ID,
  and stores each as an `artifactContent` file (`content-<id>`, or
  `content-<id>-v-<version>` for a version). It asks for
  `Accept-Encoding: identity`. A body shorter than `Content-Length`, or one
  whose MD5 does not match `Content-MD5`, records that artifact as failed; a
  gzip or deflate body the server sends anyway is decoded after those checks.
  The `artifactDownloads` resource lists every outcome. The run fails only when
  nothing downloads.

A listing narrowed by a time filter is stored under its own instance name, so it
never replaces the full inventory.

All three only read from Anthropic. The Compliance API has no call that shares
an artifact or changes its owner.

**Upgrade note:** Existing resources are unchanged. Adds a pinned
`jsr:@std/crypto@1.0.5` import for MD5.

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
