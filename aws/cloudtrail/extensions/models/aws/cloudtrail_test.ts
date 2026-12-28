// AWS CloudTrail Model Tests
// SPDX-License-Identifier: Apache-2.0

import {
  assert,
  assertEquals,
  assertFalse,
  assertMatch,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import {
  CloudTrailClient,
  LookupEventsCommand,
} from "npm:@aws-sdk/client-cloudtrail@3.1179.0";
import { EC2Client } from "npm:@aws-sdk/client-ec2@3.1179.0";
import { STSClient } from "npm:@aws-sdk/client-sts@3.1179.0";
import {
  cidrContains,
  clientFactory,
  makeClientConfig,
  model,
  normalizeEvent,
  pacing,
  parseCidr,
  parseIp,
  parseRelativeTime,
} from "./cloudtrail.ts";

// =============================================================================
// Mock Helpers
// =============================================================================

interface SentCommand {
  name: string;
  region: string;
  // deno-lint-ignore no-explicit-any
  input: any;
}

// Tests page through mocks; the real 550 ms pause would only slow them down
pacing.pageDelayMs = 0;

/**
 * Replace CloudTrailClient/EC2Client send. The handler receives the command
 * and the client's region, which is how fan-out is observed. STS
 * GetCallerIdentity answers with `account` (default 123456789012) and is not
 * recorded in `sent` but in `stsRegions`; pass `account: null` to make it
 * fail everywhere, or `stsFailRegions` to fail only there.
 */
function mockClients(
  handler: (cmd: SentCommand) => unknown | Promise<unknown>,
  opts: {
    account?: string | null;
    stsFailRegions?: string[];
    /** STS in these regions never answers until its call is aborted. */
    stsHangRegions?: string[];
  } = {},
): {
  sent: SentCommand[];
  stsRegions: string[];
  stsSignals: (AbortSignal | undefined)[];
  restore: () => void;
} {
  const stsRegions: string[] = [];
  const stsSignals: (AbortSignal | undefined)[] = [];
  const sent: SentCommand[] = [];
  const ctOriginal = CloudTrailClient.prototype.send;
  const ec2Original = EC2Client.prototype.send;
  const stsOriginal = STSClient.prototype.send;
  const account = opts.account === undefined ? "123456789012" : opts.account;
  STSClient.prototype.send = async function (
    // deno-lint-ignore no-explicit-any
    this: any,
    _command: unknown,
    options?: { abortSignal?: AbortSignal },
  ) {
    const region = await this.config.region();
    stsRegions.push(region);
    stsSignals.push(options?.abortSignal);
    if (opts.stsHangRegions?.includes(region)) {
      await new Promise((_, reject) => {
        const signal = options?.abortSignal;
        if (signal?.aborted) reject(new Error("aborted"));
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    if (account === null || opts.stsFailRegions?.includes(region)) {
      throw new Error(`UnrecognizedClientException in ${region}`);
    }
    return {
      Account: account,
      Arn: `arn:aws:sts::${account}:assumed-role/ReadOnly/tester`,
    };
  } as unknown as typeof stsOriginal;
  const make = () =>
    // deno-lint-ignore no-explicit-any
    async function (this: any, command: any) {
      const region = await this.config.region();
      const cmd = {
        name: command.constructor.name,
        region,
        input: command.input,
      };
      sent.push(cmd);
      return await handler(cmd);
    };
  CloudTrailClient.prototype.send = make() as typeof ctOriginal;
  EC2Client.prototype.send = make() as typeof ec2Original;
  return {
    sent,
    stsRegions,
    stsSignals,
    restore: () => {
      CloudTrailClient.prototype.send = ctOriginal;
      EC2Client.prototype.send = ec2Original;
      STSClient.prototype.send = stsOriginal;
    },
  };
}

type Execute = typeof model.methods.lookup_events.execute;
type Ctx = Parameters<Execute>[1];

function run(
  args: Parameters<Execute>[0],
  globalArgs: Record<string, unknown> = { regions: ["us-east-1"] },
) {
  const t = createModelTestContext({ globalArgs });
  return {
    ...t,
    promise: model.methods.lookup_events.execute(
      args,
      t.context as unknown as Ctx,
    ),
  };
}

// deno-lint-ignore no-explicit-any
function lookupResult(t: ReturnType<typeof run>): any {
  const written = t.getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals(written[0].specName, "lookup");
  return written[0].data;
}

// =============================================================================
// Test Data
// =============================================================================

const ROLE_ARN = "arn:aws:iam::123456789012:role/web-server-role";

function roleEvent(opts: {
  id: string;
  time: string;
  name: string;
  source?: string;
  ip: string;
  key: string;
  session?: string;
  ua?: string;
  errorCode?: string;
  errorMessage?: string;
  requestParameters?: unknown;
}) {
  const session = opts.session ?? "i-0abc";
  return {
    EventId: opts.id,
    EventName: opts.name,
    EventSource: opts.source ?? "s3.amazonaws.com",
    EventTime: new Date(opts.time),
    Username: session,
    AccessKeyId: opts.key,
    ReadOnly: "true",
    Resources: [{ ResourceType: "AWS::S3::Bucket", ResourceName: "bucket-a" }],
    CloudTrailEvent: JSON.stringify({
      sourceIPAddress: opts.ip,
      userAgent: opts.ua ?? "aws-cli/2.0",
      readOnly: true,
      ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
      ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
      ...(opts.requestParameters !== undefined
        ? { requestParameters: opts.requestParameters }
        : {}),
      userIdentity: {
        type: "AssumedRole",
        arn:
          `arn:aws:sts::123456789012:assumed-role/web-server-role/${session}`,
        accessKeyId: opts.key,
        sessionContext: {
          sessionIssuer: {
            type: "Role",
            arn: ROLE_ARN,
            userName: "web-server-role",
          },
        },
      },
    }),
  };
}

const serviceEvent = {
  EventId: "svc-1",
  EventName: "DescribeAutoScalingGroups",
  EventSource: "autoscaling.amazonaws.com",
  EventTime: new Date("2026-12-10T10:00:00Z"),
  CloudTrailEvent: JSON.stringify({
    sourceIPAddress: "config.amazonaws.com",
    userAgent: "config.amazonaws.com",
    userIdentity: { type: "AWSService", invokedBy: "config.amazonaws.com" },
  }),
};

// =============================================================================
// Structure
// =============================================================================

Deno.test("model has correct type", () => {
  assertEquals(model.type, "@webframp/aws/cloudtrail");
});

Deno.test("model version matches CalVer", () => {
  assertMatch(model.version, /^\d{4}\.\d{2}\.\d{2}\.\d+$/);
});

Deno.test("model exposes one resource and one method", () => {
  assertEquals(Object.keys(model.resources), ["lookup"]);
  assertEquals(Object.keys(model.methods), ["lookup_events"]);
});

Deno.test("global args default to us-east-1 and reject an empty list", () => {
  assertEquals(model.globalArguments.parse({}).regions, ["us-east-1"]);
  assertFalse(model.globalArguments.safeParse({ regions: [] }).success);
});

Deno.test("arguments reject an invalid CIDR", () => {
  const schema = model.methods.lookup_events.arguments;
  assertFalse(schema.safeParse({ sourceCidrs: ["not-an-ip"] }).success);
  assertFalse(schema.safeParse({ sourceCidrs: ["10.0.0.0/33"] }).success);
  assert(
    schema.safeParse({ sourceCidrs: ["10.0.0.0/8", "2001:db8::/32"] })
      .success,
  );
});

// =============================================================================
// IP / CIDR helpers
// =============================================================================

Deno.test("parseIp handles IPv4, IPv6 and rejects hostnames", () => {
  assertEquals(parseIp("192.0.2.1")?.version, 4);
  assertEquals(parseIp("2001:db8::1")?.version, 6);
  assertEquals(parseIp("::ffff:192.0.2.1")?.version, 6);
  assertEquals(parseIp("fe80::1%eth0")?.version, 6);
  assertEquals(parseIp("config.amazonaws.com"), null);
  assertEquals(parseIp("256.0.0.1"), null);
  assertEquals(parseIp("1:2:3:4:5:6:7:8:9"), null);
  assertEquals(parseIp("1::2::3"), null);
});

Deno.test("cidrContains matches on prefix boundaries", () => {
  const v4 = parseCidr("146.70.115.0/24")!;
  assert(cidrContains(v4, "146.70.115.167"));
  assertFalse(cidrContains(v4, "146.70.116.1"));
  assertFalse(cidrContains(v4, "2001:db8::1"));
  assertFalse(cidrContains(v4, "autoscaling.amazonaws.com"));

  const odd = parseCidr("10.0.0.0/13")!;
  assert(cidrContains(odd, "10.7.255.255"));
  assertFalse(cidrContains(odd, "10.8.0.0"));

  const host = parseCidr("203.0.113.9")!;
  assertEquals(host.prefix, 32);
  assert(cidrContains(host, "203.0.113.9"));
  assertFalse(cidrContains(host, "203.0.113.10"));

  const all = parseCidr("0.0.0.0/0")!;
  assert(cidrContains(all, "8.8.8.8"));

  const v6 = parseCidr("2001:db8::/32")!;
  assert(cidrContains(v6, "2001:db8:ffff::1"));
  assertFalse(cidrContains(v6, "2001:db9::1"));
});

// =============================================================================
// normalizeEvent
// =============================================================================

Deno.test("normalizeEvent groups an assumed-role session under its role", () => {
  const ev = normalizeEvent(
    roleEvent({
      id: "e1",
      time: "2026-12-10T15:00:00Z",
      name: "ListBuckets",
      ip: "146.70.115.167",
      key: "ASIAEXAMPLE1",
      errorCode: "AccessDenied",
      errorMessage: "denied",
      requestParameters: { bucketName: "bucket-a" },
    }),
    "us-east-1",
  );
  assertEquals(ev.principalArn, ROLE_ARN);
  assertEquals(ev.principalType, "AssumedRole");
  assertEquals(ev.userName, "web-server-role");
  assertEquals(ev.sessionName, "i-0abc");
  assertEquals(ev.accessKeyId, "ASIAEXAMPLE1");
  assertEquals(ev.sourceIp, "146.70.115.167");
  assertEquals(ev.errorCode, "AccessDenied");
  assertEquals(ev.errorMessage, "denied");
  assertEquals(ev.readOnly, true);
  assertEquals(ev.eventTime, "2026-12-10T15:00:00.000Z");
  assertEquals(ev.requestParameters, '{"bucketName":"bucket-a"}');
  assertEquals(ev.resources, [{ type: "AWS::S3::Bucket", name: "bucket-a" }]);
});

Deno.test("normalizeEvent names service principals and tolerates bad JSON", () => {
  const svc = normalizeEvent(serviceEvent, "eu-west-3");
  assertEquals(svc.principalArn, "AWSService:config.amazonaws.com");
  assertEquals(svc.sessionName, null);
  assertEquals(svc.errorCode, null);

  const broken = normalizeEvent(
    { EventId: "x", EventName: "Foo", CloudTrailEvent: "{not json" },
    "us-east-1",
  );
  assertEquals(broken.principalArn, "Unknown:unknown");
  assertEquals(broken.sourceIp, null);
});

Deno.test("normalizeEvent caps long requestParameters", () => {
  const ev = normalizeEvent(
    roleEvent({
      id: "e1",
      time: "2026-12-10T15:00:00Z",
      name: "PutObject",
      ip: "192.0.2.1",
      key: "K",
      requestParameters: { blob: "x".repeat(5000) },
    }),
    "us-east-1",
  );
  assert(ev.requestParameters!.length <= 1001);
  assert(ev.requestParameters!.endsWith("…"));
});

// =============================================================================
// lookup_events
// =============================================================================

Deno.test({
  name: "lookup_events fans out across regions in one run and aggregates",
  // SDK clients open connection pools that outlive the test
  sanitizeResources: false,
  fn: async () => {
    const { sent, restore } = mockClients(({ region }) => {
      if (region === "us-east-1") {
        return {
          Events: [
            roleEvent({
              id: "a",
              time: "2026-12-10T15:00:00Z",
              name: "ListBuckets",
              ip: "146.70.115.167",
              key: "ASIASTOLEN",
            }),
            roleEvent({
              id: "b",
              time: "2026-12-10T15:05:00Z",
              name: "GetCallerIdentity",
              source: "sts.amazonaws.com",
              ip: "146.70.115.167",
              key: "ASIASTOLEN",
              errorCode: "AccessDenied",
            }),
          ],
        };
      }
      if (region === "eu-west-3") {
        return {
          Events: [
            roleEvent({
              id: "c",
              time: "2026-12-09T08:00:00Z",
              name: "ListBuckets",
              ip: "15.237.1.1",
              key: "ASIASTOLEN",
            }),
          ],
        };
      }
      return { Events: [] };
    });
    try {
      const t = run(
        {
          attributeKey: "AccessKeyId",
          attributeValue: "ASIASTOLEN",
          startTime: "30d",
          includeEvents: true,
        },
        { regions: ["us-east-1", "eu-west-3", "eu-west-1"] },
      );
      await t.promise;
      const out = lookupResult(t);

      // One LookupEvents per region, each carrying the attribute
      const lookups = sent.filter((c) => c.name === "LookupEventsCommand");
      assertEquals(lookups.map((c) => c.region).sort(), [
        "eu-west-1",
        "eu-west-3",
        "us-east-1",
      ]);
      for (const c of lookups) {
        assertEquals(c.input.LookupAttributes, [
          { AttributeKey: "AccessKeyId", AttributeValue: "ASIASTOLEN" },
        ]);
        assertEquals(c.input.MaxResults, 50);
      }

      assertEquals(out.regionsQueried, 3);
      assertEquals(out.regionsFailed, 0);
      assertEquals(out.eventsMatched, 3);
      assertEquals(out.complete, true);
      assertEquals(out.callerCount, 1);

      const caller = out.callers[0];
      assertEquals(caller.principalArn, ROLE_ARN);
      assertEquals(caller.eventCount, 3);
      assertEquals(caller.errorCount, 1);
      assertEquals(caller.regions, ["eu-west-3", "us-east-1"]);
      assertEquals(caller.accessKeyIds, ["ASIASTOLEN"]);
      assertEquals(caller.sessionNames, ["i-0abc"]);
      assertEquals(caller.firstSeen, "2026-12-09T08:00:00.000Z");
      assertEquals(caller.lastSeen, "2026-12-10T15:05:00.000Z");

      // Per-source-IP breakdown keeps each address's own event names
      const external = caller.sourceIps.find((
        s: { sourceIp: string },
      ) => s.sourceIp === "146.70.115.167");
      assertEquals(external.eventCount, 2);
      assertEquals(external.errorCount, 1);
      assertEquals(
        external.eventNames.map((e: { name: string }) => e.name).sort(),
        ["GetCallerIdentity", "ListBuckets"],
      );

      const sts = caller.eventNames.find((
        e: { eventName: string },
      ) => e.eventName === "GetCallerIdentity");
      assertEquals(sts.errorCodes, [{ name: "AccessDenied", count: 1 }]);

      // Timeline is time-ordered across regions
      assertEquals(out.events.map((e: { eventId: string }) => e.eventId), [
        "c",
        "a",
        "b",
      ]);
      assertEquals(out.eventsTruncated, false);
      assertMatch(out.coverageNote, /management events only/);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events applies sourceCidrs and errorsOnly client-side",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(() => ({
      Events: [
        roleEvent({
          id: "a",
          time: "2026-12-10T15:00:00Z",
          name: "ListBuckets",
          ip: "146.70.115.167",
          key: "K",
        }),
        roleEvent({
          id: "b",
          time: "2026-12-10T15:01:00Z",
          name: "PutObject",
          ip: "146.70.115.200",
          key: "K",
          errorCode: "AccessDenied",
        }),
        roleEvent({
          id: "c",
          time: "2026-12-10T15:02:00Z",
          name: "PutObject",
          ip: "15.237.1.1",
          key: "K",
          errorCode: "AccessDenied",
        }),
        serviceEvent,
      ],
    }));
    try {
      const t = run({
        sourceCidrs: ["146.70.115.0/24"],
        errorsOnly: true,
        includeEvents: true,
      });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.eventsScanned, 4);
      assertEquals(out.eventsMatched, 1);
      assertEquals(out.events.map((e: { eventId: string }) => e.eventId), [
        "b",
      ]);
      assertEquals(out.filter.sourceCidrs, ["146.70.115.0/24"]);
      assertEquals(out.filter.errorsOnly, true);
      assertEquals(out.filter.attributeKey, null);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events paginates and marks a capped region truncated",
  sanitizeResources: false,
  fn: async () => {
    let page = 0;
    const { sent, restore } = mockClients(() => {
      page++;
      const events = Array.from({ length: 50 }, (_, i) =>
        roleEvent({
          id: `p${page}-${i}`,
          time: "2026-12-10T15:00:00Z",
          name: "ListBuckets",
          ip: "192.0.2.1",
          key: "K",
        }));
      return { Events: events, NextToken: `t${page}` };
    });
    try {
      const t = run({ maxEventsPerRegion: 120 });
      await t.promise;
      const out = lookupResult(t);
      const lookups = sent.filter((c) => c.name === "LookupEventsCommand");
      assertEquals(lookups.length, 3);
      assertEquals(lookups[1].input.NextToken, "t1");
      assertEquals(out.eventsScanned, 120);
      assertEquals(out.regions[0].truncated, true);
      assertEquals(out.truncated, true);
      assertEquals(out.complete, false);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events is not truncated when the last page ends the window",
  sanitizeResources: false,
  fn: async () => {
    let page = 0;
    const { restore } = mockClients(() => {
      page++;
      return {
        Events: [roleEvent({
          id: `p${page}`,
          time: "2026-12-10T15:00:00Z",
          name: "ListBuckets",
          ip: "192.0.2.1",
          key: "K",
        })],
        NextToken: page < 2 ? "more" : undefined,
      };
    });
    try {
      const t = run({ maxEventsPerRegion: 2 });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.eventsScanned, 2);
      assertEquals(out.truncated, false);
      assertEquals(out.complete, true);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events records a failed region and stays incomplete",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(({ region }) => {
      if (region === "ap-east-1") {
        const err = new Error("The security token included is invalid");
        err.name = "UnrecognizedClientException";
        throw err;
      }
      return { Events: [] };
    });
    try {
      const t = run({}, { regions: ["us-east-1", "ap-east-1"] });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.regionsFailed, 1);
      assertEquals(out.complete, false);
      const failed = out.regions.find((r: { region: string }) =>
        r.region === "ap-east-1"
      );
      assertEquals(failed.status, "error");
      assertMatch(failed.error, /UnrecognizedClientException/);
      assertEquals(t.getLogsByLevel("warning").length, 1);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events throws when every region fails",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(() => {
      throw new Error("AccessDenied");
    });
    try {
      const t = run({}, { regions: ["us-east-1", "eu-west-1"] });
      await assertRejects(
        () => t.promise,
        Error,
        "failed in every region",
      );
      assertEquals(t.getWrittenResources().length, 0);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events discovers enabled regions when allEnabledRegions is set",
  sanitizeResources: false,
  fn: async () => {
    const { sent, restore } = mockClients(({ name }) => {
      if (name === "DescribeRegionsCommand") {
        return {
          Regions: [{ RegionName: "eu-west-3" }, { RegionName: "us-east-1" }],
        };
      }
      return { Events: [] };
    });
    try {
      const t = run({ allEnabledRegions: true }, {
        regions: ["us-east-1"],
        profile: "acct/ReadOnly",
      });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(sent[0].name, "DescribeRegionsCommand");
      assertEquals(
        out.regions.map((r: { region: string }) => r.region),
        ["eu-west-3", "us-east-1"],
      );
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "allEnabledRegions suggests the permission only on an authz error",
  sanitizeResources: false,
  fn: async () => {
    for (
      const [errName, wantHint] of [
        ["UnauthorizedOperation", true],
        ["CredentialsProviderError", false],
      ] as const
    ) {
      const { restore } = mockClients(() => {
        const err = new Error("nope");
        err.name = errName;
        throw err;
      });
      try {
        const t = run({ allEnabledRegions: true });
        const err = await assertRejects(() => t.promise, Error);
        assertMatch(err.message, new RegExp(errName));
        assertEquals(/ec2:DescribeRegions/.test(err.message), wantHint);
      } finally {
        restore();
      }
    }
  },
});

Deno.test({
  name: "lookup_events clamps the window to 90 days and records it",
  sanitizeResources: false,
  fn: async () => {
    const { sent, restore } = mockClients(() => ({ Events: [] }));
    try {
      const t = run({ startTime: "200d" });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.filter.windowClamped, true);
      const start: Date = sent[0].input.StartTime;
      const ninetyDaysAgo = Date.now() - 90 * 86_400_000;
      assert(Math.abs(start.getTime() - ninetyDaysAgo) < 60_000);
    } finally {
      restore();
    }
  },
});

Deno.test("lookup_events rejects attributeKey without attributeValue", async () => {
  const t = run({ attributeKey: "Username" });
  await assertRejects(() => t.promise, Error, "must be given together");
});

Deno.test("lookup_events rejects an inverted window", async () => {
  const t = run({ startTime: "1h", endTime: "2h" });
  await assertRejects(() => t.promise, Error, "is not before window end");
});

Deno.test({
  name: "lookup_events caps the timeline at eventLimit",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(() => ({
      Events: Array.from({ length: 5 }, (_, i) =>
        roleEvent({
          id: `e${i}`,
          time: `2026-12-10T15:0${i}:00Z`,
          name: "ListBuckets",
          ip: "192.0.2.1",
          key: "K",
        })),
    }));
    try {
      const t = run({ includeEvents: true, eventLimit: 2 });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.events.length, 2);
      assertEquals(out.events[0].eventId, "e0");
      assertEquals(out.eventsTruncated, true);
      assertEquals(out.eventsMatched, 5);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events omits the timeline unless asked",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(() => ({
      Events: [roleEvent({
        id: "e",
        time: "2026-12-10T15:00:00Z",
        name: "ListBuckets",
        ip: "192.0.2.1",
        key: "K",
      })],
    }));
    try {
      const t = run({});
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.events, []);
      assertEquals(out.callerCount, 1);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events instance name is deterministic for the same arguments",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(() => ({ Events: [] }));
    try {
      const args = {
        attributeKey: "Username" as const,
        attributeValue: "i-0abc",
        startTime: "7d",
      };
      const t1 = run(args, { regions: ["eu-west-3", "us-east-1"] });
      await t1.promise;
      const t2 = run(args, { regions: ["us-east-1", "eu-west-3"] });
      await t2.promise;
      const t3 = run({ ...args, attributeValue: "i-0def" }, {
        regions: ["us-east-1", "eu-west-3"],
      });
      await t3.promise;
      const n1 = t1.getWrittenResources()[0].name;
      assertMatch(n1, /^username-[0-9a-f]{12}$/);
      assertEquals(n1, t2.getWrittenResources()[0].name);
      assert(n1 !== t3.getWrittenResources()[0].name);
    } finally {
      restore();
    }
  },
});

