## 2026.12.25.1

**Added:** A second model type, `@webframp/swamp-club/collective`, over Swamp
Club's Collective API. `list_collectives`, `get_collective`, `list_members`,
`list_invitations` and `list_extensions` record a collective's settings, roster
with a count by role, pending invitations and published extensions.
`transfer_ownership` hands the collective to an existing member, and refuses
unless `confirm` equals the collective slug.

**Not included:** inviting, removing a member, changing a role and cancelling an
invitation. Swamp Club accepts those only from a browser session, never from an
API key.

**Fixed:** `get_lab_issue_context` and `post_ripple` failed every run on current
swamp with `Unrecognized keys: "apiKey", "host", "maxComments"`. Swamp passes a
behavior's global arguments into each method's arguments, and both methods used
strict schemas that rejected them. They now accept those keys.

**Not offered, by choice:** PATCH settings, serve-instance, OAuth-client and
API-token endpoints, collective create and delete, and accepting or declining
invitations. The API accepts a bearer key for these, but they were left out of
this release.

**Upgrade note:** The Lab model moves to 2026.12.25.1 with an identity upgrade;
stored data schemas are unchanged.

## 2026.11.20.1

**Changed:** `labIssue` and `ripple` records now carry `durationMs` and
`collectedBy`; `ripple` also carries `fetchedAt`.

## 2026.11.03.1

**Changed:** Bump zod 4.6.5 → 4.6.7

## 2026.10.21.1

**Fixed:** The README's `swamp model create` example omitted the required
`apiKey` global argument and only said the key "should be supplied from a Swamp
vault". It now stores the key with `swamp vault put swamp-club API_KEY` and
wires it with `${{ vault.get("swamp-club", "API_KEY") }}`. The `apiKey` argument
now carries a description saying the same.

**Upgrade note:** Documentation only. No code, schema, or behavioral changes.
The model version moves to 2026.10.21.1 with an identity upgrade.
