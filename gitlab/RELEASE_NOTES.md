## 2026.12.09.1

**Added:** `merge` takes an optional `sha` argument, the commit the source
branch head must still be on. GitLab refuses the merge with a 409 when the
branch has moved, and the method fails with that error. Callers that check an MR
before merging it, for example after a review, can pass the reviewed head so
that commits pushed in between are never merged unreviewed. The argument must be
a full commit SHA; without it, `merge` behaves as before. With
`@webframp/gitlab-review` 2026.12.09.1 or later, pass the head its `get_mr_diff`
recorded (`mrDiff.diffRefs.headSha`).

**Upgrade note:** No changes to existing schemas. The model version moves to
2026.12.09.1 with an identity upgrade.
