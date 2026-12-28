# @webframp/aws/cloudtrail

Read-only CloudTrail event-history search for incident triage. One run searches
the last 90 days of management events across many regions and groups the
matches by calling principal and user agent. Each group lists the access keys,
session names, source addresses, event names and error codes seen.

It answers questions like these:

- Who used this access key, from which addresses, and which of its calls
  succeeded?
- What did this instance's role sessions do? Instance-role sessions are named
  after the instance, so look them up by `Username`.
- Did any API call come from this IOC range?

This extension does not manage trails, event data stores or channels. For
CloudTrail configuration, use the official `@swamp/aws/cloudtrail` types.

## Authentication

Uses the default AWS credential chain, or the `profile` global argument to
resolve a named shared-config profile (including SSO). A read-only role is
enough.

## Required IAM Permissions

- `cloudtrail:LookupEvents`
- `ec2:DescribeRegions` (only with `allEnabledRegions`)

Each run also calls `sts:GetCallerIdentity`, alongside the search, to record
which account it searched. That call needs no IAM permission.

## Usage

```bash
# One behavior covers every region you name
swamp model create @webframp/aws/cloudtrail trail-history \
  --global-arg 'regions=["us-east-1","eu-west-3"]' \
  --global-arg profile=my-account/ReadOnly

# Everything a possibly stolen access key did, in every enabled region
swamp model method run trail-history lookup_events \
  --input attributeKey=AccessKeyId --input attributeValue=ASIAEXAMPLE \
  --input startTime=30d --input allEnabledRegions=true \
  --input includeEvents=true

# An instance role's sessions, by instance ID
swamp model method run trail-history lookup_events \
  --input attributeKey=Username --input attributeValue=i-0123456789abcdef0 \
  --input startTime=30d

# Failed calls from an IOC range
swamp model method run trail-history lookup_events \
  --input 'sourceCidrs=["198.51.100.0/24"]' --input errorsOnly=true \
  --input startTime=7d --input maxEventsPerRegion=20000
```

## Methods

### `lookup_events`

| Argument | Default | Meaning |
| --- | --- | --- |
| `attributeKey` | none | `EventName`, `Username`, `AccessKeyId`, `EventSource`, `ResourceName`, `ResourceType`, `ReadOnly` or `EventId`. Server-side; one per search |
| `attributeValue` | none | Value to match. Required with `attributeKey` |
| `startTime` | `24h` | Relative (`30m`, `12h`, `7d`), a date (`2026-01-31`, read as UTC), or a date and time with a zone (`2026-01-31T09:00:00Z`). A time without a zone is refused. Clamped to 90 days; the clamp is recorded |
| `endTime` | now | Same forms as `startTime` |
| `sourceCidrs` | none | Client-side: keep events whose source address is in one of these blocks. IPv4 and IPv6; a bare address is a /32 or /128 |
| `errorsOnly` | `false` | Client-side: keep only calls that returned an `errorCode` |
| `allEnabledRegions` | `false` | Search every region enabled for the account instead of the `regions` global argument |
| `maxEventsPerRegion` | `1000` | Scan cap per region, up to 20000. A region that stops here, or after 40 pages more than the cap needs (LookupEvents can return empty pages), is marked truncated |
| `includeEvents` | `false` | Also return a time-ordered timeline with error codes and request parameters |
| `eventLimit` | `200` | Timeline cap, up to 2000. The timeline keeps the earliest matched events |

The method writes one `lookup` record, kept for 30 days. The record is named
after the account, the profile and the arguments as given, so a different
search or account gets a new record and a repeat of the same one
(`startTime=24h` again, say) adds a version to the old:

- `identity`: the account and principal the credentials resolved to, so even
  a search that scanned no events says which account it covers. It is null if
  `GetCallerIdentity` failed.
- `filter`: the arguments and the resolved window, with the `profile` the
  search ran under. `accountIds` lists the accounts named in the events
  scanned.
- `regions[]`: for each region, its status, error, events scanned and matched,
  pages fetched, events whose record could not be read, events the client-side
  filters could not test (under `sourceCidrs`, a source that is neither an IP
  address nor an AWS service hostname, such as `AWS Internal`), and whether
  it was truncated. A region that fails is recorded and the others still run; if
  every region fails, the method fails. A region that fails after scanning
  some events is marked truncated, and the events it did scan stay in
  `callers`.
- `complete`: true when every region was searched to the end of the window
  without error or truncation, and every event could be tested against
  `sourceCidrs` and `errorsOnly` when they are set.
- `callers[]`: one group per principal and user agent. Assumed-role sessions
  group under their role, with session names listed. Each group has
  `sourceIps[]` (event names and error counts per address) and `eventNames[]`
  (with error codes). The `accessKeyIds`, `sessionNames` and `sourceIps` lists
  hold up to 1000 entries each, and `accessKeyIdCount`, `sessionNameCount`
  and `sourceIpCount` give the full numbers. A list over 1000 keeps its 500
  busiest entries and its 500 least seen. Entries used equally often are
  ordered by name, so when the cut falls among them (a busy role whose session
  keys are each seen once, say), the busiest half keeps the first by name, the
  least-seen half keeps the last by name, and the ones between are dropped.
  Search by `attributeKey=AccessKeyId` to see one key in full.
  `eventNames` is never capped.
- `events[]`: the timeline, when `includeEvents` is set: the earliest
  `eventLimit` matched events, oldest first. LookupEvents returns newest
  first, so in a truncated region these are the earliest of the events
  scanned, not of the whole window.

CloudTrail allows about 2 `LookupEvents` requests per second per account and
region. Regions are searched four at a time, and each region pauses 550 ms
between pages, so a full 20000-event region takes at least four minutes,
and five or six in practice. A
throttled or stalled call gets up to 10 attempts, each with a 60-second
timeout. A region that still fails is recorded as an error,
and the result is not `complete`.

## Example Workflow Step

```yaml
steps:
  - name: stolen-key-activity
    model: trail-history
    method: lookup_events
    input:
      attributeKey: AccessKeyId
      attributeValue: "${{ inputs.accessKeyId }}"
      startTime: "30d"
      allEnabledRegions: true
      includeEvents: true
```

## Reading a zero result

Only a `complete` result with no matches proves a negative, and only for
management events. Data events such as S3 object reads and Lambda invocations
are not in event history; they need a trail with data events, CloudTrail Lake
or Athena. IAM events and calls to the global STS endpoint are recorded in
`us-east-1`, so include it when tracing credentials; calls to a regional STS
endpoint are recorded in the region called.

Events reach event history within about 15 minutes of the call. A window that
ends close to now may not hold the latest calls yet, so rerun it later before
relying on a recent negative.
