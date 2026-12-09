## 2026.12.09.1

**Added:** Methods for review follow-up and for editing line comments at an
approval gate, in a new `inline.ts` model file:

- `get_head_sha` returns the MR's current head, base, and start SHAs.
- `analyze_line_comments` and `edit_line_comments` store and revise a draft of
  up to 50 file/line comments, like `analyze` and `edit_draft` do for the review
  body. Each comment is checked against the `mrDiff` snapshot when it is stored,
  so a duplicate or an unchanged line fails before the approval gate, and the
  draft records the snapshot's head.
- `post_line_comments` posts that draft through `post_inline_review` at the head
  the draft recorded, so a push after the draft was written fails the post. It
  reads the draft by instance name, so edits made while a workflow waits at a
  manual approval step are picked up after resume. It fails when no draft
  exists; an empty draft posts nothing with `action: comment` and is rejected
  with `action: request_changes`.
- `reply_to_discussion` replies to an existing thread and optionally resolves or
  reopens it. It skips a reply whose body matches the last one it recorded for
  the thread, including on a retry after the resolve step failed. It works on
  closed and merged MRs and requires GitLab's 40-character hex discussion ID.
- `get_discussions` reads the threads on an MR with notes, authors, resolved
  state, and position, optionally narrowed to given note IDs. It reads at most
  5000 threads and sets `truncated` when the MR has more. A filtered result is
  stored under its own instance name and does not replace the full snapshot.
- `get_approvals` reads who approved an MR and, as `currentUser`, which user the
  token belongs to.
- `check_draft_ready` fails while the review draft is missing, empty, or still a
  placeholder (default `Placeholder`), so a resumed workflow cannot post
  placeholder text.

**Changed:** `get_mr_diff` now records the head, base, and start SHAs its diff
was taken at, as `diffRefs`. `post_inline_review` rejects an `expectedHeadSha`
other than that recorded head. After a push, re-run `get_mr_diff`. Snapshots
taken by an earlier version have no `diffRefs` and keep the old behavior until
`get_mr_diff` runs again.

**Changed:** `post_inline_review` fails, before posting anything, when a
position it already posted at the same head now has a different body. Before, it
skipped the position and the edit was lost. Records written by an earlier
version have no body hash and are skipped as before.

**Changed:** The README's approval-gate workflow runs `check_draft_ready` before
posting, and shows how to gate line comments, posting them before `post_review`
so a push during the gate stops the approval.

**Fixed:** `post_inline_review` sent the new path as the old side of the
position for a comment on a renamed file. It now sends the file's old path.

**Upgrade note:** Additive only. `mrDiff` gains an optional `diffRefs` field and
`inlineReview` entries an optional `bodyHash`. New resources: `headSha`,
`lineCommentDraft`, `discussionReply`, `discussions`, `approvals`. The model
version moves to 2026.12.09.1 with an identity upgrade.

## 2026.11.03.1

**Changed:** Bump zod 4.6.5 → 4.6.7

## 2026.10.22.1

**Fixed:** `post_inline_review` always failed when run through swamp with
`Method arguments validation failed: Unrecognized keys: "host", "token"`. swamp
merges a definition's `globalArguments` under per-method arguments before
validating them, and the method's arguments schema was `.strict()`, so it
rejected the merged `host` and `token`. The arguments schema now strips unknown
keys like every other method in this extension. Each comment is still validated
strictly.

**Upgrade note:** No schema or behavioral changes beyond the fix. The model
version moves to 2026.10.22.1 with an identity upgrade.

## 2026.10.21.2

**Changed:** Documentation only: the setup example stored the token with
`echo "$GITLAB_TOKEN" | swamp vault put gitlab TOKEN`, which assumes the token
already sits in an environment variable. It now uses the interactive
`swamp vault put gitlab TOKEN` prompt, or a pipe from another secret store. The
`token` global argument description now says to supply it as
`${{ vault.get("gitlab", "TOKEN") }}` and never as a literal.

**Upgrade note:** No schema or behavioral changes. The model version moves to
2026.10.21.2 with an identity upgrade.
