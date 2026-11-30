/**
 * AWS CloudWatch Alarm Investigation Model.
 *
 * Investigates CloudWatch alarms by correlating alarm history, metric
 * statistics, and SNS subscriptions.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  CloudWatchClient,
  DescribeAlarmHistoryCommand,
  DescribeAlarmsCommand,
  GetMetricStatisticsCommand,
  type MetricAlarm,
} from "npm:@aws-sdk/client-cloudwatch@3.1179.0";
import {
  ListSubscriptionsByTopicCommand,
  SNSClient,
} from "npm:@aws-sdk/client-sns@3.1179.0";
import { fromIni } from "npm:@aws-sdk/credential-providers@3.1179.0";

const EXTENSION_NAME = "@webframp/aws/alarm-investigation";

const MAX_PAGES = 10;

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  region: z
    .string()
    .default("us-east-1")
    .describe("AWS region for CloudWatch and SNS"),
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

const SnsTopicSchema = z.object({
  arn: z.string(),
  subscriptionCount: z.number(),
  protocols: z.array(z.string()),
});

const AlarmDetailSchema = z.object({
  alarmName: z.string(),
  namespace: z.string().nullable(),
  metricName: z.string().nullable(),
  state: z.enum(["OK", "ALARM", "INSUFFICIENT_DATA"]),
  daysInCurrentState: z.number(),
  hasAlarmActions: z.boolean(),
  sns_topics: z.array(SnsTopicSchema),
  recentDataPoints: z.number().nullable(),
  lastMetricTimestamp: z.string().nullable(),
  verdict: z.enum([
    "stale",
    "silent",
    "noisy",
    "orphaned",
    "healthy",
    "unknown",
  ]),
  verdictReason: z.string(),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const TriageSummarySchema = z.object({
  total: z.number(),
  byVerdict: z.record(z.string(), z.number()),
  byState: z.record(z.string(), z.number()),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// =============================================================================
// Internal Types
// =============================================================================

type Verdict =
  | "stale"
  | "silent"
  | "noisy"
  | "orphaned"
  | "healthy"
  | "unknown";

type AlarmDetail = z.infer<typeof AlarmDetailSchema>;
type SnsTopicInfo = z.infer<typeof SnsTopicSchema>;

// =============================================================================
// Helper Functions
// =============================================================================

/** Sanitize an alarm name into a valid resource instance name. */
function sanitize(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

/**
 * Count StateUpdate history entries in the last N days for a given alarm.
 */
async function countRecentStateChanges(
  client: CloudWatchClient,
  alarmName: string,
  days: number,
): Promise<number> {
  const startDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const command = new DescribeAlarmHistoryCommand({
    AlarmName: alarmName,
    HistoryItemType: "StateUpdate",
    StartDate: startDate,
    EndDate: new Date(),
    MaxRecords: 100,
  });
  let response;
  try {
    response = await client.send(command);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `DescribeAlarmHistory failed for alarm "${alarmName}": ${message}`,
    );
  }
  return (response.AlarmHistoryItems ?? []).length;
}

/**
 * Count non-null metric data points in the last 24 h for a given alarm's
 * metric. Returns null when no metric info is available (e.g. composite alarms
 * or alarms with no namespace).
 */
async function getRecentMetricStats(
  client: CloudWatchClient,
  alarm: MetricAlarm,
): Promise<{ count: number; lastTimestamp: string | null } | null> {
  if (!alarm.Namespace || !alarm.MetricName) return null;

  const endTime = new Date();
  const startTime = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const command = new GetMetricStatisticsCommand({
    Namespace: alarm.Namespace,
    MetricName: alarm.MetricName,
    StartTime: startTime,
    EndTime: endTime,
    Period: 3600, // 1-hour buckets → 24 data points max
    Statistics: ["SampleCount"],
    Dimensions: (alarm.Dimensions ?? []).map((d) => ({
      Name: d.Name ?? "",
      Value: d.Value ?? "",
    })),
  });

  let response;
  try {
    response = await client.send(command);
  } catch {
    // GetMetricStatistics can fail for anomaly-detection alarms etc.
    return null;
  }

  const pts = response.Datapoints ?? [];
  if (pts.length === 0) return { count: 0, lastTimestamp: null };

  pts.sort((a, b) =>
    new Date(b.Timestamp ?? 0).getTime() -
    new Date(a.Timestamp ?? 0).getTime()
  );
  return {
    count: pts.length,
    lastTimestamp: pts[0].Timestamp?.toISOString() ?? null,
  };
}

