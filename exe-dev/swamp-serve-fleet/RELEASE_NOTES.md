# Release Notes

## 2026.12.15.1

**Fixed:** The `bootstrap-swamp-serve-fleet` workflow's `approve-cutover` step
used `type: approval` with a `message`, which is not a swamp step type. swamp
rejected the workflow, and the registry quality check refused to push the
extension. The step is now a `manual_approval` with the same text as its
`prompt`, so the cutover pauses for your approval before serve claims the
datastore.

**Fixed:** The README and manifest Quick Start showed
`swamp workflow approve @webframp/bootstrap-swamp-serve-fleet --run <id>`, which
swamp rejects because it omits the step name. Both now show
`... approve-cutover --run <id>`.
