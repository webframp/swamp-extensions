## 2026.11.29.1

**Changed:** Bump @aws-sdk/* 3.1173.0 → 3.1179.0 (2 packages)

## 2026.11.20.1

**Changed:** Bump @aws-sdk/* 3.1164.0 → 3.1173.0 (2 packages)

## 2026.11.10.1

**Changed:** Bump @aws-sdk/* 3.1139.0 → 3.1164.0 (2 packages)

## 2026.11.03.1

**Changed:** Bump zod 4.6.5 → 4.6.7

## 2026.10.14.1

**Added:** The manifest now declares `license: Apache-2.0` (SPDX). The registry quality rubric scores a declared license separately from the bundled `LICENSE.md`.

**Upgrade note:** Metadata only. No code, schema, or behavioral changes.

## 2026.09.24.2

**Changed:** Bump @aws-sdk/* 3.1133.0 → 3.1139.0 (2 packages)

## 2026.09.24.1

**Added:** `get_metric_data` method. Same arguments as `get_data` plus optional
`instanceName`, but calls `GetMetricData` instead of `GetMetricStatistics`:
paginated via `NextToken` (bounded at 10 pages), and usable by roles granted
only `cloudwatch:GetMetricData`. Writes the existing `metric_data` resource.

**Added:** Optional `sum` and `truncated` fields on `metric_data`, set by
`get_metric_data`. `sum` is the total of all datapoint values, or `null` when
the metric returned none (unknown, not zero). `truncated` is `true` when
pagination stopped at its cap.

**Changed:** Nothing for existing methods. `get_data` still calls
`GetMetricStatistics`. Stored resources from earlier versions remain valid: the
new fields are optional.
