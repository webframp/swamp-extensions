## 2026.12.15.1

**Fixed:** The `drift-state-refresh` workflow had a non-UUID `id`
(`wf-drift-state-refresh-01`), which swamp rejects with `id: Invalid UUID`.
swamp skipped the workflow, and the registry quality check refused to push the
extension. The workflow now has a valid UUID `id` and loads. Its name and steps
are unchanged.