/**
 * Resolve SNS topic subscription counts and protocols for all alarm actions
 * that are SNS ARNs.
 */
async function resolveSnsTopics(
  snsClient: SNSClient,
  alarmActions: string[],
): Promise<SnsTopicInfo[]> {
  const snsArns = alarmActions.filter((a) => a.startsWith("arn:aws:sns:"));
  const results: SnsTopicInfo[] = [];

  for (const arn of snsArns) {
    try {
      const subscriptions: { Protocol?: string }[] = [];
      let nextToken: string | undefined;
      let pages = 0;
      do {
        const response = await snsClient.send(
          new ListSubscriptionsByTopicCommand({
            TopicArn: arn,
            NextToken: nextToken,
          }),
        );
        subscriptions.push(...(response.Subscriptions ?? []));
        nextToken = response.NextToken;
        pages++;
      } while (nextToken && pages < MAX_PAGES);
      const protocols = [
        ...new Set(
          subscriptions.map((s) => s.Protocol).filter(Boolean) as string[],
        ),
      ];
      results.push({
        arn,
        subscriptionCount: subscriptions.length,
        protocols,
      });
    } catch {
      // Topic may have been deleted or IAM may not permit describe.
      results.push({ arn, subscriptionCount: 0, protocols: [] });
    }
  }
  return results;
}

/** Compute the verdict and reason for a single enriched alarm. */
function classify(
  alarm: MetricAlarm,
  daysInState: number,
  stateChanges7d: number,
  metricStats: { count: number; lastTimestamp: string | null } | null,
): { verdict: Verdict; verdictReason: string } {
  const state = alarm.StateValue;
  const hasActions = (alarm.AlarmActions ?? []).length > 0 &&
    (alarm.ActionsEnabled ?? false);

  // Orphaned: INSUFFICIENT_DATA for > 365 days (metric almost certainly dead)
  if (state === "INSUFFICIENT_DATA" && daysInState > 365) {
    return {
      verdict: "orphaned",
      verdictReason:
        `INSUFFICIENT_DATA for ${daysInState} days — metric likely deleted or filter broken`,
    };
  }

  // Silent: in ALARM but fires nowhere
  if (state === "ALARM" && !hasActions) {
    return {
      verdict: "silent",
      verdictReason: "In ALARM with no alarm actions — alert fires nowhere",
    };
  }

  // Stale: in ALARM for > 180 days
  if (state === "ALARM" && daysInState > 180) {
    return {
      verdict: "stale",
      verdictReason:
        `In ALARM for ${daysInState} days — likely unresolved or forgotten`,
    };
  }

  // Noisy: state changed > 5 times in last 7 days
  if (stateChanges7d > 5) {
    const capNote = stateChanges7d >= 100
      ? " (capped at 100 per API page)"
      : "";
    return {
      verdict: "noisy",
      verdictReason:
        `${stateChanges7d}${capNote} state changes in the last 7 days — threshold may need tuning`,
    };
  }

  // Healthy: OK, has actions, has recent data
  if (
    state === "OK" &&
    hasActions &&
    metricStats !== null &&
    metricStats.count > 0
  ) {
    return {
      verdict: "healthy",
      verdictReason:
        `OK with ${metricStats.count} data points in the last 24 h and active action targets`,
    };
  }

  return {
    verdict: "unknown",
    verdictReason: "Does not clearly match any known anti-pattern",
  };
}

/**
 * Full enrichment pipeline for a single alarm.
 * Calls CloudWatch for metric stats and history, SNS for subscriptions.
 */
