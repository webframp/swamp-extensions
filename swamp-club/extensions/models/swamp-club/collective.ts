// SPDX-License-Identifier: Apache-2.0
import { z } from "npm:zod@4.6.7";

// Swamp Club's Collective API (GET /api/v1/openapi.json) accepts a bearer
// credential for every method here. Membership writes (invite, remove, change
// role, cancel invite) are deliberately session-cookie only on the server, so
// no API key can drive them and this model does not offer them. See the
// README for the bearer-capable endpoints this model also leaves out.

const slug = z.string().min(1).max(64).regex(
  /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
  "must be a collective slug: alphanumerics, underscore or hyphen",
);

const GlobalArgs = z.object({
  host: z.string().min(1).default("swamp-club.com"),
  apiKey: z.string().min(1).meta({ sensitive: true }).describe(
    'Swamp Club API key. Supply it as ${{ vault.get("swamp-club", "API_KEY") }}; never pass the literal key',
  ),
  collective: slug.describe(
    "Slug of the collective this behavior manages, e.g. twonines",
  ),
}).strict();

const provenance = {
  fetchedAt: z.string().describe("Timestamp the data was collected"),
  durationMs: z.number().describe("Method execution duration in milliseconds"),
  collectedBy: z.string().describe("Extension that collected this data"),
};

const role = z.string().describe("owner, admin or member");

// Row schemas. Field names and nullability follow the live API's responses;
// unknown extra fields are dropped, but a missing or mistyped field fails the
// run instead of being recorded as a default.
const CollectiveSummary = z.object({
  slug: z.string(),
  name: z.string(),
  personal: z.boolean(),
  private: z.boolean(),
  role,
});

const CollectiveDetail = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  personal: z.boolean(),
  private: z.boolean(),
  hideIssuesByDefault: z.boolean(),
  hideMembersFromPublic: z.boolean(),
  memberCount: z.number().int(),
  createdAt: z.string(),
});

const Member = z.object({
  memberId: z.string(),
  userId: z.string(),
  username: z.string(),
  name: z.string().nullable(),
  role,
  joinedAt: z.string(),
});

const Invitation = z.object({
  invitationId: z.string(),
  username: z.string().nullable(),
  email: z.string().nullable(),
  role,
});

const Extension = z.object({
  name: z.string(),
  description: z.string().nullable(),
  latestVersion: z.string(),
  license: z.string().nullable(),
  repository: z.string().nullable(),
  platforms: z.array(z.string()),
  labels: z.array(z.string()),
  pullCount: z.number().int(),
  private: z.boolean(),
  yanked: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// Response bodies: rows are parsed with the row schemas above, which strip
// fields the server adds later.
const ListCollectivesResponse = z.object({
  collectives: z.array(CollectiveSummary),
});
const MembersResponse = z.object({ members: z.array(Member) });
const InvitationsResponse = z.object({ invitations: z.array(Invitation) });
const ExtensionsResponse = z.object({
  extensions: z.array(Extension),
  offset: z.number().int(),
  total: z.number().int(),
});

type Context = {
  globalArgs: z.infer<typeof GlobalArgs>;
  writeResource: (
    spec: string,
    name: string,
    data: unknown,
  ) => Promise<DataHandle>;
};
// The fields the workflow runtime requires on a returned handle.
type DataHandle = {
  name: string;
  dataId: string;
  version: number;
  tags: Record<string, string>;
};

const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const MAX_ERROR_BODY = 500;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRY_AFTER_MS = 30000;

/** An HTTP error status from Swamp Club, as opposed to a network failure. */
export class SwampClubApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "SwampClubApiError";
  }
}

function url(host: string, path: string) {
  return `https://${
    host.replace(/^https?:\/\//, "").replace(/\/+$/, "")
  }/api/v1${path}`;
}

function collectivePath(ctx: Context, suffix = "") {
  return `/collectives/${
    encodeURIComponent(ctx.globalArgs.collective)
  }${suffix}`;
}

function retryAfterMs(header: string | null) {
  if (!header) return 1000;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(header) - Date.now();
  return Math.min(
    Math.max(Number.isFinite(ms) ? ms : 1000, 0),
    MAX_RETRY_AFTER_MS,
  );
}

function statusHint(status: number) {
  switch (status) {
    case 404:
      return " (no such collective, or it is private and this credential is not a member)";
    case 403:
      return " (this credential's role or token scope is too low for this method)";
    case 429:
    case 503:
      return " (Swamp Club asked to retry later; still failing after one retry)";
    default:
      return "";
  }
}

