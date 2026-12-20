## 2026.12.20.1

**Added:** Initial release. A stagecraft tracker (contract version 1) that keeps
work items as GitLab issues in one project: `describe` and `operate` with
fetch_issue, create, comment, set_status, relate, unrelate and assign.
Statuses are scoped labels plus issue state; `related_to` and `blocked_by` are
GitLab issue links, and `parent_of` and `duplicate_of` are `relates_to` links
typed by a record the tracker keeps per link. The tracker enforces every
stagecraft relation rule, within one instance's link records.

A pair that is already linked keeps its GitLab link: a relation added to it
goes into the link's record, so no failed create can drop the relations
already delivered on the pair. A blocking link falls back to `relates_to`
only when GitLab refuses it with a 400 or 422, never on an outage or timeout.

Lines that start with `/` in comments and new issue descriptions are escaped,
so GitLab runs none of them as a quick action. GitLab refusing a request as it
stands (400, 409, 422, or a failed create) is `invalid`, so stagecraft's
publish sweep goes on past it. A timeout or 5xx is `upstream`. An id of 0, or
one beyond 2^53, is `not_found`.

**Upgrade note:** Requires `@webframp/gitlab` 2026.12.20.1 or later (issue
lookup by global id and the issue link methods), and a `@webframp/gitlab`
instance for the tracker's `gitlab` argument.
