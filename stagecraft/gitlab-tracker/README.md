# @webframp/stagecraft/gitlab-tracker

A [stagecraft](https://github.com/swamp-club/swamp-extensions) tracker that
keeps work items as GitLab issues. stagecraft files a ticket for each work item
and replays its journal onto it: stage moves become status labels, findings and
decisions become comments, and relations between work items become issue links.
Requesters, reviewers and agents all read and answer the same issue in GitLab.

The tracker meets the stagecraft tracker contract, version 1. It has the two
methods every such tracker has, `describe` and `operate`, and a
`@swamp/stagecraft/publisher` sits in front of it. Every GitLab call runs
through a `@webframp/gitlab` instance by `context.runModel`. The tracker holds
the host and token and hands them to each call; swamp applies them in memory,
registers the token as a secret, and never writes it to the `@webframp/gitlab`
definition.

## Prerequisites

- A GitLab project to hold the tickets (one for testing, too: the conformance
  run files and changes issues).
- A GitLab personal or project access token with `api` scope, stored in a swamp
  vault.
- `@swamp/stagecraft` and this extension pulled into the repo.

GitLab creates a label the first time the tracker applies it, so the status and
type labels need no setup. Create them first if you want their colors and
descriptions.

## Setup

```bash
swamp extension pull @swamp/stagecraft
swamp extension pull @webframp/stagecraft/gitlab-tracker   # pulls @webframp/gitlab too

# The token, in a vault
swamp vault create local_encryption gitlab
swamp vault put gitlab TOKEN                 # prompts; never pass the token inline

# The @webframp/gitlab instance the tracker runs its calls through. It needs no
# arguments: the tracker supplies host and token on every call.
swamp model create @webframp/gitlab stagecraft-gitlab

# The tracker
swamp model create @webframp/stagecraft/gitlab-tracker gitlab-tickets \
  --global-arg host=gitlab.example.org \
  --global-arg project=adoption/requests \
  --global-arg 'token=${{ vault.get("gitlab", "TOKEN") }}' \
  --global-arg gitlab=stagecraft-gitlab \
  --global-arg 'statuses=[{"name":"open","label":"status::open","state":"opened"},{"name":"in_progress","label":"status::in_progress","state":"opened"},{"name":"closed","label":"status::closed","state":"closed"},{"name":"shipped","label":"status::shipped","state":"closed"}]' \
  --global-arg 'types={"delta":"type::delta","tool":"type::tool"}' \
  --global-arg assignee=your-gitlab-username
swamp model method run gitlab-tickets describe

# The publisher stagecraft binds a factory to: status keys to tracker status names
swamp model create @swamp/stagecraft/publisher gitlab-pub \
  --global-arg tracker=gitlab-tickets \
  --global-arg 'statuses={"open":"open","in_progress":"in_progress","shipped":"shipped","closed":"closed"}'
```

In the factory definition, name the tracker `tracker: { kind: gitlab }` and
bind the factory to the publisher (`--global-arg tracker=gitlab-pub`). Every
stagecraft tracker workflow then takes `--input tracker=gitlab-pub`.

The same tracker definition, as YAML:

```yaml
globalArguments:
  host: gitlab.example.org
  project: adoption/requests
  token: ${{ vault.get("gitlab", "TOKEN") }}
  gitlab: stagecraft-gitlab
  statuses:
    - { name: open, label: "status::open", state: opened }
    - { name: in_progress, label: "status::in_progress", state: opened }
    - { name: closed, label: "status::closed", state: closed }
    - { name: shipped, label: "status::shipped", state: closed }
  types:
    delta: "type::delta"
    tool: "type::tool"
  assignee: your-gitlab-username
```

## Checking the tracker

Run stagecraft's conformance workflow against a test project. It files about six
issues, comments on them, moves their status, assigns `user`, and relates and
unrelates them:

```bash
swamp workflow run @swamp/stagecraft/conformance \
  --input tracker=gitlab-pub \
  --input statusNames=in_progress,shipped \
  --input createType=delta \
  --input missing=issue-999999999 \
  --input user=your-gitlab-username
```

`statusNames` are two tracker status names a new ticket is not in, `createType`
is a key of `types`, `missing` is a well-formed stable id of no issue, and
`user` is a GitLab username the project accepts as an assignee.

## Global arguments

| Argument   | What                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------ |
| `host`     | GitLab hostname (https)                                                                    |
| `project`  | Path of the project that holds the tickets                                                 |
| `token`    | Access token with `api` scope; sensitive, from a vault expression                          |
| `gitlab`   | Name of the `@webframp/gitlab` instance the calls run through                              |
| `statuses` | List of `{name, label, state}` (`state` is `opened` or `closed`), or that list as JSON     |
| `types`    | Ticket type to the label `create` adds, as an object or a JSON object                      |
| `assignee` | Optional GitLab username publish assigns when work on a ticket starts                      |

## Tickets

- **Stable id:** `issue-<global id>`, from the issue's instance-wide id.
  `gid://gitlab/Issue/<n>` reads the same. Moving an issue to another project
  makes a new issue in GitLab, with a new id.
- **Display id:** the issue's full reference, `group/project#12`. `fetch_issue`
  also takes `project#12`, which as in GitLab names a project in the tracker
  project's namespace, and `#12` or `12` for the tracker's project. An id or
  iid of 0, or one beyond 2^53, is `not_found`.
- **Activity:** the issue's comments, oldest first, each under its note id.
  The tracker reads the first 1000 notes, which count GitLab's system notes
  (label and state changes) as well as comments, and leaves the system notes
  out. `details.activityTruncated` is true when the issue has more.
- **Comment and description text:** GitLab runs a line that starts with `/`
  as a quick action (`/close`, `/move`, `/relabel`...) under the tracker's
  token, after deleting every carriage return. Before it posts a comment or
  creates an issue, the tracker deletes every `\r` the same way and escapes
  each line that then starts with `/` as `\/`, so none runs; Markdown renders
  `\/` as `/`. It does not tell code apart: a `/` line inside a fenced code
  block, an indented list item's fence or an HTML block such as `<pre>` is
  escaped too, and shows the `\` there. Telling those apart the way GitLab
  does is where an escape can be bypassed, so the tracker accepts that cost.
  A comment that is empty once the carriage returns are gone is `invalid`,
  and GitLab is not called; a new issue may have an empty description.
- **Labels and assignees:** as GitLab holds them.

## Statuses

A status is a scoped label plus an issue state. `set_status` adds the status's
label, removes every other status label, and closes or reopens the issue to
match. Moving a ticket to the status it has writes nothing and reports
`changed: false`, unless the issue also carries another status label, which
the move then removes.

A ticket's status is the first status, in `statuses` order, whose label the
issue has and whose state it is in. An issue opened or closed by hand reads as
the first status of its new state, so list the status a hand-closed issue should
read as first among the closed ones. `create` gives a new issue its type label
and the first `opened` status's label.

## Relations

GitLab keeps one link per pair of issues, in three types: `relates_to`,
`blocks` and `is_blocked_by`. GitLab Free has no parent or duplicate link
between issues; task hierarchy nests only tasks under issues, and the
`/duplicate` quick action closes an issue without leaving anything the tracker
could unrelate. So:

| stagecraft     | GitLab link                                          |
| -------------- | ---------------------------------------------------- |
| `related_to`   | `relates_to`                                         |
| `blocked_by`   | `is_blocked_by`, made from the blocked issue         |
| `parent_of`    | `relates_to`, typed by the tracker's link record     |
| `duplicate_of` | `relates_to`, typed by the tracker's link record     |

For each link it makes, the tracker writes a `link` record in its own swamp data
naming the link id and the stagecraft relations it carries. A read lists the
issue's GitLab links and types each by its record. GitLab stays the source of
truth for whether a link exists: delete a link in the GitLab UI and its
relations are gone. A link a person makes in GitLab, with no record, reads as
`blocked_by` (blocking links) or `related_to`. A `relates_to` link has no
direction in GitLab, so it reads as `related_to` from the issue with the lower
global id, the same from either end.

Two relations between one pair share its link, and the tracker never remakes
a link. GitLab allows one link per pair, so changing a link's type would mean
deleting it before making the new one, and a create that failed in between
would lose the relations already on that pair. Instead, a relation added to a
linked pair goes into the link's record, and the GitLab link keeps the type it
was made with. Adding `blocked_by` to a pair linked as related leaves a
`relates_to` link in GitLab, and removing `blocked_by` from a blocking link
that still carries another relation leaves it blocking. stagecraft reads the
relations from the records either way, but GitLab's own views (blocked
issues, boards) show the link's type. Only an unlinked pair gets a new link.

GitLab refusing a blocking link outright (a 400 or 422) gets a `relates_to`
link, and the record still says `blocked_by`. A GitLab without blocking links
stores `relates_to` when asked for `is_blocked_by`, with the same result. Any
other failure, an outage or a timeout among them, is the answer: the tracker
never settles for the weaker link on a transient error.

Every relation beyond the one a link was made for lives only in the tracker's
link records, in this swamp repository: `parent_of` and `duplicate_of`
always, `blocked_by` added to a pair already linked as related, and
`related_to` added to a blocking link. If the records are lost, or a second
tracker instance (another repository) works the same project, a link reads as
GitLab has it (`related_to`, or `blocked_by` for a blocking link), and the
rules that depend on the record (one parent, the duplicate rules) hold only
within one instance's records.

Before it creates a link, the tracker writes a `pendingLink` record naming the
pair and the relations the link is for, adds the link's id once GitLab reports
it, and clears the record once the link's own record is written. If the
create succeeds but the record write or read-back fails, the link still reads
as the relations it was made for, never as a `related_to` nobody asked for.
Relating again writes the missing record, and unrelating the last of them
removes the GitLab link. A pending record types only the link the tracker was
making: the one with its id, or, where GitLab's answer to the create was lost,
a link that appears while the record still has edges; if that link is of
another type than the one asked for, it may be a person's, and it keeps its
own relation as well. A `relates_to` link where a blocking one was asked for
is still the tracker's own, since GitLab stores a refused or unsupported
blocking link that way. Relating what is related, unrelating, finding the pair
unlinked, or GitLab refusing the create (a 4xx) clears it, so a link a person
makes later (after an unrelate, a refused create, or deleting and relinking
in GitLab) reads as GitLab has it. A create that times out, answers a 5xx
(a proxy or Workhorse can answer 502, 503 or 504 after GitLab made the
link), or that GitLab made but could not be read back, keeps the record,
since the link may exist. A create refused with 409 because the pair was
linked meanwhile clears the record first, then reads the pair again and adds
the relations to that link, keeping the relation it already carries. If an
earlier attempt at the same relations timed out or answered a 5xx, the link a
409 finds may be that attempt's, landing late: the record stays armed through
the re-read, so the link reads as the tracker's own and records only the
relations asked for. A person's link of the same type made in that window is
read the same way, keeping only the relations asked for; the tracker cannot
tell the two apart. A refused create whose record cannot be cleared answers
`upstream`, so stagecraft tries again rather than moving past it.

The tracker enforces every stagecraft relation rule before it writes, refusing
each as `invalid` with nothing written: no ticket related to itself, one parent
per ticket, no parent cycle (walked 10 deep), one primary per duplicate, no
duplicate of a duplicate, and no duplicates of a ticket that becomes one. The
check reads, then the tracker writes, so two relates racing can both pass.

`describe` reports `closesDuplicates: false`: stagecraft closes a marked
duplicate itself, through its `closed` status key.

## Assign

`assign` adds the user to the issue's assignees and keeps the others. On GitLab
Free, which keeps one assignee, it replaces whoever is there and reports them in
`dropped`. An unknown user is `invalid`. On an issue with several assignees,
GitLab keeps them all and drops the unknown user, so nothing changes. On an
issue with one assignee, an unknown user looks the same as Free's limit, so the
tracker tries the replacement; GitLab then leaves the issue unassigned and the
tracker puts the assignee back. If putting them back fails, the detail says
so, and the issue may be left unassigned.

## Answers and failures

`operate` writes one `answer` record per call, under the name stagecraft gives
it. An answer already `ok: true` is never made again. Every failure is an
answer, with a `kind`:

| Kind           | When                                                                     |
| -------------- | ------------------------------------------------------------------------ |
| `auth`         | GitLab answered 401 or 403, or refused a write as permission denied     |
| `not_found`    | No issue has that id, or GitLab answered 404                             |
| `rate_limited` | GitLab answered 429                                                      |
| `invalid`      | An unknown status, type, relation or user; a relation rule; a bad request or configuration; GitLab answered 400, 409 or 422, or refused to create an issue or comment |
| `upstream`     | Anything else, including a 5xx, a timeout or a GitLab that cannot be reached |

The token never appears in an answer, a failure detail or a log line.

## Limits

- No history capability (`post_entry`, `set_type`) and no pull request links:
  `describe` reports both absent, and stagecraft posts comments instead.
- `runModel` is not available on remote workers, so the tracker runs locally.
- Each `operate` call makes up to about 20 `@webframp/gitlab` calls (a relate
  with a deep parent chain makes the most). Each writes its result to the
  `@webframp/gitlab` instance's data, so give the tracker its own instance
  rather than one used for other work.
- When stagecraft publishes inside a write's own process (a v3 datastore with
  no serve), it cuts each `operate` call off after 10 s. `@webframp/gitlab`
  gives each request up to 120 s and takes no shorter deadline, so a slow
  GitLab can outlast that cut-off, and the publisher's `Promise.race` does not
  stop the tracker, which may finish its writes after the publisher has moved
  on. The next publish reads the result. This path runs only for a tracker in
  the repository's own extensions or added with `swamp extension source add`.
- A ticket's activity holds the comments among its first 1000 notes; see
  `details.activityTruncated`.

## Resources

| Resource      | What                                                          |
| ------------- | ------------------------------------------------------------- |
| `description` | What the tracker says of itself, for the publisher to bind to |
| `answer`      | Each `operate` answer, under the name stagecraft gave it       |
| `link`        | The stagecraft relations one GitLab issue link carries         |
| `pendingLink` | The relations a link between two issues is being made for      |

## License

Apache-2.0. See [LICENSE.md](LICENSE.md).
