## 2026.12.25.1

**Fixed:** Every method failed on current swamp with
`Unrecognized keys: "allowedTargets", "reviewPolicy", "verificationProfiles"`.
Swamp passes a behavior's global arguments into each method's arguments, and
all eight methods used strict argument schemas that rejected them. The
top-level method argument schemas now accept those keys and drop them. Nested
argument objects, resource schemas and global arguments stay strict.

**Upgrade note:** Identity upgrade; stored data schemas are unchanged.

## 2026.11.29.1

**Changed:** Bump @webframp/swamp-club 2026.11.03.1 → 2026.11.20.1

## 2026.11.20.2

**Changed:** `approvalBinding` and `authorizedAction` records now carry `fetchedAt`, `durationMs` and `collectedBy`. The `target`, `context`, `assessment` and `actionBundle` records are unchanged because they are addressed or verified by a hash of their content.

## 2026.11.20.1

**Changed:** Bump @swamp/agent-runner 2026.11.04.1 → 2026.11.11.1

**Changed:** Bump @webframp/gitlab 2026.11.09.1 → 2026.11.17.1

## 2026.11.10.1

**Changed:** Bump @swamp/software-factory 2026.09.24.2 → 2026.10.23.1

**Changed:** Bump @swamp/agent-runner 2026.08.23.1 → 2026.11.04.1

**Changed:** Bump @swamp/deno-runner 2026.08.23.1 → 2026.10.23.1

**Changed:** Bump @webframp/github 2026.09.18.1 → 2026.11.06.1

**Changed:** Bump @webframp/gitlab 2026.09.23.1 → 2026.11.09.1

**Changed:** Bump @webframp/gitlab-review 2026.09.18.1 → 2026.11.03.1

**Changed:** Bump @webframp/swamp-club 2026.09.18.1 → 2026.11.03.1

## 2026.11.03.1

**Changed:** Bump zod 4.6.5 → 4.6.7

## 2026.10.14.1

**Added:** The manifest now declares `license: Apache-2.0` (SPDX). The registry quality rubric scores a declared license separately from the bundled `LICENSE.md`.

**Upgrade note:** Metadata only. No code, schema, or behavioral changes.

## 2026.09.24.1

**Changed:** Bump @swamp/software-factory 2026.06.24.1 → 2026.09.24.2

**Changed:** Bump @webframp/gitlab 2026.09.18.1 → 2026.09.23.1

## 2026.09.18.1

**Upgrade note:** Normalized `npm:zod` dependency version to 4.6.5 across the
repo. No behavioral changes in this extension.
