# @webframp/gcp/access-audit

Google splits administration between admin.google.com (Workspace admin roles
and groups) and console.cloud.google.com (Cloud IAM). This extension reads both
for one user, group or service account, and compares two principals so a new
user can be given the access an existing user has.

The collect methods and `diff_principals` are read-only. `apply_diff` grants
what the diff found missing. It runs as a dry run unless you set `dryRun` to
false, and it only adds access.

## What it collects

| Resource | Source | Contents |
| --- | --- | --- |
| `principal` | Directory API | Identity, super admin and delegated admin flags, org unit |
| `groups` | Directory API | Every group the principal belongs to, with nesting depth |
| `workspace_roles` | Directory API | Admin role assignments, direct and through groups, with each role's privileges. A service account's are read by its IAM `uniqueId`, from the customer's assignments, since `roleAssignments.list` takes `userKey` only for users and groups. Its group-held roles come from its stored groups, so the result is partial until `collect_groups` has them complete |
| `gcp_bindings` | Cloud Asset `analyzeIamPolicy` | IAM roles across the organization, whether direct or through a group, with conditions |
| `role_definitions` | IAM API | The permissions in each IAM role the principal holds |
| `deny_policies` | IAM deny policies API | Policies where the principal has access and above it, with whether each applies to it |
| `access_diff` | `diff_principals` | What a candidate lacks compared with a reference, and the steps that close the gap |
| `grant_result` | `apply_diff` | The outcome of each grant: granted, already present, would grant, skipped, denied or failed, and the hash of the diff it read |
| `grant_preview` | `apply_diff` dry run with `approvalKey` | The diff a dry run previewed, which the approved run must still match |

Each resource has a `source` block with a `status` of `ok`, `partial`,
`denied`, `error` or `skipped`, and a `truncated` flag. A denied call, a hit
pagination limit, or a missing input the result depends on shows up there, so
an empty list always means the principal has none. `deny_policies` is
`partial`, with the reason in `error`, whenever a deny rule could go unmatched:

- the principal's groups were not collected completely (service accounts
  included: they can be group members, and their groups are collected too);
- a user's Workspace customer is unknown;
- an ancestor of a resource could not be read;
- the IAM analysis itself was partial;
- a binding sits on an organization or folder and `scanDescendantDenies` is
  off, or the scan hit `maxDescendants`.

## Setup

1. **A service account with domain-wide delegation.** In admin.google.com, open
   Security, API controls, Domain-wide delegation, and authorize the service
   account's client ID for the scopes below.
2. **Token Creator on that service account.** You need
   `iam.serviceAccounts.signJwt` on it (`roles/iam.serviceAccountTokenCreator`).
3. **A Workspace admin to impersonate**, passed as `subject`. Use an account
   that can read users, groups and admin roles.
4. **IAM access.** You need `cloudasset.assets.analyzeIamPolicy` and
   `cloudasset.assets.searchAllResources` on the organization (Cloud Asset
   Viewer has both), and `resourcemanager.projects.get` and
   `resourcemanager.folders.get` to find the folders above each project, and
   `resourcemanager.folders.list` and `resourcemanager.projects.list` for the
   descendant scan (Browser has all four). For a service account principal,
   `iam.serviceAccounts.get` on it too, to read the uniqueId its Workspace
   roles are assigned to (IAM Service Account Viewer).
5. **Enabled APIs** in the quota project, which is the service account's
   project unless you set `quotaProject`: Admin SDK, IAM Credentials, Cloud
   Asset, Cloud Resource Manager and IAM.

Scopes, authorized in the delegation:

| Needed for | `readonly` variant (default) | `full` variant |
| --- | --- | --- |
| Users | `admin.directory.user.readonly` | `admin.directory.user` |
| Groups | `admin.directory.group.readonly` | `admin.directory.group` |
| Admin roles | `admin.directory.rolemanagement.readonly` | `admin.directory.rolemanagement` |

Google does not treat an authorized broad scope as covering its `.readonly`
variant. If your delegation lists the broad user and group scopes, set
`scopeVariant: full`, or override single scopes:

```bash
swamp model create @webframp/gcp/access-audit gcp-access \
  --global-arg organizationId=123456789012 \
  --global-arg serviceAccount=workspace-admin-sdk@my-project.iam.gserviceaccount.com \
  --global-arg subject=admin@example.org \
  --global-arg 'scopes={"users":"https://www.googleapis.com/auth/admin.directory.user","groups":"https://www.googleapis.com/auth/admin.directory.group"}'
```

## Authentication

No key file or OAuth client is stored.

- Cloud calls use your token: `accessToken`, then `GCP_ACCESS_TOKEN`, then
  `gcloud auth print-access-token`, then
  `gcloud auth application-default print-access-token`.
- Workspace calls use a delegated token. The model asks the IAM Credentials API
  to sign a JWT as the service account with your token, and exchanges it at
  `oauth2.googleapis.com/token`.

