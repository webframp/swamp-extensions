## 2026.12.09.1

**Added:** `merge` takes an optional `sha` argument, the commit the source
branch head must still be on. GitLab refuses the merge with a 409 when the
branch has moved, and the method fails with that error. Callers that check an MR
before merging it, for example after a review, can pass the reviewed head so
that commits pushed in between are never merged unreviewed. The argument must be
a full 40- or 64-character commit SHA; without it, `merge` behaves as before.
Upper-case SHAs are accepted and sent lower-case. A `@webframp/gitlab-review`
release that records `mrDiff.diffRefs` (published separately) provides the
reviewed head as `mrDiff.diffRefs.headSha`; snapshots taken without it have no
head to pass.

**Changed:** When GitLab accepts a merge but has not finished it (the returned
MR is not `merged`), `merge` logs a warning with the reported state instead of
"Merged MR". GitLab can still reject such a merge in the background, for example
on a push that lands in between, so check the stored `state`.

**Upgrade note:** No changes to existing schemas. The model version moves to
2026.12.09.1 with an identity upgrade.
