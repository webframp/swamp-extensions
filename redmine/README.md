# @webframp/redmine

Redmine issue tracker integration for swamp. Manage issues, projects, and
workflows through the Redmine REST API. Provides model methods for CRUD
operations on Redmine issues (themes, stories, tasks), project queries,
status/tracker/user lookups, and custom field access. Includes reports for flow
metrics (cycle time, lead time, throughput, WIP age) and sprint summaries, plus
a scaffold-story workflow for creating stories with child tasks.

## Prerequisites

- A running [Redmine](https://www.redmine.org/) instance with the REST API
  enabled
- A Redmine API key (found under My Account in Redmine)
- [swamp](https://github.com/systeminit/swamp) CLI installed

## Installation

```bash
swamp extension pull @webframp/redmine
```

## Usage

### Store the API key

Store the Redmine API key in a swamp vault and reference it with a `vault.get`
expression; never pass the literal value. Any vault type works —
`local_encryption`, or an extension such as `@webframp/pass`,
`@webframp/gopass`, `@webframp/hashicorp-vault` or `@webframp/macos-keychain`.

```bash
swamp vault create local_encryption redmine   # once, if you have no vault yet
swamp vault put redmine API_KEY               # prompts; the value never touches shell history
```

### Create a model instance

```bash
swamp model create @webframp/redmine tracker \
  --global-arg host=https://redmine.example.org \
  --global-arg 'apiKey=${{ vault.get("redmine", "API_KEY") }}' \
  --global-arg project=my-project
```

### List issues

```bash
swamp model method run tracker list_issues \
  --arg statusId=open \
  --arg sort=updated_on:desc
```

### Get a single issue with journals and children

```bash
swamp model method run tracker get_issue --arg issueId=1234
```

### List and download an issue's attachments

```bash
swamp model method run tracker list_attachments --arg issueId=1234
swamp model method run tracker download_attachments \
  --arg issueId=1234 \
  --arg contentTypePrefix=image/
```

`download_attachments` stores each file as `attachment-<issueId>-<attachmentId>`
in the `attachment` file spec. It writes the `attachments-<issueId>` resource
listing every attachment of the issue, whether or not the filter selected it,
with its `status` (`listed` after `list_attachments`; `downloaded`,
`not-selected`, `skipped-too-large` or `failed` after `download_attachments`).
`dataName` names the stored file only when `status` is `downloaded`; otherwise
it is `null`.

### Create an issue

```bash
swamp model method run tracker create_issue \
  --arg subject="Fix login timeout" \
  --arg trackerId=1 \
  --arg priorityId=2 \
  --arg description="Users report session timeouts after 5 minutes"
```

### Update an issue

```bash
swamp model method run tracker update_issue \
  --arg issueId=1234 \
  --arg statusId=3 \
  --arg notes="Moved to In Progress"
```

### Lookup methods

```bash
swamp model method run tracker list_statuses
swamp model method run tracker list_trackers
swamp model method run tracker list_projects
swamp model method run tracker list_users
swamp model method run tracker list_custom_fields
```

### Scaffold a story with the workflow

```yaml
# Run the scaffold-story workflow
swamp workflow run scaffold-story \
--input subject="Platform | Auth Service | Improve session handling" \
--input description="Reduce timeout errors by extending token TTL" \
--input tracker=Story
```

### Reports

After running a workflow that collects issue data, generate reports:

```bash
# Flow metrics: cycle time, lead time, throughput, WIP age
swamp report run @webframp/flow-metrics-report --workflow-run <run-id>

# Sprint summary: status, tracker, and assignee breakdowns
swamp report run @webframp/sprint-summary-report --workflow-run <run-id>
```

## Extension Contents

| Type     | Path                       | Description                            |
| -------- | -------------------------- | -------------------------------------- |
| Model    | `redmine/redmine.ts`       | Redmine issue tracker model            |
| Report   | `flow_metrics_report.ts`   | Cycle time, lead time, throughput, WIP |
| Report   | `sprint_summary_report.ts` | Sprint status and assignee breakdowns  |
| Workflow | `scaffold-story.yaml`      | Create a story with structured fields  |

## Troubleshooting

### Pagination caps at 500 items with no `truncated` field

All paginated methods (list_issues, list_time_entries, list_projects, etc.) are
capped at 500 items maximum. The output's `totalCount` reflects fetched count,
not the API's total. There is no `truncated` field — you cannot distinguish
"exactly 500 items exist" from "more than 500 were truncated."

### All errors throw after retries run out

A 429 or a 503 with `Retry-After` (any method), or a 502, 503 or 504 on a read,
is retried up to 4 times with backoff, honoring `Retry-After` (a `Retry-After`
over 300 seconds fails at once, and all retries of one request wait 300 seconds
in total at most); see
[Redirects, retries and timeouts](#redirects-retries-and-timeouts). Any other
failure (network error, timeout, non-2xx response), or one that outlasts the
retries, throws. There is no partial-result path, except that
`download_attachments` records which attachments failed.

### `project` global arg is optional but required by some methods

`list_users`, `create_issue`, `list_versions`, `create_version`, and
`list_issue_categories` require a project identifier. If `project` is not set in
global args, you must pass it per-method or the method throws.

### `update_issue` re-fetches after mutation

The method performs a PUT then re-fetches the issue via GET to return the
updated state. If the re-fetch fails after a successful update, the mutation
succeeded but the method throws (no resource written).

### `upload_file` reads the local file path

The `filePath` argument must be a path relative to the working directory, with
no `..` and no leading `/` or `~`, readable by the swamp process. If the file
cannot be read, the method throws with the path in the error message.

### `download_attachments` skips files over `maxBytes` and fails on errors

An attachment larger than `maxBytes` (default 20 MiB) is not downloaded; its
status is `skipped-too-large`. The limit applies both to the size Redmine
records and to the bytes it actually serves. Any other download failure (a 404,
a 403, a stalled connection, or an HTML page served in place of the file) marks
that attachment `failed` with an `error`. The method finishes the other
downloads, writes the `attachments` resource, and then fails the run naming each
failed attachment.

### Redirects, retries and timeouts

Redirects are followed by hand. A same-origin redirect, or an http→https upgrade
of the same host on the default ports (80 to 443, as a load balancer issues it),
keeps `X-Redmine-API-Key` and `X-Redmine-Username`. Any other redirect fails an
API call with a message naming the URL to set as `host`; `download_attachments`
follows it without the credentials, for storage backends that redirect to S3 or
a CDN. Every request retries a 429, and a 503 that carries `Retry-After` (a
throttle or maintenance responder that sets the header, rejecting before any
work; nginx `limit_req` does not set it by default). A `Retry-After` longer than
300 seconds (enough for a rate limiter's 2-minute window) is not waited out: the
response is returned as an error. A write that was redirected is never retried,
whatever the status, since the server may already have committed it. Only reads
(GET) also retry a 502, a 504 or a bare 503: the gateway can time out after
Redmine committed a write, and retrying a POST, PUT or DELETE then creates a
duplicate issue or upload, adds a second journal note, or reports a 404 for a
delete that succeeded. JSON requests time out after 120 seconds per attempt,
downloads after 60 seconds without data, and `upload_file`'s upload after 10
minutes per attempt.

### Data names

Swamp stores data by name with no spec component, so every name carries a spec
prefix. Before 2026.10.20.1, `list_statuses`, `list_trackers`, `list_projects`,
`list_custom_fields`, and unfiltered `list_issues` and `list_time_entries` all
wrote `all`; `get_issue`, `list_relations`, `list_time_entries` (by issue) and
`create_issue`, `update_issue`, `get_version` and `create_version` wrote bare
numeric IDs; `search` wrote the bare sanitized query (a search for `all` or `42`
collided with the others); and `list_users`, `list_versions`,
`list_time_entries` and `list_issue_categories` wrote the bare project
identifier. Each overwrote the others. Within a method, the name includes every
filter, so different filters do not overwrite each other either. `limit` and
`sort` are not filters and are not in the name: runs that differ only in those
share it. For `search`, `titlesOnly`, `allWords`, `openIssuesOnly` and `types`
are filters and go into the hash, and so does an `offset` above 0, so a resumed
search does not replace the chunk before it. A search with none of them keeps
the name it had before they existed.

| Method                                      | Spec               | Data name                                           |
| ------------------------------------------- | ------------------ | --------------------------------------------------- |
| `list_statuses`                             | `statuses`         | `statuses-all`                                      |
| `list_trackers`                             | `trackers`         | `trackers-all`                                      |
| `list_projects`                             | `projects`         | `projects-all`                                      |
| `list_custom_fields`                        | `custom_fields`    | `custom-fields-all`                                 |
| `list_users`                                | `users`            | `users-<project>`                                   |
| `list_issues`                               | `issues`           | `issues-<filters>` (e.g. `issues-p:web`)            |
| `get_issue`, `create_issue`, `update_issue` | `issue_detail`     | `issue-<issueId>`                                   |
| `list_relations`                            | `relations`        | `relations-<issueId>`                               |
| `list_versions`                             | `versions`         | `versions-<project>`                                |
| `get_version`, `create_version`             | `versions`         | `version-<versionId>`                               |
| `list_time_entries`                         | `time_entries`     | `time-entries-<filters>` (e.g. `time-entries-i:42`) |
| `search`                                    | `search_results`   | `search-<sanitized query>-<hash>`                   |
| `list_issue_categories`                     | `issue_categories` | `issue-categories-<project>`                        |
| `list_attachments`, `download_attachments`  | `attachments`      | `attachments-<issueId>`                             |
| `download_attachments`                      | `attachment`       | `attachment-<issueId>-<attachmentId>`               |

### Search paging

Redmine returns at most 100 search results per request. `search` pages with
`offset` until it has `limit` results (default 25, max 5000) or runs out, so one
run can collect every match. `totalCount` is the number of matches Redmine
reports, `offset` is where the returned results start, and `truncated` is true
when matches remain past the last one returned. To continue a truncated search,
run it again with `offset` set to `nextOffset`.

If a page after the first fails with a network error, a server error (5xx), a
rate limit (429), an empty response body or results that are not a list of
objects, the run still succeeds and keeps the pages it fetched, with `truncated`
true, `error` saying what failed and `nextOffset` saying where to resume. A
failure on the first page, or a client error (400–499 except 429) on any page,
fails the run, since resuming would fail the same way. Each chunk fetched with a
different `offset` is stored under its own data name.

Redmine lists search results newest first. A match added while a search is
paging moves later matches forward one place, so the next page repeats one
already collected; `search` drops the repeat, and `nextOffset` still counts it.
A match removed while paging moves them back one place, so one is skipped. The
API gives no way to detect that; rerun the search if it matters.

Every request asks for a full page of 100 and trims to `limit` locally. A page
that adds nothing new ends the search. If it holds only repeats pushed there by
new matches, `nextOffset` points past them and the search can be resumed. If it
is empty, or starts with the same result as the page before while the total is
unchanged (a server or proxy that ignores `offset`), and Redmine still reports
more matches, `search` stops with `truncated` true, an `error`, and no
`nextOffset`, since resuming would return the same page. Two coincidences look
the same and are reported as a stall too: exactly 100 new matches arriving while
100 old ones are removed (the total does not change), or, when `total_count` is
missing, exactly 100 new matches. Rerunning the search recovers from either.

Redmine always reports `total_count`. If a proxy drops it, `totalCount` is the
number of matches seen, plus one while pages come back full, so paging goes on
until a short page and `truncated` says whether more may remain.

Redmine reads its search flags by presence, not value: `titles_only=0` turns
title-only search on. `titlesOnly: false` and `openIssuesOnly: false` are
therefore not sent at all, and `allWords: false` is sent as an empty
`all_words`, as Redmine's own search form does.

Project identifiers `.` and `..` are rejected by every method that puts a
project in the request path, since URL parsing would resolve them to a different
endpoint (`/projects/../search.json` is `/search.json`).

### Reports and workflows referenced in README do not exist here

The README documents reports (`flow_metrics_report`, `sprint_summary_report`)
and a workflow (`scaffold-story`) that live in the separate
`@webframp/redmine-kanban` extension, not this one.

## License

Apache-2.0 -- see [LICENSE.md](LICENSE.md) for details.
