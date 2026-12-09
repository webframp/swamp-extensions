# @webframp/gitlab-review

AI-assisted GitLab merge request review. Fetches diffs, stores versioned review
drafts, gates on human approval, and posts comments via the GitLab REST API. No
CLI dependencies. Designed to run from an agent harness with
`@dougschaefer/writing-voice` for tone-consistent output.

## Prerequisites

- GitLab personal access token with `api` scope
- A swamp vault to store the token

## Installation

```bash
swamp extension pull @webframp/gitlab-review
```

## Setup

```bash
# Create a vault for GitLab credentials
swamp vault create local_encryption gitlab

# Store your token (prompts; the value never touches shell history)
swamp vault put gitlab TOKEN
# ...or pipe it from another secret store, e.g.
#   op read "op://Private/GitLab/token" | swamp vault put gitlab TOKEN

# Create the model instance
swamp model create @webframp/gitlab-review mr-reviewer
```

Edit the model definition to wire the vault:

```yaml
globalArguments:
  host: git.example.org
  token: ${{ vault.get("gitlab", "TOKEN") }}
```

## Methods

| Method                  | Description                                            | Inputs                                                                  |
| ----------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------- |
| `get_mr_diff`           | Fetch MR metadata and file diffs                       | `project`, `iid`                                                        |
| `analyze`               | Store a review draft                                   | `project`, `iid`, `body`, `expectedHeadSha?`                            |
| `edit_draft`            | Revise draft (new version, history retained)           | `project`, `iid`, `body`, `expectedHeadSha?`                            |
| `update_review`         | Edit an existing MR comment in place                   | `project`, `iid`, `noteId`                                              |
| `approve_mr`            | Approve MR without commenting                          | `project`, `iid`                                                        |
| `unapprove_mr`          | Remove approval (request changes)                      | `project`, `iid`                                                        |
| `post_review`           | Post draft as comment, optionally approve              | `project`, `iid`, `action?`                                             |
| `post_line_comment`     | Post a comment positioned on a file/line in the diff   | `project`, `iid`, `body`, `newPath`, `newLine?`, `oldPath?`, `oldLine?` |
| `post_discussion`       | Open a general resolvable thread (no diff position)    | `project`, `iid`, `body`                                                |
| `post_inline_review`    | Post SHA-bound, changed-line-validated inline comments | `project`, `iid`, `expectedHeadSha`, `comments`, `action`               |
| `get_head_sha`          | Fetch the MR's head/base/start SHAs                    | `project`, `iid`                                                        |
| `analyze_line_comments` | Store a draft of file/line comments                    | `project`, `iid`, `comments`, `expectedHeadSha?`                        |
| `edit_line_comments`    | Replace the line-comment draft (new version)           | `project`, `iid`, `comments`, `expectedHeadSha?`                        |
| `post_line_comments`    | Post the line-comment draft via `post_inline_review`   | `project`, `iid`, `action`                                              |
| `reply_to_discussion`   | Reply to a thread, optionally resolve or reopen it     | `project`, `iid`, `discussionId`, `body`, `resolved?`                   |
| `get_discussions`       | Read threads (≤5000, sets `truncated`) with notes      | `project`, `iid`, `noteIds?`                                            |
| `get_approvals`         | Read approvers and the token's username                | `project`, `iid`                                                        |
| `check_draft_ready`     | Fail while the review draft is empty or a placeholder  | `project`, `iid`, `placeholder?`                                        |

The `action` parameter on `post_review` accepts: `comment` (default), `approve`,
or `request_changes`.

`post_line_comment` requires at least one of `newLine` (added/changed lines) or
`oldLine` (deleted lines); `oldPath` defaults to `newPath` when omitted.

`post_discussion` covers review points that don't sit on a changed line: a stale
doc outside the diff, a file the MR should also touch, a commit-type nit. Each
call opens its own resolvable thread, so the author can resolve points one by
one. `post_review`, by contrast, posts a single note that cannot be resolved.
The method records each thread under a key derived from a SHA-256 of the body
(line endings normalised, trailing whitespace trimmed) and the exact `project`
string and `iid`. It skips posting when a thread with the same body is already
recorded for that MR, so a retry after a successful post does not open a
duplicate. Two cases still can:

- GitLab accepts the POST but the call fails before the record is written (an
  unparseable or unexpected response, or a client-side failure after the request
  was sent). Check the MR before retrying.
- The same MR is addressed under a different `project` spelling (other casing,
  or the numeric project ID). Use one spelling consistently.

Posting an identical body twice on purpose is not possible while the record is
retained (30 days).

