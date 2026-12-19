## 2026.12.18.1

**Fixed:** `search` returned at most 100 results however large `limit` was,
because Redmine caps each request at 100 and the method never paged. A search
with 457 matches came back with 100 and no sign that the rest existed.

**Added:** `search` pages with `offset` until it has `limit` results (default
25, max 5000). New arguments: `offset` (start further into the matches),
`titlesOnly`, `allWords`, `openIssuesOnly`, and `types` (any of `issues`,
`news`, `documents`, `changesets`, `wiki_pages`, `messages`, `projects`).
`search_results` gains optional `offset`, `truncated`, `nextOffset` and `error`
fields.

**Changed:** If a page after the first fails with a network error, a server
error, a rate limit, an empty response body or results that are not a list of
objects, `search` now succeeds and keeps the pages it already fetched, with
`truncated: true`, `error` naming the failure and `nextOffset` saying where to
resume. Before, any failure lost the whole run. A failure on the first page, or
a client error (400–499 except 429) on any page, still fails the run. A match
repeated across pages (a new match arriving mid-search pushes one onto the next
page) is dropped, and a search whose pages run dry, or a server that ignores
`offset`, stops with an `error` and no `nextOffset` while Redmine still reports
more matches. Requests always ask for a full page of 100. `limit` must now be an
integer from 1 to 5000. Searches using `titlesOnly`, `allWords`,
`openIssuesOnly`, `types` or an `offset` above 0 get their own data names;
searches without them keep the names they had. `search`, `list_users`,
`list_versions`, `create_version` and `list_issue_categories` now reject the
project identifiers `.` and `..`, which URL parsing resolved to a different
endpoint.

**Upgrade note:** No globalArguments changes. The model version moves to
2026.12.18.1 with an identity upgrade, so existing instances need no changes.

## 2026.11.03.1

**Changed:** Bump zod 4.6.5 → 4.6.7

## 2026.10.21.1

**Changed:** Documentation only: the README and the registry Quick Start now
store the Redmine API key in a swamp vault (`swamp vault put redmine API_KEY`)
and wire it with `${{ vault.get("redmine", "API_KEY") }}`. The earlier examples
passed `apiKey=YOUR_API_KEY`, which invited pasting the raw key onto the command
line. The `apiKey` global argument description says the same.

**Upgrade note:** No code, schema, or behavioral changes. The model version
moves to 2026.10.21.1 with an identity upgrade, so existing instances need no
changes.