// =============================================================================
// Review regressions
// =============================================================================

Deno.test({
  name: "lookup_events stops at the page cap on empty pages that keep a token",
  sanitizeResources: false,
  fn: async () => {
    const { sent, restore } = mockClients(() => ({
      Events: [],
      NextToken: "same",
    }));
    try {
      const t = run({ maxEventsPerRegion: 50 });
      await t.promise;
      const out = lookupResult(t);
      // ceil(50 / 50) + 40 extra pages
      assertEquals(sent.length, 41);
      assertEquals(out.regions[0].pages, 41);
      assertEquals(out.regions[0].truncated, true);
      assertEquals(out.complete, false);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events treats an empty NextToken as the last page",
  sanitizeResources: false,
  fn: async () => {
    const { sent, restore } = mockClients(() => ({
      Events: [],
      NextToken: "",
    }));
    try {
      const t = run({});
      await t.promise;
      const out = lookupResult(t);
      assertEquals(sent.length, 1);
      assertEquals(out.truncated, false);
      assertEquals(out.complete, true);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events records the profile and account, and names by profile",
  sanitizeResources: false,
  fn: async () => {
    const ev = roleEvent({
      id: "a1",
      time: "2026-12-10T15:00:00Z",
      name: "ListBuckets",
      ip: "192.0.2.1",
      key: "K",
    });
    const withAccount = {
      ...ev,
      CloudTrailEvent: JSON.stringify({
        ...JSON.parse(ev.CloudTrailEvent),
        recipientAccountId: "123456789012",
      }),
    };
    const { restore } = mockClients(() => ({ Events: [withAccount] }));
    try {
      const args = {
        attributeKey: "AccessKeyId" as const,
        attributeValue: "K",
      };
      const a = run(args, {
        regions: ["us-east-1"],
        profile: "acct-a/ReadOnly",
      });
      await a.promise;
      const b = run(args, {
        regions: ["us-east-1"],
        profile: "acct-b/ReadOnly",
      });
      await b.promise;
      const outA = lookupResult(a);
      assertEquals(outA.filter.profile, "acct-a/ReadOnly");
      assertEquals(outA.accountIds, ["123456789012"]);
      assert(
        a.getWrittenResources()[0].name !== b.getWrittenResources()[0].name,
        "different profiles must write different records",
      );
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events keeps the earliest events across pages, oldest first",
  sanitizeResources: false,
  fn: async () => {
    let page = 0;
    // Newest first, as LookupEvents returns them
    const { restore } = mockClients(() => {
      page++;
      const base = page === 1 ? 5 : 0;
      return {
        Events: Array.from({ length: 5 }, (_, i) =>
          roleEvent({
            id: `e${base + 4 - i}`,
            time: `2026-12-10T15:0${base + 4 - i}:00Z`.replace(
              /T15:0(\d\d)/,
              "T15:$1",
            ),
            name: "ListBuckets",
            ip: "192.0.2.1",
            key: "K",
          })),
        NextToken: page < 2 ? "more" : undefined,
      };
    });
    try {
      const t = run({ includeEvents: true, eventLimit: 3 });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.events.map((e: { eventId: string }) => e.eventId), [
        "e0",
        "e1",
        "e2",
      ]);
      assertEquals(out.eventsTruncated, true);
      assertEquals(out.eventsMatched, 10);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events keeps a one-off source address when a caller has many",
  sanitizeResources: false,
  fn: async () => {
    const events: ReturnType<typeof roleEvent>[] = [];
    for (let i = 0; i < 1100; i++) {
      const ip = `10.${Math.floor(i / 250)}.${i % 250}.1`;
      for (let n = 0; n < 2; n++) {
        events.push(roleEvent({
          id: `b${i}-${n}`,
          time: "2026-12-10T15:00:00Z",
          name: "ListBuckets",
          ip,
          key: "K",
        }));
      }
    }
    events.push(roleEvent({
      id: "rare",
      time: "2026-12-10T16:00:00Z",
      name: "GetCallerIdentity",
      ip: "203.0.113.9",
      key: "K",
    }));
    const { restore } = mockClients(() => ({ Events: events }));
    try {
      const t = run({ maxEventsPerRegion: 5000 });
      await t.promise;
      const caller = lookupResult(t).callers[0];
      assertEquals(caller.sourceIpCount, 1101);
      assertEquals(caller.sourceIps.length, 1000);
      assert(
        caller.sourceIps.some((s: { sourceIp: string }) =>
          s.sourceIp === "203.0.113.9"
        ),
        "the least-seen address must survive the cap",
      );
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events marks a region that fails mid-scan as truncated",
  sanitizeResources: false,
  fn: async () => {
    const pages = new Map<string, number>();
    const { restore } = mockClients((cmd) => {
      const page = (pages.get(cmd.region) ?? 0) + 1;
      pages.set(cmd.region, page);
      if (cmd.region === "eu-west-3" && page === 2) {
        throw new Error("ThrottlingException: Rate exceeded");
      }
      if (page > 1) return { Events: [] };
      return {
        Events: [roleEvent({
          id: "p1",
          time: "2026-12-10T15:00:00Z",
          name: "ListBuckets",
          ip: "192.0.2.1",
          key: "K",
        })],
        NextToken: "more",
      };
    });
    try {
      const t = run({}, { regions: ["us-east-1", "eu-west-3"] });
      await t.promise;
      const out = lookupResult(t);
      const failed = out.regions.find((r: { status: string }) =>
        r.status === "error"
      );
      assertEquals(failed.eventsScanned, 1);
      assertEquals(failed.truncated, true);
      assertEquals(out.complete, false);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events is incomplete when filtered events cannot be read",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(() => ({
      Events: [
        { EventId: "bad", EventName: "X", CloudTrailEvent: "{not json" },
        {
          EventId: "odd",
          EventName: "Y",
          CloudTrailEvent: JSON.stringify({ sourceIPAddress: 123 }),
        },
      ],
    }));
    try {
      const filtered = run({ sourceCidrs: ["192.0.2.0/24"] });
      await filtered.promise;
      const out = lookupResult(filtered);
      assertEquals(out.regions[0].status, "ok");
      assertEquals(out.regions[0].unparsedEvents, 1);
      // Both: one unreadable, one with a non-string source address
      assertEquals(out.regions[0].untestableEvents, 2);
      assertEquals(out.eventsMatched, 0);
      assertEquals(out.complete, false);

      const unfiltered = run({});
      await unfiltered.promise;
      assertEquals(lookupResult(unfiltered).complete, true);
    } finally {
      restore();
    }
  },
});

Deno.test("lookup_events rejects a ReadOnly value other than true or false", async () => {
  const t = run({ attributeKey: "ReadOnly", attributeValue: "yes" });
  await assertRejects(() => t.promise, Error, 'takes "true" or "false"');
});

Deno.test("parseRelativeTime refuses ambiguous and out-of-range times", () => {
  const now = new Date("2026-12-18T00:00:00Z");
  assertEquals(
    parseRelativeTime("2d", now).toISOString(),
    "2026-12-16T00:00:00.000Z",
  );
  assertEquals(
    parseRelativeTime("2026-12-01", now).toISOString(),
    "2026-12-01T00:00:00.000Z",
  );
  assertEquals(
    parseRelativeTime("2026-12-01T09:30:00+01:00", now).toISOString(),
    "2026-12-01T08:30:00.000Z",
  );
  for (const bad of ["7", "2026-12-01T00:00", "99999999999d", "yesterday"]) {
    let threw = false;
    try {
      parseRelativeTime(bad, now);
    } catch (e) {
      threw = (e as Error).message.includes("Cannot parse time");
    }
    assert(threw, `"${bad}" must be refused`);
  }
});

Deno.test("cidrContains matches IPv4-mapped IPv6 against IPv4 blocks and back", () => {
  assert(cidrContains(parseCidr("192.0.2.0/24")!, "::ffff:192.0.2.7"));
  assertFalse(cidrContains(parseCidr("192.0.2.0/24")!, "::ffff:198.51.100.7"));
  assertFalse(cidrContains(parseCidr("192.0.2.0/24")!, "2001:db8::c000:207"));
  assert(cidrContains(parseCidr("::ffff:192.0.2.0/120")!, "192.0.2.7"));
});

Deno.test("parseIp refuses an IPv4 tail before the double colon", () => {
  assertEquals(parseIp("1.2.3.4::"), null);
  assertEquals(parseCidr("1.2.3.4::/16"), null);
  assertEquals(parseIp("::1.2.3.4")?.version, 6);
  assertEquals(parseIp("64:ff9b::192.0.2.1")?.version, 6);
});

Deno.test({
  name: "lookup_events names the record by account under the default chain",
  sanitizeResources: false,
  fn: async () => {
    const records: string[] = [];
    for (const account of ["111111111111", "222222222222"]) {
      const { restore } = mockClients(() => ({ Events: [] }), { account });
      try {
        const t = run({ attributeKey: "AccessKeyId", attributeValue: "K" });
        await t.promise;
        const out = lookupResult(t);
        assertEquals(out.identity.accountId, account);
        assertEquals(out.eventsScanned, 0);
        assertEquals(out.complete, true);
        records.push(t.getWrittenResources()[0].name);
      } finally {
        restore();
      }
    }
    assert(records[0] !== records[1], "each account needs its own record");
  },
});

Deno.test({
  name: "lookup_events records a null identity when GetCallerIdentity fails",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(() => ({ Events: [] }), { account: null });
    try {
      const t = run({});
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.identity, { accountId: null, arn: null });
      assertEquals(t.getLogsByLevel("warning").length, 1);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events counts a non-string errorCode as untestable",
  sanitizeResources: false,
  fn: async () => {
    const { restore } = mockClients(() => ({
      Events: [{
        EventId: "n",
        EventName: "X",
        CloudTrailEvent: JSON.stringify({
          sourceIPAddress: "192.0.2.1",
          errorCode: 403,
        }),
      }],
    }));
    try {
      const t = run({ errorsOnly: true });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.regions[0].untestableEvents, 1);
      assertEquals(out.complete, false);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events pauses between pages",
  sanitizeResources: false,
  fn: async () => {
    let page = 0;
    const { restore } = mockClients(() => {
      page++;
      return { Events: [], NextToken: page < 3 ? "more" : undefined };
    });
    pacing.pageDelayMs = 40;
    try {
      const started = Date.now();
      const t = run({});
      await t.promise;
      // Two pauses for three pages, none after the last
      assert(Date.now() - started >= 80, "pages were not paced");
      assertEquals(lookupResult(t).regions[0].pages, 3);
    } finally {
      pacing.pageDelayMs = 0;
      restore();
    }
  },
});

Deno.test({
  name: "client config fails a call to a server that never answers",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    // Accepts the connection and never replies, like a stalled endpoint
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const held: Deno.Conn[] = [];
    (async () => {
      for await (const conn of listener) held.push(conn);
    })().catch(() => {});
    const port = (listener.addr as Deno.NetAddr).port;
    const client = new CloudTrailClient({
      ...makeClientConfig({ regions: ["us-east-1"] }, "us-east-1", {
        connectionMs: 500,
        requestMs: 500,
      }),
      endpoint: `http://127.0.0.1:${port}`,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      maxAttempts: 1,
    });
    const started = Date.now();
    try {
      await assertRejects(() => client.send(new LookupEventsCommand({})));
      assert(Date.now() - started < 5000, "the stalled call was not cut off");
    } finally {
      client.destroy();
      listener.close();
      for (const conn of held) {
        try {
          conn.close();
        } catch { /* already closed */ }
      }
    }
  },
});

Deno.test({
  name: "lookup_events falls back to another region for the identity",
  sanitizeResources: false,
  fn: async () => {
    const { stsRegions, restore } = mockClients(() => ({ Events: [] }), {
      stsFailRegions: ["ap-east-1"],
    });
    try {
      const t = run({}, { regions: ["ap-east-1", "eu-west-3"] });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.identity.accountId, "123456789012");
      // The first two searched regions and us-east-1, asked at once
      assertEquals([...stsRegions].sort(), [
        "ap-east-1",
        "eu-west-3",
        "us-east-1",
      ]);
      assertEquals(t.getLogsByLevel("warning").length, 0);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: 'lookup_events counts an "AWS Internal" source as untestable',
  sanitizeResources: false,
  fn: async () => {
    const mk = (id: string, ip: string) => ({
      EventId: id,
      EventName: "X",
      CloudTrailEvent: JSON.stringify({ sourceIPAddress: ip }),
    });
    const { restore } = mockClients(() => ({
      Events: [
        mk("a", "AWS Internal"),
        mk("b", "ec2.amazonaws.com"),
        mk("c", "198.51.100.4"),
      ],
    }));
    try {
      const t = run({ sourceCidrs: ["192.0.2.0/24"] });
      await t.promise;
      const out = lookupResult(t);
      assertEquals(out.regions[0].untestableEvents, 1);
      assertEquals(out.complete, false);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events keeps a rarely used access key when a role has many",
  sanitizeResources: false,
  fn: async () => {
    const events: ReturnType<typeof roleEvent>[] = [];
    for (let i = 0; i < 1100; i++) {
      for (let n = 0; n < 2; n++) {
        events.push(roleEvent({
          id: `k${i}-${n}`,
          time: "2026-12-10T15:00:00Z",
          name: "ListBuckets",
          ip: "192.0.2.1",
          key: `ASIA${String(i).padStart(6, "0")}`,
          session: `s${i}`,
        }));
      }
    }
    // Seen once while every other key is seen twice, and sorts in the
    // middle, so only the least-seen half can keep it
    events.push(roleEvent({
      id: "rare",
      time: "2026-12-10T16:00:00Z",
      name: "GetCallerIdentity",
      ip: "192.0.2.1",
      key: "ASIA000550X",
      session: "s550x",
    }));
    const { restore } = mockClients(() => ({ Events: events }));
    try {
      const t = run({ maxEventsPerRegion: 5000 });
      await t.promise;
      const caller = lookupResult(t).callers[0];
      assertEquals(caller.accessKeyIdCount, 1101);
      assertEquals(caller.accessKeyIds.length, 1000);
      assert(caller.accessKeyIds.includes("ASIA000550X"));
      assertEquals(caller.sessionNameCount, 1101);
      assert(caller.sessionNames.includes("s550x"));
    } finally {
      restore();
    }
  },
});

Deno.test("lookup_events rejects an attributeValue over 2000 characters", async () => {
  const t = run({
    attributeKey: "EventName",
    attributeValue: "x".repeat(2001),
  });
  await assertRejects(() => t.promise);
});

Deno.test("parseRelativeTime refuses impossible calendar dates", () => {
  const now = new Date("2026-12-18T00:00:00Z");
  for (const bad of ["2026-02-30", "2026-04-31T00:00:00Z", "2026-13-01"]) {
    let threw = false;
    try {
      parseRelativeTime(bad, now);
    } catch {
      threw = true;
    }
    assert(threw, `"${bad}" must be refused`);
  }
  assertEquals(
    parseRelativeTime("2028-02-29", now).toISOString(),
    "2028-02-29T00:00:00.000Z",
  );
});

Deno.test({
  name: "lookup_events names one account the same way with STS up or down",
  sanitizeResources: false,
  fn: async () => {
    const event = (id: string, account: string) => ({
      EventId: id,
      EventName: "X",
      CloudTrailEvent: JSON.stringify({
        sourceIPAddress: "192.0.2.1",
        recipientAccountId: account,
      }),
    });
    const nameFor = async (
      account: string | null,
      events: ReturnType<typeof event>[],
    ) => {
      const { restore } = mockClients(() => ({ Events: events }), {
        account,
      });
      try {
        const t = run({ attributeKey: "EventName", attributeValue: "X" });
        await t.promise;
        return t.getWrittenResources()[0].name;
      } finally {
        restore();
      }
    };
    const up = await nameFor("123456789012", [event("a", "123456789012")]);
    const down = await nameFor(null, [event("a", "123456789012")]);
    assertEquals(down, up);
    const other = await nameFor(null, [event("b", "210987654321")]);
    assert(other !== down, "another account needs its own record");
  },
});

Deno.test("global args reject a region that is not a region name", () => {
  const schema = model.globalArguments;
  assertFalse(schema.safeParse({ regions: ["us-east-1", ""] }).success);
  assertFalse(schema.safeParse({ regions: ["US-EAST-1"] }).success);
  for (const bad of ["us-east", "us-east-1 ", "us_east_1", "us-east-1a"]) {
    assertFalse(schema.safeParse({ regions: [bad] }).success, bad);
  }
  for (
    const good of [
      "us-gov-west-1",
      "cn-north-1",
      "us-isob-east-1",
      "eu-isoe-west-1",
      "eusc-de-east-1",
      "ap-southeast-5",
    ]
  ) {
    assert(schema.safeParse({ regions: [good] }).success, good);
  }
});

Deno.test({
  name: "lookup_events cancels the slower identity attempts once one answers",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { stsSignals, restore } = mockClients(() => ({ Events: [] }), {
      stsHangRegions: ["ap-east-1", "us-east-1"],
    });
    try {
      const t = run({}, { regions: ["ap-east-1", "eu-west-3"] });
      await t.promise;
      assertEquals(lookupResult(t).identity.accountId, "123456789012");
      assertEquals(stsSignals.length, 3);
      assert(
        stsSignals.every((s) => s?.aborted === true),
        "every identity attempt must be cancelled when the method returns",
      );
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events fails fast when every region fails while STS stalls",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { stsSignals, restore } = mockClients(() => {
      throw new Error("AccessDeniedException: not authorized");
    }, { stsHangRegions: ["us-east-1", "eu-west-3"] });
    try {
      const started = Date.now();
      const t = run({}, { regions: ["us-east-1", "eu-west-3"] });
      await assertRejects(() => t.promise, Error, "failed in every region");
      assert(Date.now() - started < 2000, "the failure waited for STS");
      // Let the aborted attempts settle
      await new Promise((r) => setTimeout(r, 10));
      assert(stsSignals.every((s) => s?.aborted === true));
      assertEquals(t.getLogsByLevel("warning").length, 2);
    } finally {
      restore();
    }
  },
});

Deno.test({
  name: "lookup_events records a client that cannot be built as a region error",
  sanitizeResources: false,
  fn: async () => {
    const original = clientFactory.cloudTrail;
    clientFactory.cloudTrail = (config) => {
      if (config.region === "eu-west-3") throw new Error("Region is missing");
      return original(config);
    };
    const { restore } = mockClients(() => ({ Events: [] }));
    try {
      const t = run({}, { regions: ["us-east-1", "eu-west-3"] });
      await t.promise;
      const out = lookupResult(t);
      const failed = out.regions.find((r: { region: string }) =>
        r.region === "eu-west-3"
      );
      assertEquals(failed.status, "error");
      assertMatch(failed.error, /Region is missing/);
      assertEquals(out.complete, false);
    } finally {
      clientFactory.cloudTrail = original;
      restore();
    }
  },
});

Deno.test("allEnabledRegions wraps an EC2 client that cannot be built", async () => {
  const original = clientFactory.ec2;
  clientFactory.ec2 = () => {
    throw new Error("Region is missing");
  };
  try {
    const t = run({ allEnabledRegions: true });
    await assertRejects(
      () => t.promise,
      Error,
      "Failed to discover enabled regions",
    );
  } finally {
    clientFactory.ec2 = original;
  }
});
