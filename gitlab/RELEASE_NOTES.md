## 2026.12.20.1

**Added:** `list_issue_links`, `create_issue_link` and `delete_issue_link`
methods over GitLab's issue links API. `list_issue_links` reports each linked
issue with the link's id and its type as read from the queried issue
(`relates_to`, `blocks` or `is_blocked_by`). `create_issue_link` links two
issues and reports the link id and the type GitLab stored (GitLab without
blocking-issue support may store `relates_to`). It finds the new link's id on
GitLab Premium, which stores `is_blocked_by` as a reversed `blocks` link. If
GitLab creates the link but reading it back fails, the error says the link
exists and points to `list_issue_links`. A link type other than these three,
or a link that names no project, fails `list_issue_links` instead of being
reported with a guessed value. New
resources: `issueLinks`, `issueLink`, `issueLinkDeleted`.

**Added:** `get_issue` also finds an issue by its global id (`id`: a positive
number or `gid://gitlab/Issue/<n>`) instead of `project` + `iid`. It takes one
form or the other, not both. The `issueDetail`
resource from `get_issue`, `create_issue` and `update_issue` gains optional
`id` (global id), `reference` (full reference, e.g. `group/project#12`) and
`assignees` (usernames).

**Added:** `list_issue_notes` takes `limit` (default 50, as before; max 1000)
and reads pages of 100 up to it, so `truncated` now means more notes exist
beyond `limit`. Each note carries `system` (true for GitLab's own notes:
label, state and link changes).

**Changed:** `list_issue_notes` on an issue or project GitLab cannot find, or the token
cannot read, now fails and says which, instead of writing an empty notes
list.

**Changed:** Every GitLab request now has a 120-second deadline, response body
included; `get_job_log` allows 10 minutes for a large trace. A stalled
instance fails the method with `no response within 120s`, naming the request,
instead of holding the model's lock indefinitely. Methods that make many
requests stop at the first timeout instead of waiting out each one:
`unassign_from_issues`, `unassign_from_mrs`, `remove_mr_reviewers` and
`mark_todos_done` record the remaining items as not attempted, and `get_file`
stops probing refs. `retry_pipeline` retries nothing if reading the pipeline
chain times out, and a timeout during the retries stops them and records the
remaining jobs as not attempted. `create_pipeline_schedule` reports the unset
variables with the schedule id.

**Upgrade note:** Additive. No `globalArguments` change; existing resource
schemas gain only optional fields. The model version moves to 2026.12.20.1
with an identity upgrade. `@webframp/stagecraft/gitlab-tracker` depends on
this release.
