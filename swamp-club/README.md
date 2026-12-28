# Swamp Club Lab adapter

`@webframp/swamp-club` is deliberately narrow: it reads one Lab issue into
versioned Swamp data and posts an already-approved acknowledgement ripple. It
does not invoke or replace `@swamp/issue-lifecycle`.

Store the Swamp Club API key in a swamp vault and reference it with a
`vault.get` expression; never pass the literal value. Any vault type works —
`local_encryption`, or an extension such as `@webframp/pass`,
`@webframp/gopass`, `@webframp/hashicorp-vault` or `@webframp/macos-keychain`.

```bash
swamp vault create local_encryption swamp-club   # once, if you have no vault yet
swamp vault put swamp-club API_KEY               # prompts; the value never touches shell history
swamp model create @webframp/swamp-club lab \
  --global-arg host=swamp-club.com \
  --global-arg 'apiKey=${{ vault.get("swamp-club", "API_KEY") }}'
swamp model method run lab get_lab_issue_context --input issueNumber=2068
```

`post_ripple` accepts exact approved text and records the returned remote
comment identifier.

```bash
swamp model method run lab post_ripple --input issueNumber=2068 --input body='Linked issue: https://github.com/webframp/swamp-extensions/issues/1' --input idempotencyKey=triage-example
```

## Collectives

`@webframp/swamp-club/collective` reads one collective through Swamp Club's
Collective API: its settings, its roster, its pending invitations and its
published extensions. It can also hand ownership to an existing member. Each
behavior manages the one collective named by its `collective` global argument.

```bash
swamp model create @webframp/swamp-club/collective twonines \
  --global-arg collective=twonines \
  --global-arg 'apiKey=${{ vault.get("swamp-club", "API_KEY") }}'
swamp model method run twonines list_members
```

| Method               | What it records                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `list_collectives`   | Every collective the key can act on, with your role in each.                                        |
| `get_collective`     | Description, privacy settings, member count and creation date.                                      |
| `list_members`       | One row per operative (username, name, role, join date), the total, and a count by role. No emails. |
| `list_invitations`   | Pending invitations with the username or email the inviter typed. Needs owner or admin.             |
| `list_extensions`    | Every extension published under the collective's namespace, paged to the end.                       |
| `transfer_ownership` | Makes an existing member the owner. Previous owners become admins.                                  |

`transfer_ownership` cannot be undone by the caller, so it refuses unless
`confirm` equals the collective slug. It also checks the roster first and
refuses a non-member or the current owner without sending anything:

```bash
swamp model method run twonines transfer_ownership \
  --input username=new-owner --input confirm=twonines
```

### What this model cannot do

Swamp Club accepts membership writes only from a signed-in browser session.
Inviting, removing a member, changing a role and cancelling an invitation all
refuse any API key or collective token, so this model leaves them out. Make
those changes on the collective's page at swamp-club.com.

The API does accept an API key for some operations this model leaves out:
changing settings (description, privacy, issue and member visibility), listing
`swamp serve` instances, OAuth clients and collective API tokens, creating and
deleting a collective, and accepting or declining an invitation. Use
`swamp auth token` for collective API tokens.
