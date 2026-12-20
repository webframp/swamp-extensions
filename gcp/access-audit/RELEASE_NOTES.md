## 2026.12.20.1

**Added:** First release. `@webframp/gcp/access-audit` audits one user, group or
service account across Google Workspace and Google Cloud: identity, nested
groups, Workspace admin roles, Cloud IAM bindings with inheritance and group
expansion, the permissions in each role, and applicable deny policies.

`diff_principals` compares two principals and lists the steps that close the
gap. `apply_diff` carries those steps out: it joins the missing groups, assigns
the Workspace roles groups do not restore, and adds the IAM bindings. Only
`dryRun: false` grants; anything else is a dry run. It skips anything already
in place and records the outcome of every step in `grant_result`.

Includes the `@webframp/gcp-access-audit`, `@webframp/gcp-access-compare` and
`@webframp/gcp-access-grant` workflows and the `@webframp/gcp/access-diff-report`
report. The grant workflow audits both principals, previews the grants, waits
for approval, applies them, then audits and diffs again. Preview and apply
share the run id as `approvalKey`, so the apply step refuses a diff that changed
while the approval was pending, or a different `include` or `allowIncomplete`.

A bare email is analyzed and granted as the kind `resolve_principal` found (a
user or a group), never assumed to be a user. Deny policies are matched against
the principal, its groups, its domain and its Workspace customer, and are read
at every folder and project above where access is attached. With
`scanDescendantDenies` (on by default in the grant workflow, opt-in in the audit
and compare workflows and `collect_bindings`), they are also
read on every folder and project below an organization- or folder-level
binding, up to `maxDescendants` (default 2000). Without it, such a binding
leaves the deny result partial rather than ok. Service accounts' groups are
collected like anyone's, their Workspace admin roles are read and assigned by
IAM uniqueId (the Admin SDK's `assignedTo` for a service account), and a customer-wide deny rule is matched only for a
user the directory confirmed. Each principal's
data is stored under a name that includes a hash of its exact email, so
addresses that differ only in punctuation never overwrite each other.

Every request has a deadline, the gcloud subprocess is stopped after 30 seconds
and never prompts, and tokens are renewed during long runs. Group and role
inserts are not resent after a 5xx, and a role that already exists counts as
already present. After any error on an IAM policy write, the policy is read
again and bindings that landed are recorded as granted. Ancestry and
descendant lookups run at `lookupsPerMinute`, and the descendant scan stops
listing at `maxDescendants`. The grant workflow takes `maxDescendants` and
`allowIncomplete` inputs. A service account's Workspace roles are partial
without its complete groups. A role is never assigned when the directory
returns no ID for the candidate. Errors never carry a URL query, so a token cannot reach stored
output.

Workspace calls use a keyless domain-wide-delegation token minted through the
IAM Credentials API. The collect methods and `diff_principals` are read-only.