`get_mr_diff` records the head, base, and start SHAs its diff was taken at
(`diffRefs`). `analyze_line_comments` and `edit_line_comments` check each
comment against that snapshot when the draft is stored, and record the
snapshot's head in the draft. A duplicate position, an unchanged line, a closed
MR, or a snapshot without `diffRefs` fails while the draft is being edited, not
after approval. `post_line_comments` posts the draft through
`post_inline_review` at the head the draft recorded. `post_inline_review`
rejects an `expectedHeadSha` other than the one the current snapshot recorded,
and one that is no longer the MR's live head. So a push after the draft was
written fails the post, even if `get_mr_diff` has run again since. After a push,
re-run `get_mr_diff`, review the new diff, and store the draft again with
`edit_line_comments`, passing the new `mrDiff.diffRefs.headSha` as
`expectedHeadSha`; `get_head_sha` alone refreshes nothing.

`post_inline_review` skips a position it already posted at the same head. If
that position's body has changed since, it fails before posting anything rather
than dropping the edit; change a posted note in GitLab. For a renamed file it
sends the file's old path as the old side of the position.

`post_line_comments` reads the draft by instance name rather than through
workflow inputs, so a draft revised with `edit_line_comments` while a workflow
waits at a manual approval step is the one that gets posted. It fails when no
draft exists. An empty draft posts nothing with `action: comment`, but still
fails if the MR head moved since the draft was stored, and is rejected with
`action: request_changes`; use `unapprove_mr` to request changes without line
comments. `check_draft_ready` reads `reviewDraft` the same way and fails while
the body is empty or equals `placeholder` (default `Placeholder`, the body the
approval-gate workflow below stores), so a workflow can stop before
`post_review` posts placeholder text. Drafts hold at most 50 line comments, the
most `post_inline_review` accepts in one call.

`reply_to_discussion` skips posting when the body matches the most recent reply
it recorded for that thread (line endings and trailing whitespace are ignored),
then applies `resolved` if it is set. The reply is recorded before the thread is
resolved, so retrying after a failed resolve does not post the reply twice. As
with `post_discussion`, a retry can still post twice if GitLab accepts the reply
but the response cannot be read; check the thread before retrying. Pass
`repeat: true` to post a body that matches the last recorded reply on purpose,
such as the same answer in a later review round. `discussionId` must be GitLab's
40-character hex discussion ID. The method does not require an open MR, so
threads can be followed up after a merge. `get_discussions` is read-only and
reads at most 5000 threads (50 pages of 100); `truncated` is `true` when the MR
has more. A thread counts as resolved only when every resolvable note in it is,
as in GitLab. Each thread's position keeps both sides (`newPath`/`newLine`,
`oldPath`/`oldLine`), so threads on removed lines can be located. With `noteIds`
it keeps only the threads that contain those notes, fails if any note is
missing, and stores the subset under its own instance name with `noteIds` set,
so it never replaces the full snapshot.

## Resources

| Resource           | Description                           | Retention        |
| ------------------ | ------------------------------------- | ---------------- |
| `mrDiff`           | MR metadata and file diffs            | 7d, 5 versions   |
| `reviewDraft`      | Draft comment (editable)              | 7d, 10 versions  |
| `reviewPosted`     | Record of posted comments             | 30d, 5 versions  |
| `lineComment`      | Record of diff-positioned comments    | 30d, 20 versions |
| `discussionThread` | Record of general resolvable threads  | 30d, 20 versions |
| `inlineReview`     | SHA-bound inline review evidence      | 30d, 20 versions |
| `headSha`          | MR head/base/start SHAs               | 7d, 5 versions   |
| `lineCommentDraft` | Draft file/line comments (editable)   | 7d, 10 versions  |
| `discussionReply`  | Record of replies to existing threads | 30d, 20 versions |
| `discussions`      | Snapshot of an MR's threads           | 7d, 10 versions  |
| `approvals`        | Approvers and the token's username    | 7d, 10 versions  |

The `reviewDraft` retains 10 versions. Compare drafts before approving:

```bash
diff <(swamp data get mr-reviewer reviewDraft-group~repo-123 --version 1 --json | jq -r '.content.body') \
     <(swamp data get mr-reviewer reviewDraft-group~repo-123 --version 3 --json | jq -r '.content.body')
```

## Writing Voice Setup

This extension produces better reviews when paired with
`@dougschaefer/writing-voice`. The voice profile tells the agent _how_ to write;
the extension handles _where_ the output goes.

### 1. Pull and create a voice instance

```bash
swamp extension pull @dougschaefer/writing-voice
swamp model create @dougschaefer/writing-voice voice
```

### 2. Configure globalArguments

Edit the model YAML (`models/@dougschaefer/writing-voice/<uuid>.yaml`):