The only subprocess is `gcloud`, run with two fixed argument lists
(`auth print-access-token` and `auth application-default print-access-token`)
when no `accessToken` or `GCP_ACCESS_TOKEN` is set. No input reaches a command
line. It runs with no terminal and prompts disabled, and is stopped after 30
seconds, so an expired session fails instead of waiting for a reauthentication
prompt.

Tokens are renewed during long runs. A printed gcloud token is reused for ten
minutes, then gcloud is asked again. A delegated token is minted again five
minutes before the expiry Google reports. A 401 drops the token and retries the
call once with a new one. A token passed as `accessToken` or
`GCP_ACCESS_TOKEN` cannot be renewed.

Every request has a deadline of 60 seconds, response body included, and
`analyzeIamPolicy` has 330 seconds. Reads are retried with backoff on 429 and
5xx. An `analyzeIamPolicy` that times out or returns 504 is not retried, since
a second try would take as long.

`gcloud auth login` cannot request Admin SDK scopes for you, because Google
blocks them for gcloud's built-in OAuth client. The delegation route avoids the
problem.

## Usage

```bash
# One principal: identity, groups, Workspace roles, IAM, permissions, deny policies
swamp workflow run @webframp/gcp-access-audit --input principal=jane@example.org

# Match a new user to an existing one
swamp workflow run @webframp/gcp-access-compare \
  --input reference=me@example.org --input candidate=new.hire@example.org
```

The compare workflow audits both principals, then runs `diff_principals`. Both
principals must already exist in Workspace, so create the candidate's account
first. The
`@webframp/gcp/access-diff-report` report renders the result as markdown: the
groups to join, the roles and bindings still missing afterward, and the swamp
type and method that closes each gap. Joining a missing group restores the
access that comes through it, so the report lists only what still needs its own
grant.

## Deny policies below a binding

A role granted on an organization or folder reaches every folder and project
under it, so a deny policy on any of them can deny it. Reading them takes a
deny-policy read for every folder and project found, plus listing calls to
find them. The grant workflow does it by default; `collect_bindings` and the
audit and compare workflows do it only when asked:

```bash
swamp workflow run @webframp/gcp-access-audit \
  --input principal=jane@example.org --input scanDescendantDenies=true
```

All three workflows take `scanDescendantDenies` and pass it to
`collect_bindings`. It defaults to true in `@webframp/gcp-access-grant` and to
false in `@webframp/gcp-access-audit`, `@webframp/gcp-access-compare` and the
`collect_bindings` method. The workflows also take `maxDescendants` (default
2000) and pass it to every `collect_bindings` step.

With the scan, `collect_bindings` lists the folders and projects under each
organization- or folder-level binding, breadth first (Resource Manager
`folders.list` and `projects.list`), until it has found `maxDescendants` of
them. Each becomes an attachment point whose deny policies are read. Once the
cap is reached it lists no further folders, so the work depends on the cap,
not on the size of the organization:

- listing: at most two list calls (each up to `maxPages` pages) for each
  binding and for each folder found, at `lookupsPerMinute` (default 120);
- deny reads: one for each folder and project found, at `policyReadsPerMinute`
  (default 30).

At the defaults a full scan of 2000 takes about 67 minutes of deny reads,
plus up to about 35 minutes of listing when every result is a folder. Raise
`policyReadsPerMinute` if your quota allows. When the cap is reached,
`deny_policies` is partial and says that at least N more were not read and
that more may exist in folders it did not list.

Without the scan, a principal with an organization- or folder-level binding
gets a partial `deny_policies`, its diff is incomplete, and `apply_diff`
refuses it unless `allowIncomplete` is set. The grant workflow scans by default
for that reason, but the scan completes the diff only when the organization
fits within `maxDescendants` and every listing and read succeeds. Otherwise
either raise `maxDescendants`, or pass `allowIncomplete=true` to the grant
workflow after reading the warnings in the preview: it passes the same value to
the preview and the apply step, and the approval covers it.

## Granting access

`apply_diff` reads the diff that `diff_principals` stored and does three
things, each skipped when already in place:

1. **Groups.** Adds the candidate to each group the reference belongs to
   directly. Groups the reference reaches through nesting follow from those. A
   dry run asks whether the candidate is already a direct member, so the
   preview matches what the real run does. That check (`members.get`) uses the
   group scope the audit already has; Google accepts
   `admin.directory.group.readonly` for it, so the preview needs no extra
   delegation.
2. **Workspace roles.** Assigns the admin roles that joining those groups does
   not restore, with the same scope (the whole customer, or an org unit). Each
   role, scope and org unit is assigned once, and a role Google says already
   exists (409) counts as already present. A service account candidate is
   assigned by its IAM `uniqueId`, which the Admin SDK documents as the
   `assignedTo` for a service account.
