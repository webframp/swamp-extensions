/**
 * AWS CloudWatch Metrics operations model for swamp.
 *
 * Provides methods to list, retrieve, and analyze CloudWatch metrics across
 * AWS namespaces. Supports configurable statistics, automatic period
 * calculation, trend detection via linear regression, and anomaly
 * identification using standard-deviation thresholds.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  CloudWatchClient,
  type Datapoint,
  type Dimension,
  GetMetricDataCommand,
  GetMetricStatisticsCommand,
  ListMetricsCommand,
} from "npm:@aws-sdk/client-cloudwatch@3.1179.0";
import { fromIni } from "npm:@aws-sdk/credential-providers@3.1179.0";

const EXTENSION_NAME = "@webframp/aws/metrics";

/** Bound on GetMetricData pagination (each page holds up to 100,800 datapoints). */
const MAX_METRIC_DATA_PAGES = 10;

/** Local type for SDK dimension responses where Name and Value are optional in list responses. */
interface AwsDimension {
  Name?: string;
  Value?: string;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** Schema for global arguments accepted by the metrics model. */
const GlobalArgsSchema = z.object({
  region: z
    .string()
    .default("us-east-1")
    .describe("AWS region for CloudWatch Metrics"),
  profile: z
    .string()
    .min(1)
    .optional()
    .describe(
      "AWS shared-config profile to resolve credentials from (fromIni / SSO " +
        "token cache). Omit to use the default credential chain.",
    ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/**
 * Build base AWS client configuration with region and optional profile credentials.
 * When `profile` is set, credentials resolve via fromIni (supports SSO token
 * cache and shared config). When absent, the default credential chain applies.
 */
function makeClientConfig(
  globalArgs: GlobalArgs,
): { region: string; credentials?: ReturnType<typeof fromIni> } {
  return {
    region: globalArgs.region,
    ...(globalArgs.profile
      ? { credentials: fromIni({ profile: globalArgs.profile }) }
      : {}),
  };
}

/** Schema describing a single CloudWatch dimension (name/value pair). */
const DimensionSchema = z.object({
  name: z.string(),
  value: z.string(),
});

/** Schema describing a CloudWatch metric identifier. */
const MetricSchema = z.object({
  namespace: z.string(),
  metricName: z.string(),
  dimensions: z.array(DimensionSchema),
});

/** Schema for the metric list resource. */
const MetricListSchema = z.object({
  namespace: z.string().nullable(),
  metrics: z.array(MetricSchema),
  count: z.number(),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

/** Schema for a single metric data point. */
const DatapointSchema = z.object({
  timestamp: z.string(),
  value: z.number(),
  unit: z.string().nullable(),
});

/** Schema for the metric data resource. */
const MetricDataSchema = z.object({
  metric: MetricSchema,
  statistic: z.string(),
  period: z.number(),
  datapoints: z.array(DatapointSchema),
  timeRange: z.object({
    start: z.string(),
    end: z.string(),
  }),
  sum: z.number().nullable().optional().describe(
    "Sum of all datapoint values (get_metric_data). Null when the metric " +
      "returned no datapoints, which means unknown rather than zero.",
  ),
  truncated: z.boolean().optional().describe(
    "True when pagination was capped and datapoints may be missing " +
      "(get_metric_data)",
  ),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

/** Schema for the metric analysis resource including trend and anomalies. */
const MetricAnalysisSchema = z.object({
  metric: MetricSchema,
  statistic: z.string(),
  timeRange: z.object({
    start: z.string(),
    end: z.string(),
  }),
  summary: z.object({
    min: z.number(),
    max: z.number(),
    avg: z.number(),
    sum: z.number(),
    count: z.number(),
  }),
  trend: z.enum(["increasing", "decreasing", "stable", "insufficient_data"]),
  anomalies: z.array(z.object({
    timestamp: z.string(),
    value: z.number(),
    deviation: z.number(),
  })),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// ---------------------------------------------------------------------------
// Helper Functions
// ---------------------------------------------------------------------------

/**
 * Parse a time string into a {@link Date}.
 *
 * Accepts relative durations (`30m`, `1h`, `2d`) and ISO 8601 timestamps.
 * Falls back to one hour ago when the input cannot be parsed.
 *
 * @param timeStr - Relative duration or ISO 8601 date string.
 * @returns Resolved {@link Date} instance.
 */
function parseRelativeTime(timeStr: string): Date {
  const now = new Date();

  const match = timeStr.match(/^(\d+)([mhd])$/);
  if (match) {
    const value = parseInt(match[1], 10);
    const unit = match[2];

    switch (unit) {
      case "m":
        return new Date(now.getTime() - value * 60 * 1000);
      case "h":
        return new Date(now.getTime() - value * 60 * 60 * 1000);
      case "d":
        return new Date(now.getTime() - value * 24 * 60 * 60 * 1000);
    }
  }

  const parsed = new Date(timeStr);
  if (!isNaN(parsed.getTime())) {
    return parsed;
  }

  return new Date(now.getTime() - 60 * 60 * 1000);
}

/**
 * Calculate an appropriate CloudWatch period in seconds for the given time range.
 *
 * Targets roughly 60 data points by choosing a period that scales with the
 * duration between {@link startTime} and {@link endTime}.
 *
 * @param startTime - Beginning of the time range.
 * @param endTime - End of the time range.
 * @returns Period in seconds.
 */
function calculatePeriod(startTime: Date, endTime: Date): number {
  const durationMs = endTime.getTime() - startTime.getTime();
  const durationHours = durationMs / (1000 * 60 * 60);

  // Target ~60 data points
  if (durationHours <= 1) return 60; // 1 minute
  if (durationHours <= 6) return 300; // 5 minutes
  if (durationHours <= 24) return 900; // 15 minutes
  if (durationHours <= 72) return 3600; // 1 hour
  return 86400; // 1 day
}

/**
 * Determine the directional trend of a series of data points using simple
 * linear regression.
 *
 * The slope is normalized against the mean value so that comparisons are
 * scale-independent. A normalized slope below 0.01 is considered stable.
 *
 * @param datapoints - Time-ordered metric data points.
 * @returns One of `"increasing"`, `"decreasing"`, `"stable"`, or `"insufficient_data"`.
 */
function calculateTrend(
  datapoints: Array<{ timestamp: string; value: number }>,
): "increasing" | "decreasing" | "stable" | "insufficient_data" {
  if (datapoints.length < 3) return "insufficient_data";

  // Simple linear regression
  const n = datapoints.length;
  const sorted = [...datapoints].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
  );

  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;

  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += sorted[i].value;
    sumXY += i * sorted[i].value;
    sumX2 += i * i;
  }

  const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
  const avgValue = sumY / n;

  // Normalize slope relative to average value
  const normalizedSlope = avgValue !== 0 ? slope / avgValue : 0;

  if (Math.abs(normalizedSlope) < 0.01) return "stable";
  return normalizedSlope > 0 ? "increasing" : "decreasing";
}

/**
 * Identify anomalous data points whose values exceed a given number of
 * standard deviations from the mean.
 *
 * Returns at most 10 anomalies, sorted by descending deviation magnitude.
 *
 * @param datapoints - Time-ordered metric data points.
 * @param threshold - Number of standard deviations above which a value is anomalous.
 * @returns Array of anomalous data points with their deviation scores.
 */
function findAnomalies(
  datapoints: Array<{ timestamp: string; value: number }>,
  threshold: number = 2,
): Array<{ timestamp: string; value: number; deviation: number }> {
  if (datapoints.length < 5) return [];

  const values = datapoints.map((d) => d.value);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + Math.pow(v - mean, 2), 0) /
    values.length;
  const stdDev = Math.sqrt(variance);

  if (stdDev === 0) return [];

  return datapoints
    .map((d) => ({
      timestamp: d.timestamp,
      value: d.value,
      deviation: Math.abs(d.value - mean) / stdDev,
    }))
    .filter((d) => d.deviation > threshold)
    .sort((a, b) => b.deviation - a.deviation)
    .slice(0, 10);
}

// ---------------------------------------------------------------------------
// Model Definition
// ---------------------------------------------------------------------------

/**
 * CloudWatch Metrics model definition.
 *
 * Exposes five methods -- `list_metrics`, `get_data`, `analyze`,
 * `get_ec2_cpu`, and `get_lambda_metrics` -- that query and analyze
 * CloudWatch metric data. Resources are written with one-hour lifetimes
 * for caching.
 */
export const model = {
  type: "@webframp/aws/metrics",
  version: "2026.11.29.1",
  globalArguments: GlobalArgsSchema,

  upgrades: [
    {
      toVersion: "2026.07.30.1",
      description: "Add optional profile global argument for multi-account use",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.05.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.20.1",
      description: "Dependency bump, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.1",
      description:
        "Tighten namespace/metricName/instanceId/functionName validation, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.2",
      description: "Error-message quality improvements, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.24.2",
      description: "No schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },

    {
      toVersion: "2026.08.24.3",

      description:
        "Added optional durationMs, collectedBy, and fetchedAt output metadata fields",

      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.25.1",
      description: "Label metadata update, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.26.1",
      description: "Fix missing upgrade description metadata",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.26.2",
      description:
        "No schema changes — restored inline npm:zod specifier for registry scoring; retained strict mode",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.28.1",
      description:
        "No schema changes — restored inline npm:zod specifier for registry scoring; retained strict mode",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.28.2",
      description:
        "No schema changes — normalized license to Apache-2.0 and corrected copyright holder to Sean Escriva",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.29.1",
      description:
        "Dependency bump: AWS SDK 3.1120.0 → 3.1121.0, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.04.1",
      description:
        "Dependency bump: AWS SDK 3.1121.0 → 3.1126.0, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.14.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.15.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.17.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.18.1",
      description:
        "Normalized zod dependency version to 4.6.5; no behavioral changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.24.1",
      description:
        "Add get_metric_data method; added optional sum and truncated fields to metric_data",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.24.2",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.14.1",
      description:
        "No schema changes — manifest now declares license: Apache-2.0 (SPDX)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.03.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.10.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.20.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.29.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],

  resources: {
    metric_list: {
      description: "List of CloudWatch metrics",
      schema: MetricListSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
    metric_data: {
      description: "CloudWatch metric data points",
      schema: MetricDataSchema,
      lifetime: "1h" as const,
      garbageCollection: 20,
    },
    metric_analysis: {
      description: "Metric analysis with trend and anomalies",
      schema: MetricAnalysisSchema,
      lifetime: "1h" as const,
      garbageCollection: 10,
    },
  },

  methods: {
    list_metrics: {
      description: "List available CloudWatch metrics by namespace",
      arguments: z.object({
        namespace: z
          .string()
          .optional()
          .describe("AWS namespace (e.g., AWS/EC2, AWS/Lambda)"),
        metricName: z
          .string()
          .optional()
          .describe("Filter by metric name"),
        limit: z
          .number()
          .default(100)
          .describe("Maximum number of metrics to return"),
      }),
      execute: async (
        args: { namespace?: string; metricName?: string; limit: number },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new CloudWatchClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const metrics: z.infer<typeof MetricSchema>[] = [];
          let nextToken: string | undefined;

          do {
            const command = new ListMetricsCommand({
              Namespace: args.namespace,
              MetricName: args.metricName,
              NextToken: nextToken,
            });
            let response;
            try {
              response = await client.send(command);
            } catch (err) {
              throw new Error(
                `Failed to list CloudWatch metrics${
                  args.namespace ? ` in namespace "${args.namespace}"` : ""
                }${
                  args.metricName ? ` (metricName="${args.metricName}")` : ""
                }: ${err instanceof Error ? err.message : String(err)}`,
                { cause: err },
              );
            }

            if (response.Metrics) {
              for (const m of response.Metrics) {
                if (metrics.length >= args.limit) break;
                metrics.push({
                  namespace: m.Namespace || "",
                  metricName: m.MetricName || "",
                  dimensions: (m.Dimensions || []).map((d: AwsDimension) => ({
                    name: d.Name || "",
                    value: d.Value || "",
                  })),
                });
              }
            }

            nextToken = response.NextToken;
          } while (nextToken && metrics.length < args.limit);

          const instanceName = args.namespace
            ? `ns-${args.namespace.replace(/\//g, "-")}`
            : "all";

          const handle = await context.writeResource(
            "metric_list",
            instanceName,
            {
              namespace: args.namespace || null,
              metrics,
              count: metrics.length,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Found {count} metrics", {
            count: metrics.length,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_data: {
      description: "Get metric data points for a specific metric",
      arguments: z.object({
        namespace: z.string().min(1).describe("AWS namespace (e.g., AWS/EC2)"),
        metricName: z.string().min(1).describe(
          "Metric name (e.g., CPUUtilization)",
        ),
        dimensions: z
          .array(
            z.object({
              name: z.string(),
              value: z.string(),
            }),
          )
          .default([])
          .describe("Metric dimensions"),
        statistic: z
          .enum(["Average", "Sum", "Minimum", "Maximum", "SampleCount"])
          .default("Average")
          .describe("Statistic to retrieve"),
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        period: z
          .number()
          .optional()
          .describe("Period in seconds (auto-calculated if not specified)"),
      }),
      execute: async (
        args: {
          namespace: string;
          metricName: string;
          dimensions: Array<{ name: string; value: string }>;
          statistic: "Average" | "Sum" | "Minimum" | "Maximum" | "SampleCount";
          startTime: string;
          endTime?: string;
          period?: number;
        },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new CloudWatchClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();
          const period = args.period || calculatePeriod(startTime, endTime);

          const dimensions: Dimension[] = args.dimensions.map((d) => ({
            Name: d.name,
            Value: d.value,
          }));

          const command = new GetMetricStatisticsCommand({
            Namespace: args.namespace,
            MetricName: args.metricName,
            Dimensions: dimensions.length > 0 ? dimensions : undefined,
            StartTime: startTime,
            EndTime: endTime,
            Period: period,
            Statistics: [args.statistic],
          });

          let response;
          try {
            response = await client.send(command);
          } catch (err) {
            throw new Error(
              `Failed to get metric statistics for "${args.namespace}/${args.metricName}": ${
                err instanceof Error ? err.message : String(err)
              }`,
              { cause: err },
            );
          }

          const datapoints = (response.Datapoints || [])
            .map((dp: Datapoint) => ({
              timestamp: dp.Timestamp?.toISOString() || "",
              value: (dp[args.statistic] as number) ?? 0,
              unit: dp.Unit || null,
            }))
            .sort(
              (a: { timestamp: string }, b: { timestamp: string }) =>
                new Date(a.timestamp).getTime() -
                new Date(b.timestamp).getTime(),
            );

          const dimStr = args.dimensions
            .map((d) => `${d.name}=${d.value}`)
            .join(",");
          const instanceName = `${args.namespace}-${args.metricName}-${
            dimStr || "all"
          }`.replace(
            /[\/\s]/g,
            "-",
          ).substring(0, 100);

          const handle = await context.writeResource(
            "metric_data",
            instanceName,
            {
              metric: {
                namespace: args.namespace,
                metricName: args.metricName,
                dimensions: args.dimensions,
              },
              statistic: args.statistic,
              period,
              datapoints,
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Retrieved {count} datapoints for {metric}", {
            count: datapoints.length,
            metric: args.metricName,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_metric_data: {
      description:
        "Get metric data points via GetMetricData (paginated), with their sum",
      arguments: z.object({
        namespace: z.string().min(1).describe("AWS namespace (e.g., AWS/Logs)"),
        metricName: z.string().min(1).describe(
          "Metric name (e.g., IncomingBytes)",
        ),
        dimensions: z
          .array(
            z.object({
              name: z.string(),
              value: z.string(),
            }),
          )
          .default([])
          .describe("Metric dimensions"),
        statistic: z
          .enum(["Average", "Sum", "Minimum", "Maximum", "SampleCount"])
          .default("Average")
          .describe("Statistic to retrieve"),
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        period: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "Period in seconds (auto-calculated if not specified; must be a " +
              "multiple of 60 for standard-resolution metrics)",
          ),
        instanceName: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Resource instance name to write. Defaults to namespace, metric " +
              "and dimensions. Set it to address the result from CEL.",
          ),
      }),
      execute: async (
        args: {
          namespace: string;
          metricName: string;
          dimensions: Array<{ name: string; value: string }>;
          statistic: "Average" | "Sum" | "Minimum" | "Maximum" | "SampleCount";
          startTime: string;
          endTime?: string;
          period?: number;
          instanceName?: string;
        },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new CloudWatchClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();
          const period = args.period ?? calculatePeriod(startTime, endTime);

          const dimensions: Dimension[] = args.dimensions.map((d) => ({
            Name: d.name,
            Value: d.value,
          }));

          const datapoints: Array<
            { timestamp: string; value: number; unit: string | null }
          > = [];
          let nextToken: string | undefined;
          let pages = 0;
          do {
            let response;
            try {
              response = await client.send(
                new GetMetricDataCommand({
                  StartTime: startTime,
                  EndTime: endTime,
                  NextToken: nextToken,
                  MetricDataQueries: [{
                    Id: "m0",
                    ReturnData: true,
                    MetricStat: {
                      Metric: {
                        Namespace: args.namespace,
                        MetricName: args.metricName,
                        Dimensions: dimensions.length > 0
                          ? dimensions
                          : undefined,
                      },
                      Period: period,
                      Stat: args.statistic,
                    },
                  }],
                }),
              );
            } catch (err) {
              throw new Error(
                `Failed to get metric data for "${args.namespace}/${args.metricName}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
                { cause: err },
              );
            }
            for (const result of response.MetricDataResults ?? []) {
              const timestamps = result.Timestamps ?? [];
              const values = result.Values ?? [];
              timestamps.forEach((ts: Date, i: number) => {
                datapoints.push({
                  timestamp: ts?.toISOString?.() ?? String(ts),
                  value: values[i] ?? 0,
                  // GetMetricData does not return a unit per datapoint.
                  unit: null,
                });
              });
            }
            nextToken = response.NextToken;
            pages++;
          } while (nextToken && pages < MAX_METRIC_DATA_PAGES);

          datapoints.sort(
            (a, b) =>
              new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
          );
          const sum = datapoints.length > 0
            ? datapoints.reduce((total, dp) => total + dp.value, 0)
            : null;

          const dimStr = args.dimensions
            .map((d) => `${d.name}=${d.value}`)
            .join(",");
          const instanceName = args.instanceName ??
            `${args.namespace}-${args.metricName}-${dimStr || "all"}`.replace(
              /[\/\s]/g,
              "-",
            ).substring(0, 100);

          const handle = await context.writeResource(
            "metric_data",
            instanceName,
            {
              metric: {
                namespace: args.namespace,
                metricName: args.metricName,
                dimensions: args.dimensions,
              },
              statistic: args.statistic,
              period,
              datapoints,
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              sum,
              truncated: Boolean(nextToken),
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Retrieved {count} datapoints for {metric}", {
            count: datapoints.length,
            metric: args.metricName,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    analyze: {
      description:
        "Analyze a metric for trends, anomalies, and summary statistics",
      arguments: z.object({
        namespace: z.string().min(1).describe("AWS namespace (e.g., AWS/EC2)"),
        metricName: z.string().min(1).describe(
          "Metric name (e.g., CPUUtilization)",
        ),
        dimensions: z
          .array(
            z.object({
              name: z.string(),
              value: z.string(),
            }),
          )
          .default([])
          .describe("Metric dimensions"),
        statistic: z
          .enum(["Average", "Sum", "Minimum", "Maximum", "SampleCount"])
          .default("Average")
          .describe("Statistic to analyze"),
        startTime: z
          .string()
          .default("6h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        anomalyThreshold: z
          .number()
          .default(2)
          .describe("Standard deviations for anomaly detection"),
      }),
      execute: async (
        args: {
          namespace: string;
          metricName: string;
          dimensions: Array<{ name: string; value: string }>;
          statistic: "Average" | "Sum" | "Minimum" | "Maximum" | "SampleCount";
          startTime: string;
          endTime?: string;
          anomalyThreshold: number;
        },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new CloudWatchClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();
          const period = calculatePeriod(startTime, endTime);

          const dimensions: Dimension[] = args.dimensions.map((d) => ({
            Name: d.name,
            Value: d.value,
          }));

          const command = new GetMetricStatisticsCommand({
            Namespace: args.namespace,
            MetricName: args.metricName,
            Dimensions: dimensions.length > 0 ? dimensions : undefined,
            StartTime: startTime,
            EndTime: endTime,
            Period: period,
            Statistics: [args.statistic],
          });

          let response;
          try {
            response = await client.send(command);
          } catch (err) {
            throw new Error(
              `Failed to get metric statistics for analysis of "${args.namespace}/${args.metricName}": ${
                err instanceof Error ? err.message : String(err)
              }`,
              { cause: err },
            );
          }

          const datapoints = (response.Datapoints || [])
            .map((dp: Datapoint) => ({
              timestamp: dp.Timestamp?.toISOString() || "",
              value: (dp[args.statistic] as number) ?? 0,
            }))
            .sort(
              (a: { timestamp: string }, b: { timestamp: string }) =>
                new Date(a.timestamp).getTime() -
                new Date(b.timestamp).getTime(),
            );

          // Calculate summary statistics
          const values = datapoints.map((d: { value: number }) => d.value);
          const summary = values.length > 0
            ? {
              min: Math.min(...values),
              max: Math.max(...values),
              avg: values.reduce((a: number, b: number) => a + b, 0) /
                values.length,
              sum: values.reduce((a: number, b: number) => a + b, 0),
              count: values.length,
            }
            : { min: 0, max: 0, avg: 0, sum: 0, count: 0 };

          // Calculate trend
          const trend = calculateTrend(datapoints);

          // Find anomalies
          const anomalies = findAnomalies(datapoints, args.anomalyThreshold);

          const dimStr = args.dimensions
            .map((d) => `${d.name}=${d.value}`)
            .join(",");
          const instanceName = `analysis-${args.namespace}-${args.metricName}-${
            dimStr || "all"
          }`
            .replace(/[\/\s]/g, "-")
            .substring(0, 100);

          const handle = await context.writeResource(
            "metric_analysis",
            instanceName,
            {
              metric: {
                namespace: args.namespace,
                metricName: args.metricName,
                dimensions: args.dimensions,
              },
              statistic: args.statistic,
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              summary,
              trend,
              anomalies,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Analysis complete: trend={trend}, anomalies={anomalyCount}",
            {
              trend,
              anomalyCount: anomalies.length,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_ec2_cpu: {
      description: "Convenience method to get EC2 CPU utilization",
      arguments: z.object({
        instanceId: z.string().min(1).describe("EC2 instance ID"),
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
      }),
      execute: async (
        args: { instanceId: string; startTime: string },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new CloudWatchClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = new Date();
          const period = calculatePeriod(startTime, endTime);

          const command = new GetMetricStatisticsCommand({
            Namespace: "AWS/EC2",
            MetricName: "CPUUtilization",
            Dimensions: [{ Name: "InstanceId", Value: args.instanceId }],
            StartTime: startTime,
            EndTime: endTime,
            Period: period,
            Statistics: ["Average", "Maximum"],
          });

          let response;
          try {
            response = await client.send(command);
          } catch (err) {
            throw new Error(
              `Failed to get CPUUtilization metric for EC2 instance "${args.instanceId}": ${
                err instanceof Error ? err.message : String(err)
              }`,
              { cause: err },
            );
          }

          const datapoints = (response.Datapoints || [])
            .map((dp: Datapoint) => ({
              timestamp: dp.Timestamp?.toISOString() || "",
              average: dp.Average ?? 0,
              maximum: dp.Maximum ?? 0,
              unit: dp.Unit || "Percent",
            }))
            .sort(
              (a: { timestamp: string }, b: { timestamp: string }) =>
                new Date(a.timestamp).getTime() -
                new Date(b.timestamp).getTime(),
            );

          const instanceName = `ec2-cpu-${args.instanceId}`;

          const handle = await context.writeResource(
            "metric_data",
            instanceName,
            {
              metric: {
                namespace: "AWS/EC2",
                metricName: "CPUUtilization",
                dimensions: [{ name: "InstanceId", value: args.instanceId }],
              },
              statistic: "Average",
              period,
              datapoints: datapoints.map((
                d: { timestamp: string; average: number; unit: string },
              ) => ({
                timestamp: d.timestamp,
                value: d.average,
                unit: d.unit,
              })),
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Retrieved CPU data for {instanceId}", {
            instanceId: args.instanceId,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_lambda_metrics: {
      description:
        "Get key Lambda function metrics (invocations, errors, duration)",
      arguments: z.object({
        functionName: z.string().min(1).describe("Lambda function name"),
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
      }),
      execute: async (
        args: { functionName: string; startTime: string },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new CloudWatchClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = new Date();
          const period = calculatePeriod(startTime, endTime);

          const metricQueries = [
            {
              Id: "invocations",
              MetricStat: {
                Metric: {
                  Namespace: "AWS/Lambda",
                  MetricName: "Invocations",
                  Dimensions: [{
                    Name: "FunctionName",
                    Value: args.functionName,
                  }],
                },
                Period: period,
                Stat: "Sum",
              },
            },
            {
              Id: "errors",
              MetricStat: {
                Metric: {
                  Namespace: "AWS/Lambda",
                  MetricName: "Errors",
                  Dimensions: [{
                    Name: "FunctionName",
                    Value: args.functionName,
                  }],
                },
                Period: period,
                Stat: "Sum",
              },
            },
            {
              Id: "duration",
              MetricStat: {
                Metric: {
                  Namespace: "AWS/Lambda",
                  MetricName: "Duration",
                  Dimensions: [{
                    Name: "FunctionName",
                    Value: args.functionName,
                  }],
                },
                Period: period,
                Stat: "Average",
              },
            },
            {
              Id: "throttles",
              MetricStat: {
                Metric: {
                  Namespace: "AWS/Lambda",
                  MetricName: "Throttles",
                  Dimensions: [{
                    Name: "FunctionName",
                    Value: args.functionName,
                  }],
                },
                Period: period,
                Stat: "Sum",
              },
            },
          ];

          const command = new GetMetricDataCommand({
            MetricDataQueries: metricQueries,
            StartTime: startTime,
            EndTime: endTime,
          });

          let response;
          try {
            response = await client.send(command);
          } catch (err) {
            throw new Error(
              `Failed to get Lambda metrics for function "${args.functionName}": ${
                err instanceof Error ? err.message : String(err)
              }`,
              { cause: err },
            );
          }

          const results: Record<
            string,
            Array<{ timestamp: string; value: number }>
          > = {};

          for (const result of response.MetricDataResults || []) {
            const id = result.Id || "unknown";
            const timestamps = result.Timestamps || [];
            const values = result.Values || [];

            results[id] = timestamps.map((ts: Date, i: number) => ({
              timestamp: ts.toISOString(),
              value: values[i] || 0,
            }));
          }

          const instanceName = `lambda-${
            args.functionName.replace(/[\/\s]/g, "-")
          }`;

          const handle = await context.writeResource(
            "metric_data",
            instanceName,
            {
              metric: {
                namespace: "AWS/Lambda",
                metricName: "multiple",
                dimensions: [{
                  name: "FunctionName",
                  value: args.functionName,
                }],
              },
              statistic: "multiple",
              period,
              datapoints: [], // Using custom structure
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              fetchedAt: new Date().toISOString(),
              // @ts-ignore - extending schema for Lambda-specific data
              lambdaMetrics: results,
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Retrieved Lambda metrics for {functionName}", {
            functionName: args.functionName,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },
  },
};