async function enrichAlarm(
  cwClient: CloudWatchClient,
  snsClient: SNSClient,
  alarm: MetricAlarm,
): Promise<AlarmDetail> {
  const now = Date.now();
  const stateTs = alarm.StateUpdatedTimestamp
    ? alarm.StateUpdatedTimestamp.getTime()
    : now;
  const daysInCurrentState = Math.floor(
    (now - stateTs) / (1000 * 60 * 60 * 24),
  );

  const [stateChanges7d, metricStats, sns_topics] = await Promise.all([
    countRecentStateChanges(cwClient, alarm.AlarmName ?? "", 7),
    getRecentMetricStats(cwClient, alarm),
    resolveSnsTopics(snsClient, alarm.AlarmActions ?? []),
  ]);

  const hasAlarmActions = (alarm.AlarmActions ?? []).length > 0 &&
    (alarm.ActionsEnabled ?? false);

  const { verdict, verdictReason } = classify(
    alarm,
    daysInCurrentState,
    stateChanges7d,
    metricStats,
  );

  return {
    alarmName: alarm.AlarmName ?? "",
    namespace: alarm.Namespace ?? null,
    metricName: alarm.MetricName ?? null,
    state: (alarm.StateValue as "OK" | "ALARM" | "INSUFFICIENT_DATA") ??
      "INSUFFICIENT_DATA",
    daysInCurrentState,
    hasAlarmActions,
    sns_topics,
    recentDataPoints: metricStats?.count ?? null,
    lastMetricTimestamp: metricStats?.lastTimestamp ?? null,
    verdict,
    verdictReason,
    fetchedAt: new Date().toISOString(),
  };
}

// =============================================================================
// Model Definition
// =============================================================================

/**
 * CloudWatch alarm investigation and triage model.
 *
 * Enriches alarms with metric activity, SNS subscriptions, state-change
 * history, and a verdict classifying each alarm as healthy, stale, silent,
 * noisy, orphaned, or unknown.
 */