3. **IAM bindings.** Adds the candidate to the same role on the same
   organization, folder or project, keeping IAM conditions. It reads the policy,
   changes it and writes it back with the etag, and retries once if another
   writer got there first. After any other error on a write it has sent (a
   5xx, a timeout, or a 409 on the retry pass), it reads the policy once more
   and records each binding it finds as granted if this run sent it, or as
   already present if not, and the rest as denied or failed.

Bindings on other resources, such as a bucket, are reported as `skipped`: grant
those on their own service. `apply_diff` refuses a diff built from failed,
partial or truncated collections unless `allowIncomplete` is true. A grant that
is denied or fails stops the method after it has written `grant_result`, so the
record shows which steps applied. Group and role inserts are not sent again
after a 5xx, since Google may have applied the first one; the step is recorded
as failed and the next audit shows whether it landed.

A bare email is granted as the kind `resolve_principal` found, or the kind the
directory reports when nothing is stored, never assumed to be a user.

Only `dryRun: false` grants. Anything else, including leaving it out, is a dry
run.

To make sure the grants are the ones that were reviewed, pass the same
`approvalKey` to the dry run and to the real run. The dry run records the hash
of the diff it previewed, with its `include` and `allowIncomplete`. The real
run refuses to grant if the stored diff has changed since (for example because
someone ran the compare workflow for the same pair while the approval was
pending) or if it was given a different `include` or `allowIncomplete`. Each `grant_result` also carries
`diffHash`, which you can pass as `expectedDiffHash` instead.

`@webframp/gcp-access-grant` chains the whole sequence: audit both principals,
diff, a dry run, an approval gate, the grants, then a second audit and diff of
the candidate. It passes its run id as `approvalKey`, so the apply step grants
exactly the diff the approver saw. What the final diff still lists is what the
grants did not cover.

Granting needs scopes the audit does not. Authorize
`admin.directory.group.member` for group changes and
`admin.directory.rolemanagement` (not `.readonly`) for role assignment in the
domain-wide delegation. IAM changes use your own account, which needs
permission to set IAM policy on each resource. A missing scope or permission
shows up as `denied` on that step, with the reason.

Prefix a principal with `user:`, `group:` or `serviceAccount:` to skip the
lookup that guesses its kind. A bare `*.iam.gserviceaccount.com` address is a
service account.

## Pre-flight checks

- `delegation-token` mints a delegated token for every scope a method uses
  (users and groups for `resolve_principal`, groups for `collect_groups`, all
  three for `collect_workspace_roles`) and confirms Google granted them, before
  any Workspace call. The token is sent to Google's tokeninfo endpoint in the
  request body, never in a URL.
- `caller-credentials` confirms a Cloud token is available before the IAM
  analysis.

## Troubleshooting

| Message | Cause and fix |
| --- | --- |
| `unauthorized_client` and "Domain-wide delegation ... does not authorize" | The delegation lacks one of the scopes named in the message. Add it, or change `scopeVariant` or `scopes`. |
| `Cannot sign as ...` | You lack `iam.serviceAccounts.signJwt` on the service account, or IAM Credentials API is disabled in the quota project. |
| `Cloud Asset API has not been used in project ...` | Enable `cloudasset.googleapis.com` in the quota project. |
| `ACCESS_TOKEN_SCOPE_INSUFFICIENT` | A Workspace call ran with a non-delegated token. Use this model's methods, which mint the right one. |
| Group or role result is `partial` | A nesting-depth or page limit stopped the collection. Raise `maxGroupDepth` or `maxPages`. |
| `deny_policies` is `partial` | Its `error` names what is missing: run `collect_groups` first, give `customerId` when the directory cannot be read, or grant Browser so ancestors can be read. |
| `got no response within ...` | Google did not answer before the request deadline (60 seconds, or 330 for `analyzeIamPolicy`). Run the method again. |
| `The diff changed after the dry run that was approved` | The stored diff was rewritten while the approval waited. Run the grant workflow again and approve the new preview. |

## Limits

- Deny policies are read at the organization, at each folder and project where
  the principal has a binding, and at every folder and project above each
  binding (for a bucket or other resource, from the Cloud Asset search that
  places it). Those below an organization- or folder-level binding are read
  only with `scanDescendantDenies`, up to `maxDescendants`; otherwise the
  result is partial. Policies on resources inside a project (a bucket under a
  project-level binding) are not read. The `deny_policies` resource lists the
  attachment points checked.
- Deny rules on the whole Workspace customer are matched only for users the
  directory confirmed, so an external `user:` principal is never assumed to be
  in the customer.
- Principal access boundary policies and organization policies are not read.
- Group nesting uses the Directory API's `groups.list?userKey=` for each group
  found, up to `maxGroupDepth` levels.
- Grants only add access. Nothing is removed, so a candidate with extra access
  keeps it; the diff lists it under "Access only the candidate has".
- IAM grants apply to organizations, folders and projects.