```yaml
globalArguments:
  organizationName: "Your Org"
  voiceIdentity: |
    Direct, technically grounded. Questions over directives.
    Acknowledge good work plainly. State opinions with evidence.
  tiers:
    - name: technical-review
      description: "Substantive code review"
      register: polished
  proseRules: |
    - Questions over directives: "Is there a reason...?" not "You should..."
    - No em-dashes. Period and new sentence.
    - No filler phrases. Cut "in terms of", "the fact that", "in order to".
    - If a sentence exceeds 25 words, split or cut.
    - Match feedback length to observation weight.
  positioningFramework: "Reviews share knowledge, not gatekeep."
  documentTypes:
    - name: code-review
      defaultTier: technical-review
      structure: "Observations → Suggestions with rationale → Scoped verdict"
  audiences:
    - name: engineering-peers
      readingFor: "Actionable feedback"
      depthLevel: technical
      guidance: "Assume stack familiarity. Probe intent."
  antiPatterns: []
  killList:
    - "LGTM"
    - "nit:"
    - "maybe consider"
    - "leverage"
    - "utilize"
```

### 3. Add reference documents (exemplars)

Paste your own past review comments as calibration:

```bash
swamp model method run voice add-reference \
  --input name=short-approval \
  --input content="ok by me for testing, curious to see how useful this is"

swamp model method run voice add-reference \
  --input name=scoped-approval \
  --input content="This is fine for now, but let's keep a close eye on the cost growth."
```

Reference documents anchor the voice in your actual cadence. They correct
residual AI tells more effectively than rules alone.

### 4. Add anti-patterns as you notice them

```bash
swamp model method run voice add-anti-pattern \
  --input name=em-dash-overuse \
  --input description="Em-dashes used as a crutch for parenthetical asides" \
  --input wrong="The matching heuristics — the confidence-tier approach — are right." \
  --input right="The matching heuristics are the right call. The confidence tiers help." \
  --input explanation="Break into two sentences. Em-dashes signal uncommitted thoughts."
```

## Workflow: Review with Approval Gate

Create a workflow that fetches the diff, loads the voice profile, generates a
draft, waits for human approval, then posts:

```yaml
name: mr-review
inputs:
  properties:
    project: { type: string }
    iid: { type: integer }
    action: {
      type: string,
      enum: [comment, approve, request_changes],
      default: approve,
    }
  required: [project, iid]
jobs:
  - name: review
    steps:
      - name: fetch-voice
        task: { type: model_method, modelIdOrName: voice, methodName: get }
      - name: fetch-diff
        task:
          type: model_method
          modelIdOrName: mr-reviewer
          methodName: get_mr_diff
          inputs: { project: "${{ inputs.project }}", iid: "${{ inputs.iid }}" }
      - name: analyze
        dependsOn: [
          { step: fetch-diff, condition: { type: succeeded } },
          { step: fetch-voice, condition: { type: succeeded } },
        ]
        task:
          type: model_method
          modelIdOrName: mr-reviewer
          methodName: analyze
          inputs: {
            project: "${{ inputs.project }}",
            iid: "${{ inputs.iid }}",
            body: "Placeholder",
          }
      - name: approval-gate
        dependsOn: [{ step: analyze, condition: { type: succeeded } }]
        task: {
          type: manual_approval,
          prompt: "Review draft. Use edit_draft to revise, then approve.",
          timeout: 86400,
        }
      - name: check-draft
        dependsOn: [{ step: approval-gate, condition: { type: succeeded } }]
        task:
          type: model_method
          modelIdOrName: mr-reviewer
          methodName: check_draft_ready
          inputs: { project: "${{ inputs.project }}", iid: "${{ inputs.iid }}" }
      - name: post-review
        dependsOn: [{ step: check-draft, condition: { type: succeeded } }]
        task:
          type: model_method
          modelIdOrName: mr-reviewer
          methodName: post_review
          inputs: {
            project: "${{ inputs.project }}",
            iid: "${{ inputs.iid }}",
            action: "${{ inputs.action }}",
          }
```

To gate line comments the same way, add steps that store a draft before the gate
and post it after. An agent fills the draft with `edit_line_comments`, passing
the diff's `diffRefs.headSha` as `expectedHeadSha`, while the workflow waits.
Post the line comments before `post_review`: `post_line_comments` fails if the
MR was pushed to while the workflow waited, even when the draft is empty, and
that failure stops `post_review`. `analyze` and `edit_draft` record the
snapshot's head in `reviewDraft`. Pass the head you read,
`mrDiff.diffRefs.headSha`, as `expectedHeadSha` to `analyze`, `edit_draft`,
`analyze_line_comments`, and `edit_line_comments`: the write fails if
`get_mr_diff` has since moved the snapshot to a head you did not read.
`edit_draft` and `edit_line_comments` called without `expectedHeadSha` keep the
head the existing draft recorded, and fail if the snapshot has moved past it, so
a revision never silently rebinds a draft to unreviewed code. `analyze` and
`analyze_line_comments` start a fresh draft and bind whatever they are given to
the current head, so use them for placeholders and first drafts, and pass
`expectedHeadSha` when the content was written against a diff you read.
`post_review` with `action: approve` fails before posting anything when that
head differs from the current snapshot's or from the MR's live head, and sends
the head to GitLab as `sha`, so GitLab itself refuses (409) a head that moves in
between. `approve_mr` sends the snapshot's head the same way.