async function request(ctx: Context, path: string, init?: RequestInit) {
  const method = init?.method ?? "GET";
  for (let attempt = 0;; attempt++) {
    const response = await fetch(url(ctx.globalArgs.host, path), {
      ...init,
      headers: {
        Authorization: `Bearer ${ctx.globalArgs.apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        ...init?.headers,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return response;
    const retryable = method === "GET" && attempt === 0 &&
      (response.status === 429 || response.status === 503);
    if (retryable) {
      const wait = retryAfterMs(response.headers.get("Retry-After"));
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, wait));
      continue;
    }
    const text = (await response.text()).slice(0, MAX_ERROR_BODY);
    throw new SwampClubApiError(
      response.status,
      `Swamp Club API ${method} ${path} ${response.status}${
        statusHint(response.status)
      }: ${text}`,
    );
  }
}

async function readJson(response: Response, path: string): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Swamp Club API ${path} returned non-JSON (HTTP ${response.status}): ${
        text.slice(0, 200)
      }`,
    );
  }
}

async function getJson<T>(
  ctx: Context,
  path: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const response = await request(ctx, path);
  const parsed = schema.safeParse(await readJson(response, path));
  if (!parsed.success) {
    throw new Error(
      `Swamp Club API ${path} returned an unexpected shape: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

function stamp(startMs: number) {
  return {
    fetchedAt: new Date().toISOString(),
    durationMs: Date.now() - startMs,
    collectedBy: model.type,
  };
}

function countRoles(members: { role: string }[]) {
  const counts: Record<string, number> = {};
  for (const m of members) counts[m.role] = (counts[m.role] ?? 0) + 1;
  return counts;
}

async function fetchMembers(ctx: Context) {
  const data = await getJson(
    ctx,
    collectivePath(ctx, "/members"),
    MembersResponse,
  );
  return data.members;
}

async function fetchAllExtensions(ctx: Context) {
  const byName = new Map<string, z.infer<typeof Extension>>();
  let total: number | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = byName.size;
    const data = await getJson(
      ctx,
      collectivePath(ctx, `/extensions?limit=${PAGE_SIZE}&offset=${offset}`),
      ExtensionsResponse,
    );
    if (data.offset !== offset) {
      throw new Error(
        `list_extensions asked for offset ${offset} and Swamp Club answered offset ${data.offset}; refusing to record a page that may repeat or skip extensions`,
      );
    }
    // A total that moves between pages means rows shifted under the offset,
    // which can skip one row and keep a removed one with matching counts.
    if (total !== undefined && data.total !== total) {
      throw new Error(
        `list_extensions saw the total change from ${total} to ${data.total} between pages; the list changed while it was being read. Run it again.`,
      );
    }
    total = data.total;
    for (const extension of data.extensions) {
      if (byName.has(extension.name)) {
        throw new Error(
          `list_extensions saw ${extension.name} on two pages; the list changed while it was being read. Run it again.`,
        );
      }
      byName.set(extension.name, extension);
    }
    if (byName.size >= total) break;
    if (data.extensions.length === 0) {
      throw new Error(
        `list_extensions got an empty page at offset ${offset} with ${byName.size} of ${total} extensions read`,
      );
    }
  }
  if (total === undefined || byName.size !== total) {
    throw new Error(
      total === undefined
        ? "list_extensions read no pages"
        : byName.size < total
        ? `list_extensions stopped after ${MAX_PAGES} pages with ${byName.size} of ${total} extensions`
        : `list_extensions read ${byName.size} extensions but Swamp Club reported ${total}; the list changed while it was being read. Run it again.`,
    );
  }
  return { extensions: [...byName.values()], total };
}

/** Swamp Club collective reads and owner transfer over the Collective API. */
export const model = {
  type: "@webframp/swamp-club/collective",
  version: "2026.12.25.1",
  globalArguments: GlobalArgs,
  upgrades: [{
    toVersion: "2026.12.25.1",
    description: "Initial collective model",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }],
  resources: {
    collectives: {
      description:
        "Collectives the credential can act on, with its role in each",
      schema: z.object({
        collectives: z.array(CollectiveSummary),
        total: z.number().int(),
        ...provenance,
      }).strict(),
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    collective: {
      description: "One collective's settings and member count",
      schema: CollectiveDetail.extend(provenance).strict(),
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    members: {
      description: "A collective's roster: one row per operative, no emails",
      schema: z.object({
        collective: z.string(),
        members: z.array(Member),
        total: z.number().int(),
        roles: z.record(z.string(), z.number().int()),
        ...provenance,
      }).strict(),
      lifetime: "30d" as const,
      garbageCollection: 30,
    },
    invitations: {
      description: "A collective's pending invitations",
      schema: z.object({
        collective: z.string(),
        invitations: z.array(Invitation),
        total: z.number().int(),
        ...provenance,
      }).strict(),
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    extensions: {
      description: "Extensions published under the collective's namespace",
      schema: z.object({
        collective: z.string(),
        extensions: z.array(Extension),
        total: z.number().int(),
        ...provenance,
      }).strict(),
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    ownershipTransfer: {
      description: "Record of an ownership transfer this behavior made",
      schema: z.object({
        collective: z.string(),
        previousOwners: z.array(z.string()),
        newOwner: z.string(),
        transferredAt: z.string(),
        response: z.record(z.string(), z.unknown()),
        ...provenance,
      }).strict(),
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
  },
  methods: {
    list_collectives: {
      description:
        "List every collective the credential can act on, with its role in each.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const startMs = Date.now();
        const { collectives } = await getJson(
          context,
          "/collectives",
          ListCollectivesResponse,
        );
        const handle = await context.writeResource(
          "collectives",
          "collectives",
          { collectives, total: collectives.length, ...stamp(startMs) },
        );
        return { dataHandles: [handle] };
      },
    },
    get_collective: {
      description:
        "Read the collective's settings and member count without changing it.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const startMs = Date.now();
        const detail = await getJson(
          context,
          collectivePath(context),
          CollectiveDetail,
        );
        const handle = await context.writeResource(
          "collective",
          `collective-${context.globalArgs.collective}`,
          { ...detail, ...stamp(startMs) },
        );
        return { dataHandles: [handle] };
      },
    },
    list_members: {
      description:
        "List every operative in the collective with role and join date, plus a count by role.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const startMs = Date.now();
        const members = await fetchMembers(context);
        const handle = await context.writeResource(
          "members",
          `members-${context.globalArgs.collective}`,
          {
            collective: context.globalArgs.collective,
            members,
            total: members.length,
            roles: countRoles(members),
            ...stamp(startMs),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    list_invitations: {
      description:
        "List the collective's pending invitations. Needs owner or admin (or a collective:write token).",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const startMs = Date.now();
        const { invitations } = await getJson(
          context,
          collectivePath(context, "/invitations"),
          InvitationsResponse,
        );
        const handle = await context.writeResource(
          "invitations",
          `invitations-${context.globalArgs.collective}`,
          {
            collective: context.globalArgs.collective,
            invitations,
            total: invitations.length,
            ...stamp(startMs),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    list_extensions: {
      description:
        "List every extension published under the collective's namespace, most recently updated first.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const startMs = Date.now();
        const { extensions, total } = await fetchAllExtensions(context);
        const handle = await context.writeResource(
          "extensions",
          `extensions-${context.globalArgs.collective}`,
          {
            collective: context.globalArgs.collective,
            extensions,
            total,
            ...stamp(startMs),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    transfer_ownership: {
      description:
        "Make an existing member the collective's owner. Every previous owner becomes an admin, and only an owner can undo it. Requires confirm to equal the collective slug.",
      arguments: z.object({
        username: z.string().min(1).max(65).transform((u) =>
          u.replace(/^@/, "")
        ).pipe(
          z.string().max(64).regex(
            /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
            "must be a Swamp Club username",
          ),
        ),
        confirm: z.string().min(1).describe(
          "Type the collective slug to confirm this irreversible transfer",
        ),
      }),
      execute: async (
        { username, confirm }: { username: string; confirm: string },
        context: Context,
      ) => {
        const startMs = Date.now();
        const collective = context.globalArgs.collective;
        if (confirm !== collective) {
          throw new Error(
            `transfer_ownership refused: confirm must equal the collective slug "${collective}"`,
          );
        }
        const members = await fetchMembers(context);
        const target = members.find((m) =>
          m.username.toLowerCase() === username.toLowerCase()
        );
        if (!target) {
          throw new Error(
            `transfer_ownership refused: ${username} is not a member of ${collective}`,
          );
        }
        if (target.role === "owner") {
          throw new Error(
            `transfer_ownership refused: ${target.username} already owns ${collective}`,
          );
        }
        const previousOwners = members.filter((m) => m.role === "owner").map(
          (m) => m.username,
        );
        const record = (response: Record<string, unknown>) =>
          context.writeResource(
            "ownershipTransfer",
            `ownership-${collective}-${target.userId}`,
            {
              collective,
              previousOwners,
              newOwner: target.username,
              transferredAt: new Date().toISOString(),
              response,
              ...stamp(startMs),
            },
          );
        const path = collectivePath(context, "/owner");
        let raw: Response;
        try {
          raw = await request(context, path, {
            method: "POST",
            body: JSON.stringify({ username: target.username }),
          });
        } catch (error) {
          // An HTTP error status means the server refused. A timeout or
          // network failure may have hit after the server committed, so read
          // the roster back before reporting failure.
          if (error instanceof SwampClubApiError) throw error;
          const after = await fetchMembers(context);
          const now = after.find((m) => m.userId === target.userId);
          if (now?.role !== "owner") throw error;
          const handle = await record({
            inferred: "roster",
            requestError: String(error).slice(0, MAX_ERROR_BODY),
          });
          return { dataHandles: [handle] };
        }
        // The spec says only that the body names the new owner; keep it as
        // recorded evidence whatever its shape.
        const text = await raw.text();
        let response: Record<string, unknown>;
        try {
          const parsed = text ? JSON.parse(text) : {};
          response = parsed && typeof parsed === "object" &&
              !Array.isArray(parsed)
            ? parsed
            : { body: parsed };
        } catch {
          response = { body: text.slice(0, MAX_ERROR_BODY) };
        }
        const handle = await record(response);
        return { dataHandles: [handle] };
      },
    },
  },
};