export const model = {
  type: "@webframp/aws/alarm-investigation",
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
      toVersion: "2026.08.24.1",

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
      toVersion: "2026.10.21.1",
      description:
        "No schema changes — documentation recommends SSO, named profiles, or an attached IAM role for AWS credentials",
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
    alarm_detail: {
      description: "Enriched detail for a single CloudWatch alarm",
      schema: AlarmDetailSchema,
      lifetime: "2h" as const,
      garbageCollection: 10,
    },
    triage_summary: {
      description: "Aggregate verdict counts from a triage run",
      schema: TriageSummarySchema,
      lifetime: "2h" as const,
      garbageCollection: 5,
    },
  },

  methods: {
    investigate: {
      description:
        "Deep-dive enrichment for a single alarm: metric data, SNS subscriptions, days in state, and a verdict",
      arguments: z.object({
        alarmName: z
          .string()
          .min(1, "alarmName must not be empty")
          .describe("The exact CloudWatch alarm name to investigate"),
      }),
      execute: async (
        args: { alarmName: string },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
            warn: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const { region } = context.globalArgs;
        const { alarmName } = args;

        context.logger.info("Investigating alarm {alarmName}", { alarmName });

        const cwClient = new CloudWatchClient(
          makeClientConfig(context.globalArgs),
        );
        const snsClient = new SNSClient(makeClientConfig(context.globalArgs));
        try {
          const command = new DescribeAlarmsCommand({
            AlarmNames: [alarmName],
          });
          let response;
          try {
            response = await cwClient.send(command);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(
              `DescribeAlarms failed for alarm "${alarmName}" in region ${region}: ${message}`,
            );
          }

          const alarms: MetricAlarm[] = [
            ...(response.MetricAlarms ?? []),
          ];

          if (alarms.length === 0) {
            throw new Error(
              `Alarm not found: "${alarmName}" in region ${region}`,
            );
          }

          const alarm = alarms[0];
          context.logger.info(
            "Fetched alarm definition for {alarmName}, enriching",
            { alarmName },
          );

          const detail = await enrichAlarm(cwClient, snsClient, alarm);

          context.logger.info(
            "Alarm {alarmName} verdict: {verdict} — {reason}",
            {
              alarmName,
              verdict: detail.verdict,
              reason: detail.verdictReason,
            },
          );

          const handle = await context.writeResource(
            "alarm_detail",
            sanitize(alarmName),
            {
              ...detail,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          cwClient.destroy();
          snsClient.destroy();
        }
      },
    },

    triage: {
      description:
        "Enrich all alarms in the account and assign a verdict to each (factory method — one alarm_detail resource per alarm, plus a triage_summary)",
      arguments: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .default(100)
          .describe("Maximum number of alarms to process"),
        stateFilter: z
          .enum(["OK", "ALARM", "INSUFFICIENT_DATA"])
          .optional()
          .describe("Restrict triage to alarms in this state"),
      }),
      execute: async (
        args: {
          limit: number;
          stateFilter?: "OK" | "ALARM" | "INSUFFICIENT_DATA";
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
            warn: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const { limit, stateFilter } = args;

        context.logger.info(
          "Starting triage (limit={limit}, stateFilter={stateFilter})",
          { limit, stateFilter: stateFilter ?? "all" },
        );

        const cwClient = new CloudWatchClient(
          makeClientConfig(context.globalArgs),
        );
        const snsClient = new SNSClient(makeClientConfig(context.globalArgs));
        try {
          // Fetch all alarms, paginating up to `limit`
          const alarms: MetricAlarm[] = [];
          let nextToken: string | undefined;

          do {
            const command = new DescribeAlarmsCommand({
              StateValue: stateFilter,
              NextToken: nextToken,
              MaxRecords: Math.min(100, limit - alarms.length),
            });
            let response;
            try {
              response = await cwClient.send(command);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              throw new Error(
                `DescribeAlarms failed during triage (stateFilter=${
                  stateFilter ?? "none"
                }): ${message}`,
              );
            }

            if (response.MetricAlarms) {
              for (const alarm of response.MetricAlarms) {
                if (alarms.length >= limit) break;
                alarms.push(alarm);
              }
            }

            nextToken = response.NextToken;
          } while (nextToken && alarms.length < limit);

          context.logger.info(
            "Fetched {count} alarms, beginning enrichment",
            { count: alarms.length },
          );

          // Enrich sequentially to avoid rate-limiting CloudWatch/SNS APIs.
          const handles: { name: string }[] = [];
          const verdictCounts: Record<string, number> = {};
          const stateCounts: Record<string, number> = {};

          for (let i = 0; i < alarms.length; i++) {
            const alarm = alarms[i];
            context.logger.info("Enriching {alarmName}", {
              alarmName: alarm.AlarmName ?? "",
            });

            let detail: AlarmDetail;
            try {
              detail = await enrichAlarm(cwClient, snsClient, alarm);
            } catch (err) {
              context.logger.warn(
                "Failed to enrich alarm {alarmName}: {error}",
                {
                  alarmName: alarm.AlarmName ?? "",
                  error: String(err),
                },
              );
              // Write a degraded record so the alarm still appears in output.
              detail = {
                alarmName: alarm.AlarmName ?? "",
                namespace: alarm.Namespace ?? null,
                metricName: alarm.MetricName ?? null,
                state: (alarm.StateValue as
                  | "OK"
                  | "ALARM"
                  | "INSUFFICIENT_DATA") ?? "INSUFFICIENT_DATA",
                daysInCurrentState: 0,
                hasAlarmActions: (alarm.AlarmActions ?? []).length > 0 &&
                  (alarm.ActionsEnabled ?? false),
                sns_topics: [],
                recentDataPoints: null,
                lastMetricTimestamp: null,
                verdict: "unknown",
                verdictReason: `Enrichment failed: ${String(err)}`,
                fetchedAt: new Date().toISOString(),
              };
            }

            verdictCounts[detail.verdict] =
              (verdictCounts[detail.verdict] ?? 0) +
              1;
            stateCounts[detail.state] = (stateCounts[detail.state] ?? 0) + 1;

            const handle = await context.writeResource(
              "alarm_detail",
              `${sanitize(alarm.AlarmName ?? "unknown")}-${i}`,
              {
                ...detail,
                fetchedAt: new Date().toISOString(),
                durationMs: Date.now() - startMs,
                collectedBy: EXTENSION_NAME,
              },
            );
            handles.push(handle);
          }

          context.logger.info(
            "Triage complete — {total} alarms processed",
            { total: alarms.length },
          );

          const summaryHandle = await context.writeResource(
            "triage_summary",
            "summary",
            {
              total: alarms.length,
              byVerdict: verdictCounts,
              byState: stateCounts,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          handles.push(summaryHandle);

          return { dataHandles: handles };
        } finally {
          cwClient.destroy();
          snsClient.destroy();
        }
      },
    },
  },
};