```yaml
- name: analyze-lines
  dependsOn: [{ step: fetch-diff, condition: { type: succeeded } }]
  task:
    type: model_method
    modelIdOrName: mr-reviewer
    methodName: analyze_line_comments
    inputs: {
      project: "${{ inputs.project }}",
      iid: "${{ inputs.iid }}",
      comments: [],
    }
# Make approval-gate depend on analyze-lines as well as analyze, and
# post-review depend on post-lines instead of check-draft.
- name: post-lines
  dependsOn: [{ step: check-draft, condition: { type: succeeded } }]
  task:
    type: model_method
    modelIdOrName: mr-reviewer
    methodName: post_line_comments
    inputs: {
      project: "${{ inputs.project }}",
      iid: "${{ inputs.iid }}",
      action: comment,
    }
```

To retry after a failed step, resume the suspended or failed run rather than
starting a new one. A new run's `analyze` and `analyze-lines` steps store fresh
placeholder drafts over the ones edited at the gate.

## Driving Reviews from an Agent Harness

The workflow above provides structure, but the AI analysis itself happens in the
agent session. Here are prompts for driving the full cycle:

### Full review (workflow-based)

```
Review MR !42 in myorg/myapp. Run the mr-review workflow, then when it
suspends at the approval gate, read the diff data, generate a review using
the voice profile, store it via edit_draft with expectedHeadSha set to the
diff's diffRefs.headSha, and tell me when it's ready for my approval.
```

### Quick review (no workflow, direct methods)

```
Fetch the diff for myorg/myapp MR !2, review the code changes,
write your review following the voice profile, and store it via edit_draft
with expectedHeadSha set to the diff's diffRefs.headSha. Do not post until
I approve.
```

### Revise a draft

```
Read the current review draft for myorg/myapp MR !42. The tone is too
formal in the third paragraph. Rewrite that section to be more direct,
then store via edit_draft with expectedHeadSha set to the draft's headSha
(omit it if the draft has none).
```

### Post after review

```
The draft for myorg/myapp MR !2 looks good. Post it and approve.
```

```bash
swamp model method run mr-reviewer post_review \
  --input project=myorg/myapp --input iid=2 --input action=approve
```

### Post individual resolvable points

```
For myorg/myapp MR !2, post each review point as its own thread and put the
overall summary in the draft.
```

```bash
swamp model method run mr-reviewer post_discussion \
  --input project=myorg/myapp --input iid=2 \
  --input body="docs/setup.md still describes the old flag; update it too."
```

### Update an already-posted comment

```
Update note 12345 on myorg/myapp MR !2 with the current draft.
```

```bash
swamp model method run mr-reviewer update_review \
  --input project=myorg/myapp --input iid=2 --input noteId=12345
```

## Troubleshooting

### `post_review` with `approve` posts the note even if approval fails

The method posts the review comment first, then attempts to approve. If the
approve call fails (insufficient permissions, MR already merged), the note
remains on GitLab. The error propagates to the caller, but the comment cannot be
automatically retracted.

### Large diffs may be truncated

The `get_mr_diff` method uses `access_raw_diffs=true` to request all changes in
a single response. If GitLab's internal diff limit is exceeded, the `truncated`
field in the output is `true`. The extension does not paginate across multiple
diff pages.

### `unapprove_mr` treats 404 as success

When removing an approval that does not exist (caller never approved), the
method returns `{ removed: false }` instead of throwing. This is intentional
idempotency — repeated unapprove calls are safe.

### No `list_mr_notes` method in this extension

The `review-commands` workflow references `mr-reviewer get_mr_diff` (this
extension) and `gitlab list_mr_notes` (the separate `@webframp/gitlab`
extension). Both model instances must be configured for the review workflow to
function.

### Token requires `api` scope

The `PRIVATE-TOKEN` header is used for both REST and GraphQL. Minimum scope is
`api` for full functionality (read diffs, post notes, approve/unapprove). A bad
or expired token produces a generic HTTP status error on first API call.

### No retry or rate-limit handling

All HTTP requests fail immediately on non-2xx. GitLab rate limits propagate as
thrown errors without backoff.

## License

Apache-2.0
