/**
 * A stagecraft tracker that keeps work items as GitLab issues.
 *
 * stagecraft (`@swamp/stagecraft`) publishes each work item's stage moves,
 * findings and decisions to a tracker. This model is such a tracker, written
 * as a separate extension to the stagecraft tracker contract, version 1
 * (stagecraft's TRACKERS.md): it has the two methods every such tracker has,
 * `describe` and `operate`, and stagecraft's `@swamp/stagecraft/publisher`
 * sits in front of it.
 *
 * Every GitLab call goes through a `@webframp/gitlab` instance with
 * `context.runModel`; this model has no GitLab client of its own. The
 * tracker's host and token are handed to each call as its arguments, which
 * swamp applies in memory, registers as secrets and never persists.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";

/** The tracker's name: its externalRefs key and a factory's tracker kind. */
export const TRACKER = "gitlab";

/** The tracker contract version this tracker meets. */
export const CONTRACT = 1;

/** The behavior type every GitLab call runs through. */
const GITLAB_TYPE = "@webframp/gitlab";

/** How deep the parent-cycle walk goes, as every stagecraft tracker walks it. */
const MAX_PARENT_DEPTH = 10;

/** Most notes a read takes for a ticket's activity. */
const MAX_NOTES = 1000;

/** Longest failure detail an answer carries. */
const MAX_DETAIL = 600;

const RELATION_TYPES = [
  "parent_of",
  "blocked_by",
  "related_to",
  "duplicate_of",
] as const;
type RelationType = typeof RELATION_TYPES[number];

const FAILURE_KINDS = [
  "auth",
  "not_found",
  "rate_limited",
  "invalid",
  "upstream",
] as const;
type FailureKind = typeof FAILURE_KINDS[number];

/** Operations the contract names; this tracker offers the first six and assign. */
const OPERATIONS = [
  "fetch_issue",
  "create",
  "comment",
  "set_status",
  "relate",
  "unrelate",
  "post_entry",
  "set_type",
  "assign",
  "link_pr",
] as const;
type Operation = typeof OPERATIONS[number];

// =============================================================================
// Global arguments
// =============================================================================

/** One tracker status: its name, the scoped label that marks it, its state. */
const StatusSchema = z.object({
  name: z.string().min(1).describe(
    "The status name stagecraft's publisher maps a status key to",
  ),
  label: z.string().min(1).describe(
    "The label that marks an issue in this status, e.g. status::open",
  ),
  state: z.enum(["opened", "closed"]).describe(
    "The GitLab issue state this status keeps the issue in",
  ),
});
type Status = z.infer<typeof StatusSchema>;

/** The tracker's global arguments. */
export const GlobalArgsSchema = z.object({
  host: z.string().min(1).describe(
    "GitLab hostname, e.g. gitlab.example.org (https is used)",
  ),
  project: z.string().min(1).describe(
    "Path of the GitLab project that holds the tickets, e.g. group/adoption",
  ),
  token: z.string().min(1).meta({ sensitive: true }).describe(
    "GitLab personal or project access token with api scope. Wire it from a " +
      "vault: ${{ vault.get(<vault>, <key>) }}",
  ),
  gitlab: z.string().min(1).describe(
    "Name of the @webframp/gitlab instance every GitLab call runs through " +
      "(it needs no arguments of its own: host and token come from here)",
  ),
  statuses: z.union([z.array(StatusSchema).min(1), z.string().min(1)])
    .describe(
      "The tracker's statuses, in order: a list of {name, label, state} " +
        "(state opened or closed), or that list as a JSON string. A new " +
        "ticket takes the first opened status; an issue with no status " +
        "label reads as the first status of its state",
    ),
  types: z.union([z.record(z.string(), z.string()), z.string().min(1)])
    .describe(
      "Ticket types to the labels create puts on a new issue, e.g. " +
        '{"delta": "type::delta"}: an object, or a JSON object as a string',
    ),
  assignee: z.string().min(1).optional().describe(
    "GitLab username publish assigns a ticket to when work on it starts; " +
      "leave it out to assign no one",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** The configuration operate works from, parsed and checked. */
export interface Config {
  host: string;
  project: string;
  token: string;
  gitlab: string;
  statuses: Status[];
  types: Record<string, string>;
  assignee?: string;
}

function parseJson(name: string, value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Failure("invalid", `the ${name} global argument is not JSON`);
  }
}

/**
 * The global arguments as operate needs them. swamp validates global
 * arguments with `.partial()`, so each required one is checked here; a
 * problem is an `invalid` failure naming the argument.
 */
export function configOf(globalArgs: Record<string, unknown>): Config {
  const parsed = GlobalArgsSchema.partial().safeParse(globalArgs);
  if (!parsed.success) {
    throw new Failure(
      "invalid",
      `the tracker's global arguments do not parse: ${
        z.prettifyError(parsed.error)
      }`,
    );
  }
  const args: Partial<GlobalArgs> = parsed.data;
  for (const name of ["host", "project", "token", "gitlab"] as const) {
    if (args[name] === undefined || args[name] === "") {
      throw new Failure("invalid", `set the tracker's ${name} global argument`);
    }
  }
  if (args.statuses === undefined) {
    throw new Failure("invalid", "set the tracker's statuses global argument");
  }
  const statuses = z.array(StatusSchema).min(1).safeParse(
    typeof args.statuses === "string"
      ? parseJson("statuses", args.statuses)
      : args.statuses,
  );
  if (!statuses.success) {
    throw new Failure(
      "invalid",
      `statuses: ${z.prettifyError(statuses.error)}`,
    );
  }
  const names = new Set(statuses.data.map((s) => s.name));
  const labels = new Set(statuses.data.map((s) => s.label));
  if (
    names.size !== statuses.data.length || labels.size !== statuses.data.length
  ) {
    throw new Failure(
      "invalid",
      "statuses: every status needs its own name and its own label",
    );
  }
  const types = z.record(z.string(), z.string().min(1)).safeParse(
    args.types === undefined
      ? {}
      : typeof args.types === "string"
      ? parseJson("types", args.types)
      : args.types,
  );
  if (!types.success) {
    throw new Failure("invalid", `types: ${z.prettifyError(types.error)}`);
  }
  return {
    host: args.host!,
    project: args.project!,
    token: args.token!,
    gitlab: args.gitlab!,
    statuses: statuses.data,
    types: types.data,
    ...(args.assignee === undefined ? {} : { assignee: args.assignee }),
  };
}

// =============================================================================
// Failures
// =============================================================================

/** A failure every tracker reports the same way: one of five kinds. */
export class Failure extends Error {
  constructor(
    readonly kind: FailureKind,
    readonly detail: string,
    readonly reason?: "unreachable",
    /** The HTTP status GitLab answered with, where the message carries one. */
    readonly status?: number,
  ) {
    super(detail);
    this.name = "Failure";
  }
}

/** The HTTP status a `@webframp/gitlab` error message carries, if any. */
export function statusOfMessage(message: string): number | undefined {
  const status =
    /(?:GraphQL request failed|GitLab (?:GET|PUT|POST|DELETE) [^\n]*?): (\d{3})\b/
      .exec(message)?.[1];
  return status === undefined ? undefined : parseInt(status, 10);
}

/**
 * The failure kind of a `@webframp/gitlab` error message. runModel reports a
 * nested method's failure only as its message, so the kind is read from the
 * shapes that model's errors take: an HTTP status after `GraphQL request
 * failed:` or `GitLab <METHOD> <path>:`, a null-payload "permission denied",
 * GitLab's "does not exist or you don't have permission" GraphQL error, and
 * the "not found" its lookups throw. GitLab refusing the request as it
 * stands (400, 409, 422, or a create mutation's errors) is `invalid`: a
 * per-ticket refusal, which stagecraft's publish sweep goes on past. A
 * timeout, a dropped connection or a 5xx is `upstream`.
 */
export function kindOfMessage(message: string): FailureKind {
  const status = statusOfMessage(message);
  if (status !== undefined) {
    if (status === 401 || status === 403) return "auth";
    if (status === 404) return "not_found";
    if (status === 429) return "rate_limited";
    if (status === 400 || status === 409 || status === 422) return "invalid";
    return "upstream";
  }
  if (/did not assign/i.test(message)) return "invalid";
  if (/\bcreate(?:Issue|Note) failed\b/.test(message)) return "invalid";
  if (/permission denied/i.test(message)) return "auth";
  if (/does not exist or you don't have permission/i.test(message)) {
    return "not_found";
  }
  if (/\bnot found\b/i.test(message)) return "not_found";
  return "upstream";
}

/** Text with the credential cut out and its length bounded. */
function scrub(text: string, token: string): string {
  const clean = token === "" ? text : text.split(token).join("[redacted]");
  return clean.length > MAX_DETAIL ? `${clean.slice(0, MAX_DETAIL)}…` : clean;
}

// =============================================================================
// The GitLab calls, through @webframp/gitlab
// =============================================================================

/** What runModel hands back: the target's data handles, or its error. */
type RunModelResult =
  | {
    ok: true;
    resources: Array<{
      name: string;
      specName: string;
      attributes?: Record<string, unknown>;
    }>;
  }
  | { ok: false; error: { message: string } };

/** The parts of swamp's method context this model uses. */
export interface TrackerContext {
  globalArgs: Record<string, unknown>;
  readResource(name: string): Promise<Record<string, unknown> | null>;
  writeResource(
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<{ name: string }>;
  runModel?: (options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => Promise<RunModelResult>;
  readModelData?: (
    modelName: string,
    specName?: string,
  ) => Promise<Array<{ name: string; attributes: Record<string, unknown> }>>;
  logger: {
    info(message: string, props?: Record<string, unknown>): void;
    warn(message: string, props?: Record<string, unknown>): void;
  };
}

/** An issue as @webframp/gitlab's issueDetail resource reports it. */
interface IssueDetail {
  id: number;
  iid: number;
  project: string;
  reference: string;
  title: string;
  description: string;
  state: string;
  webUrl: string;
  labels: string[];
  assignees: string[];
  createdAt: string;
  updatedAt: string;
}

/** A linked issue as @webframp/gitlab's issueLinks resource reports it. */
interface LinkedIssue {
  issueLinkId: number;
  linkType: "relates_to" | "blocks" | "is_blocked_by";
  id: number;
  iid: number;
  project: string;
  reference: string;
}

interface Note {
  id: number;
  body: string;
  author: { username: string } | null;
  createdAt: string;
  system?: boolean;
}

/** A call to one @webframp/gitlab method, returning the data it wrote. */
type GitLabCall = (
  method: string,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

function gitlabOf(ctx: TrackerContext, config: Config): GitLabCall {
  return async (method, args) => {
    if (ctx.runModel === undefined) {
      throw new Failure(
        "upstream",
        "this swamp cannot run another behavior from a method (runModel): " +
          "run the tracker locally, not on a remote worker",
      );
    }
    const result = await ctx.runModel({
      definition: config.gitlab,
      method,
      arguments: { ...args, host: config.host, token: config.token },
    });
    if (!result.ok) {
      const message = result.error.message;
      if (/^Definition "[^"]*" not found/.test(message)) {
        throw new Failure(
          "invalid",
          `no ${GITLAB_TYPE} instance named '${config.gitlab}': create one ` +
            `(swamp model create ${GITLAB_TYPE} ${config.gitlab}) or set the ` +
            "tracker's gitlab global argument",
        );
      }
      throw new Failure(
        kindOfMessage(message),
        `${method}: ${scrub(message, config.token)}`,
        undefined,
        statusOfMessage(message),
      );
    }
    const handle = result.resources[0];
    if (handle === undefined) {
      throw new Failure("upstream", `${method} wrote no data`);
    }
    if (handle.attributes !== undefined) return handle.attributes;
    const records = await ctx.readModelData?.(config.gitlab, handle.specName);
    const record = records?.find((r) => r.name === handle.name);
    if (record === undefined) {
      throw new Failure(
        "upstream",
        `${method} wrote ${handle.name}, which could not be read back`,
      );
    }
    return record.attributes;
  };
}

/** The issue a ticket reference names: by global id, or by project and iid. */
type IssueRef = { id: number } | { project: string; iid: number };

/**
 * The issue a reference names. A ticket's stable id is `issue-<global id>`
 * (`gid://gitlab/Issue/<n>` is read the same); its display id is the issue's
 * full reference, `group/project#12`. As in GitLab, `project#12` (no `/`)
 * names issue 12 of that project in the tracker project's namespace, and
 * `#12` or `12` issue 12 of the tracker's project. An id or iid of 0, or one
 * beyond 2^53, names no issue.
 */
export function refOf(ref: string, project: string): IssueRef | null {
  const trimmed = ref.trim();
  const number = (digits: string): number | null => {
    const n = Number(digits);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const stable = /^(?:issue-|gid:\/\/gitlab\/Issue\/)(\d+)$/.exec(trimmed);
  if (stable) {
    const id = number(stable[1]);
    return id === null ? null : { id };
  }
  const display = /^([^\s#]+)#(\d+)$/.exec(trimmed);
  if (display) {
    const iid = number(display[2]);
    if (iid === null) return null;
    const slash = project.lastIndexOf("/");
    const path = display[1].includes("/") || slash < 0
      ? display[1]
      : `${project.slice(0, slash)}/${display[1]}`;
    return { project: path, iid };
  }
  const bare = /^#?(\d+)$/.exec(trimmed);
  if (bare) {
    const iid = number(bare[1]);
    return iid === null ? null : { project, iid };
  }
  return null;
}

/** A ticket's stable id: its issue's global id, as a swamp-safe name. */
export function stableId(globalId: number): string {
  return `issue-${globalId}`;
}

function globalIdOf(stable: string): number {
  return parseInt(stable.slice("issue-".length), 10);
}

// =============================================================================
// Relations: GitLab issue links, typed by the tracker's link records
// =============================================================================

/** One stagecraft relation, `from type to`, as stable ids. */
const EdgeSchema = z.object({
  type: z.enum(RELATION_TYPES),
  from: z.string(),
  to: z.string(),
});
type Edge = z.infer<typeof EdgeSchema>;

/** The GitLab link type a relation set asks for, and which issue it starts on. */
const RequestedSchema = z.object({
  linkType: z.enum(["relates_to", "is_blocked_by"]),
  source: z.string(),
});
type Requested = z.infer<typeof RequestedSchema>;

/**
 * What the tracker keeps of one GitLab issue link: the stagecraft relations
 * it carries (GitLab keeps one link per pair of issues and has no parent or
 * duplicate link), and the link type the tracker asked for when it made it.
 */
const LinkRecordSchema = z.object({
  linkId: z.number(),
  ends: z.array(z.string()).length(2),
  requested: RequestedSchema,
  edges: z.array(EdgeSchema),
});
type LinkRecord = z.infer<typeof LinkRecordSchema>;

interface Relation {
  type: RelationType;
  direction: "outgoing" | "incoming";
  issue: string;
  display: string;
}

/** One GitLab link of an issue and the relations it carries. */
interface PairLink {
  link: LinkedIssue;
  record: LinkRecord | null;
  edges: Edge[];
  /** The edges came from a pending record: the link has no record yet. */
  pending?: boolean;
}

/**
 * What the tracker asks for before it creates a link: the pair, the link
 * type and the relations the link is for. A link that appears with no
 * record of its own (the create succeeded, but writing its record or
 * reading it back failed) is typed by this, so it never reads as a
 * relation nobody asked for. A cleared one has no edges.
 */
const PendingLinkSchema = z.object({
  ends: z.array(z.string()).length(2),
  requested: RequestedSchema,
  edges: z.array(EdgeSchema),
  linkId: z.number().optional().describe(
    "The link the create made, once GitLab reported it",
  ),
});
type PendingLink = z.infer<typeof PendingLinkSchema>;

async function readPending(
  ctx: TrackerContext,
  ends: string[],
): Promise<PendingLink | null> {
  const raw = await ctx.readResource(pendingName(ends));
  const parsed = raw === null ? null : PendingLinkSchema.safeParse(raw);
  return parsed?.success ? parsed.data : null;
}

function pendingName(ends: string[]): string {
  return `pending-${[...ends].sort().join("--")}`;
}

/** An issue's relations, and its links by the other issue's stable id. */
interface RelationView {
  id: string;
  display: string;
  project: string;
  iid: number;
  relations: Relation[];
  links: Map<string, PairLink>;
}

function linkRecordName(linkId: number): string {
  return `link-${linkId}`;
}

/**
 * The relations a link carries with no record: one a person made in GitLab.
 * A blocking link is blocked_by from the blocked issue; a relates_to link
 * has no direction in GitLab, so it reads as related_to from the issue with
 * the lower global id, the same from either end.
 */
function nativeEdges(self: number, link: LinkedIssue): Edge[] {
  const me = stableId(self);
  const other = stableId(link.id);
  switch (link.linkType) {
    case "is_blocked_by":
      return [{ type: "blocked_by", from: me, to: other }];
    case "blocks":
      return [{ type: "blocked_by", from: other, to: me }];
    default:
      return self < link.id
        ? [{ type: "related_to", from: me, to: other }]
        : [{ type: "related_to", from: other, to: me }];
  }
}

async function relationView(
  ctx: TrackerContext,
  gitlab: GitLabCall,
  issue: { id: number; display: string; project: string; iid: number },
): Promise<RelationView> {
  const data = await gitlab("list_issue_links", {
    project: issue.project,
    iid: issue.iid,
  });
  const linked = (data.links ?? []) as LinkedIssue[];
  const me = stableId(issue.id);
  const relations: Relation[] = [];
  const links = new Map<string, PairLink>();
  for (const link of linked) {
    const other = stableId(link.id);
    const raw = await ctx.readResource(linkRecordName(link.issueLinkId));
    const parsed = raw === null ? null : LinkRecordSchema.safeParse(raw);
    const record = parsed?.success && parsed.data.ends.includes(me) &&
        parsed.data.ends.includes(other)
      ? parsed.data
      : null;
    let edges = record !== null && record.edges.length > 0
      ? record.edges
      : nativeEdges(issue.id, link);
    let pending = false;
    if (record === null) {
      // Only the link the tracker was making: the one GitLab reported, or,
      // where the create's answer was lost, a link that appeared while the
      // pending record still had edges. A cleared record types nothing, so a
      // link a person makes after an unrelate reads as GitLab has it.
      const p = await readPending(ctx, [me, other]);
      if (
        p !== null && p.edges.length > 0 &&
        (p.linkId === undefined || p.linkId === link.issueLinkId)
      ) {
        // With no id recorded, a link of another type than the one asked
        // for may be a person's: keep what it says as well.
        const asked = p.requested;
        const made = link.linkType === "relates_to"
          ? { linkType: "relates_to", source: "" }
          : {
            linkType: "is_blocked_by",
            source: link.linkType === "is_blocked_by" ? me : other,
          };
        // A requested blocking link may have been stored as relates_to: by
        // the fallback on a 400 or 422, or silently by a GitLab without
        // blocking links. Either way it is still the tracker's own link.
        const sameType = (asked.linkType === made.linkType &&
          (asked.linkType === "relates_to" || asked.source === made.source)) ||
          (asked.linkType === "is_blocked_by" &&
            made.linkType === "relates_to");
        edges = p.linkId === undefined && !sameType
          ? mergeEdges(nativeEdges(issue.id, link), p.edges)
          : p.edges;
        pending = true;
      }
    }
    links.set(other, { link, record, edges, pending });
    for (const edge of edges) {
      if (edge.from === me && edge.to === other) {
        relations.push({
          type: edge.type,
          direction: "outgoing",
          issue: other,
          display: link.reference,
        });
      } else if (edge.to === me && edge.from === other) {
        relations.push({
          type: edge.type,
          direction: "incoming",
          issue: other,
          display: link.reference,
        });
      }
    }
  }
  return {
    id: me,
    display: issue.display,
    project: issue.project,
    iid: issue.iid,
    relations,
    links,
  };
}

/** Whether either end shows `from type to`. */
function hasRelation(
  from: RelationView,
  type: RelationType,
  to: RelationView,
): boolean {
  return from.relations.some((r) =>
    r.type === type && r.direction === "outgoing" && r.issue === to.id
  ) ||
    to.relations.some((r) =>
      r.type === type && r.direction === "incoming" && r.issue === from.id
    );
}

/**
 * Refuse a new relation that breaks a rule every stagecraft tracker keeps:
 * no self relation, one parent, no parent cycle (walked 10 deep), one
 * primary per duplicate, no duplicate chains, and no duplicates of a ticket
 * that becomes a duplicate. GitLab keeps none of these itself. The check
 * reads, then the tracker writes: two relates racing can both pass.
 */
async function checkRules(
  walk: (relation: Relation) => Promise<RelationView>,
  from: RelationView,
  type: RelationType,
  to: RelationView,
): Promise<void> {
  const refuse = (detail: string): never => {
    throw new Failure("invalid", detail);
  };
  const parentOf = (view: RelationView) =>
    view.relations.find((r) =>
      r.type === "parent_of" && r.direction === "incoming"
    );
  if (type === "parent_of") {
    const parent = parentOf(to);
    if (parent !== undefined) {
      refuse(
        `${to.display} already has a parent, ${parent.display}; unrelate it first`,
      );
    }
    // Up from the new parent: reaching the child would close a cycle.
    const seen = new Set([to.id]);
    let current = from;
    for (let depth = 0; depth < MAX_PARENT_DEPTH; depth++) {
      const up = parentOf(current);
      if (up === undefined) break;
      if (seen.has(up.issue)) {
        refuse(
          `${from.display} parent_of ${to.display} would form a circular parent chain`,
        );
      }
      seen.add(up.issue);
      current = await walk(up);
    }
  }
  if (type === "duplicate_of") {
    const other = from.relations.find((r) =>
      r.type === "duplicate_of" && r.direction === "outgoing"
    );
    if (other !== undefined) {
      refuse(
        `${from.display} is already a duplicate of ${other.display}; unrelate that first`,
      );
    }
    const chain = to.relations.find((r) =>
      r.type === "duplicate_of" && r.direction === "outgoing"
    );
    if (chain !== undefined) {
      refuse(
        `${to.display} is a duplicate of ${chain.display}; mark ` +
          `${from.display} a duplicate of ${chain.display} instead`,
      );
    }
    const duplicates = from.relations.filter((r) =>
      r.type === "duplicate_of" && r.direction === "incoming"
    );
    if (duplicates.length > 0) {
      refuse(
        `${duplicates.map((r) => r.display).join(", ")} ${
          duplicates.length === 1 ? "is a duplicate" : "are duplicates"
        } of ${from.display}; re-point ${
          duplicates.length === 1 ? "it" : "them"
        } before marking ${from.display} a duplicate`,
      );
    }
  }
}

/**
 * The GitLab link a set of relations asks for: a blocking link, from the
 * blocked issue, when one of them is blocked_by; relates_to otherwise.
 */
function requestedFor(edges: Edge[], fallbackSource: string): Requested {
  const blocked = edges.find((e) => e.type === "blocked_by");
  return blocked === undefined
    ? { linkType: "relates_to", source: fallbackSource }
    : { linkType: "is_blocked_by", source: blocked.from };
}

/**
 * The status GitLab refused a link create with: a 4xx answer to the POST
 * itself. A 5xx (a proxy or Workhorse can answer 502, 503 or 504 after
 * GitLab made the link), a timeout, or a create GitLab made whose read-back
 * failed (it carries the GET's status) is not a refusal: whether the link
 * exists is unknown.
 */
export function postRefusal(error: unknown): number | undefined {
  if (!(error instanceof Failure)) return undefined;
  if (/GitLab created the link/.test(error.detail)) return undefined;
  const m = /GitLab POST [^\n]*?: (\d{3})\b/.exec(error.detail);
  if (m === null) return undefined;
  const status = parseInt(m[1], 10);
  return status >= 400 && status < 500 ? status : undefined;
}

/** Whether two edge lists hold the same edges, in any order. */
function sameEdges(a: Edge[], b: Edge[]): boolean {
  const key = (e: Edge) => `${e.type} ${e.from} ${e.to}`;
  const ka = new Set(a.map(key));
  const kb = new Set(b.map(key));
  return ka.size === kb.size && [...ka].every((k) => kb.has(k));
}

/** Two edge lists as one, each edge once. */
function mergeEdges(a: Edge[], b: Edge[]): Edge[] {
  const out = [...a];
  for (const e of b) {
    if (
      !out.some((o) => o.type === e.type && o.from === e.from && o.to === e.to)
    ) {
      out.push(e);
    }
  }
  return out;
}

/** What relationView needs to read a view again. */
function viewIssue(view: RelationView) {
  return {
    id: globalIdOf(view.id),
    display: view.display,
    project: view.project,
    iid: view.iid,
  };
}

/** Clear the pair's pending record, if it still has edges. */
export async function clearPending(
  ctx: TrackerContext,
  ends: string[],
): Promise<void> {
  const pending = await readPending(ctx, ends);
  if (pending === null || pending.edges.length === 0) return;
  await ctx.writeResource("pendingLink", pendingName(ends), {
    ends: [...ends].sort(),
    requested: pending.requested,
    edges: [],
  });
}

/**
 * The link type a GitLab link already is, as a requested type: what a link
 * made by a person, with no record, stands for.
 */
function madeOf(
  link: LinkedIssue,
  from: RelationView,
  to: RelationView,
): Requested {
  switch (link.linkType) {
    case "relates_to":
      return { linkType: "relates_to", source: from.id };
    case "is_blocked_by":
      // Read from `from`: from is the blocked issue.
      return { linkType: "is_blocked_by", source: from.id };
    default:
      // Read from `from`: from blocks to, so to is the blocked issue.
      return { linkType: "is_blocked_by", source: to.id };
  }
}

/**
 * Make the link between two issues carry exactly `edges`. With none left,
 * the link is removed. A pair that is already linked keeps its GitLab link
 * whatever its type, and the record carries the relations: GitLab allows one
 * link per pair, so changing the type would mean deleting the link before
 * making the new one, and a create that failed in between would lose the
 * relations already delivered on that pair. Only an unlinked pair gets a
 * new link, of the type the relations ask for.
 */
async function syncLink(
  ctx: TrackerContext,
  gitlab: GitLabCall,
  from: RelationView,
  to: RelationView,
  pair: PairLink | undefined,
  edges: Edge[],
): Promise<void> {
  const ends = [from.id, to.id].sort();
  if (edges.length === 0) {
    if (pair !== undefined) {
      await gitlab("delete_issue_link", {
        project: from.project,
        iid: from.iid,
        issueLinkId: pair.link.issueLinkId,
      });
      if (pair.record !== null) {
        await ctx.writeResource(
          "link",
          linkRecordName(pair.link.issueLinkId),
          { ...pair.record, edges: [] },
        );
      }
    }
    // Whatever the link was, nothing is being made on this pair now.
    await clearPending(ctx, ends);
    return;
  }
  if (pair !== undefined) {
    const record: LinkRecord = {
      linkId: pair.link.issueLinkId,
      ends,
      requested: pair.record?.requested ?? madeOf(pair.link, from, to),
      edges,
    };
    await ctx.writeResource("link", linkRecordName(record.linkId), record);
    await clearPending(ctx, ends);
    return;
  }
  const wanted = requestedFor(edges, from.id);
  // An earlier attempt at this same link whose outcome is unknown (it timed
  // out or answered a 5xx, so its record is still armed with no link id):
  // its link may land while this attempt runs, and must read as the
  // tracker's own, not as a person's.
  const prior = await readPending(ctx, ends);
  // Same edges means the same link type asked for: requestedFor reads it
  // from the edges.
  const earlierAttempt = prior !== null && prior.linkId === undefined &&
    prior.edges.length > 0 && sameEdges(prior.edges, edges);
  // Written before the create, so a link whose own record never lands still
  // reads as the relations it was made for.
  await ctx.writeResource("pendingLink", pendingName(ends), {
    ends,
    requested: wanted,
    edges,
  });
  const [source, target] = wanted.source === from.id ? [from, to] : [to, from];
  const create = (linkType: Requested["linkType"]) =>
    gitlab("create_issue_link", {
      project: source.project,
      iid: source.iid,
      targetProject: target.project,
      targetIid: target.iid,
      linkType,
    });
  const createWithFallback = async () => {
    try {
      return await create(wanted.linkType);
    } catch (error) {
      // A GitLab that refuses blocking links outright (a 400 or 422 for the
      // link type): link the pair as related; the record still says
      // blocked_by. Any other failure, an outage or a timeout among them, is
      // the answer, so a transient error never settles for the weaker link.
      if (
        wanted.linkType !== "is_blocked_by" || !(error instanceof Failure) ||
        (error.status !== 400 && error.status !== 422)
      ) throw error;
      return await create("relates_to");
    }
  };
  let created: Record<string, unknown>;
  try {
    created = await createWithFallback();
  } catch (error) {
    const refused = postRefusal(error);
    if (refused === undefined) throw error;
    const detailOfError = (e: unknown) =>
      e instanceof Failure
        ? e.detail
        : e instanceof Error
        ? e.message
        : String(e);
    const original = error instanceof Failure
      ? error
      : new Failure("upstream", detailOfError(error));
    // GitLab refused this create, so this attempt made no link, and the
    // pending record must not type a link someone makes later. Cleared
    // first, so a 409's re-read sees the link that is there as it is. An
    // earlier attempt whose outcome is unknown keeps it armed through a 409
    // only: the link a 409 finds may be that attempt's, landing late; the
    // record is cleared once the link's own record is written. Any other
    // refusal leaves nothing a late link could explain, so it clears.
    if (!earlierAttempt || refused !== 409) {
      try {
        await clearPending(ctx, ends);
      } catch (clear) {
        // The record stays armed over whatever link is there: answer
        // upstream, so stagecraft tries again rather than moving past it.
        throw new Failure(
          "upstream",
          `${original.detail}; clearing the pending link record also failed: ${
            detailOfError(clear)
          }`,
        );
      }
    }
    if (refused === 409) {
      // Linked meanwhile, by a person or another run: read the pair again
      // and add the relations to that link, keeping its own.
      let fresh: { from: RelationView; to: RelationView } | undefined;
      try {
        fresh = {
          from: await relationView(ctx, gitlab, viewIssue(from)),
          to: await relationView(ctx, gitlab, viewIssue(to)),
        };
      } catch (reread) {
        throw new Failure(
          reread instanceof Failure ? reread.kind : "upstream",
          `${original.detail}; reading the pair again failed: ${
            detailOfError(reread)
          }`,
        );
      }
      const pair = fresh.from.links.get(fresh.to.id);
      if (pair !== undefined) {
        await syncLink(
          ctx,
          gitlab,
          fresh.from,
          fresh.to,
          pair,
          mergeEdges(pair.edges, edges),
        );
        return;
      }
    }
    throw original;
  }
  const linkId = created.issueLinkId;
  if (typeof linkId !== "number") {
    throw new Failure("upstream", "create_issue_link reported no link id");
  }
  // From here the pending record types only this link.
  await ctx.writeResource("pendingLink", pendingName(ends), {
    ends,
    requested: wanted,
    edges,
    linkId,
  });
  await ctx.writeResource(
    "link",
    linkRecordName(linkId),
    {
      linkId,
      ends,
      requested: wanted,
      edges,
    } satisfies LinkRecord,
  );
  await clearPending(ctx, ends);
}

// =============================================================================
// Tickets
// =============================================================================

function detailOf(data: Record<string, unknown>): IssueDetail {
  if (typeof data.id !== "number" || typeof data.reference !== "string") {
    throw new Failure(
      "upstream",
      `${GITLAB_TYPE} reported an issue without its global id or reference: ` +
        `the tracker needs ${GITLAB_TYPE} 2026.12.20.1 or later`,
    );
  }
  return {
    id: data.id,
    iid: data.iid as number,
    project: data.project as string,
    reference: data.reference,
    title: (data.title as string) ?? "",
    description: (data.description as string) ?? "",
    state: (data.state as string) ?? "",
    webUrl: (data.webUrl as string) ?? "",
    labels: (data.labels as string[]) ?? [],
    assignees: (data.assignees as string[]) ?? [],
    createdAt: (data.createdAt as string) ?? "",
    updatedAt: (data.updatedAt as string) ?? "",
  };
}

/**
 * A ticket's status: the first status whose label the issue has and whose
 * state the issue is in; else the first status of the issue's state (an
 * issue opened or closed by hand in GitLab); else the first labeled status.
 */
export function statusOf(
  labels: string[],
  state: string,
  statuses: Status[],
): { id: string; name: string } {
  const pick =
    statuses.find((s) => labels.includes(s.label) && s.state === state) ??
      statuses.find((s) => s.state === state) ??
      statuses.find((s) => labels.includes(s.label));
  return pick === undefined
    ? { id: state, name: state }
    : { id: pick.label, name: pick.name };
}

/**
 * The usernames a `did not assign` failure names, or null when the detail
 * is not one.
 */
export function missingAssignees(detail: string): string[] | null {
  const m = /did not assign (.+?) \(unknown user/.exec(detail);
  return m === null ? null : m[1].split(",").map((u) => u.trim()).filter(
    Boolean,
  );
}

/**
 * Text GitLab will run no quick action from. GitLab deletes every `\r`
 * before it looks for quick actions, then runs each line that starts with
 * `/` (`/close`, `/move`, `/relabel`...) under the tracker's token. So every
 * `\r` is deleted here too, and every line that then starts with `/` is
 * escaped as `\/`, which Markdown renders as `/`. Code is not told apart:
 * telling fences, list items and HTML blocks apart the way GitLab does is
 * where escapes get bypassed, so a `/` line inside a code block shows the
 * `\` as well.
 */
export function withoutQuickActions(text: string): string {
  return text.replaceAll("\r", "").split("\n").map((line) =>
    line.startsWith("/") ? `\\${line}` : line
  ).join("\n");
}

function names(list: string[]): string {
  return list.length === 0 ? "none configured" : list.join(", ");
}

/** The tracker's operations over one configuration and context. */
function trackerOf(ctx: TrackerContext, config: Config) {
  const gitlab = gitlabOf(ctx, config);

  const issue = async (ref: string): Promise<IssueDetail> => {
    const parsed = refOf(ref, config.project);
    if (parsed === null) {
      throw new Failure(
        "not_found",
        `no ticket '${ref}': give issue-<global id>, group/project#<iid> or #<iid>`,
      );
    }
    return detailOf(await gitlab("get_issue", parsed));
  };

  const viewOf = (detail: IssueDetail) =>
    relationView(ctx, gitlab, {
      id: detail.id,
      display: detail.reference,
      project: detail.project,
      iid: detail.iid,
    });

  /** Up a parent chain: the parent's links, from its display reference. */
  const walk = async (relation: Relation): Promise<RelationView> => {
    const ref = refOf(relation.display, config.project);
    if (ref === null || !("iid" in ref)) {
      throw new Failure(
        "upstream",
        `cannot read the parent ${relation.display}`,
      );
    }
    return await relationView(ctx, gitlab, {
      id: globalIdOf(relation.issue),
      display: relation.display,
      project: ref.project,
      iid: ref.iid,
    });
  };

  const ticketOf = (
    detail: IssueDetail,
    view: RelationView | null,
    notes: Note[],
    activityTruncated = false,
  ) => ({
    id: stableId(detail.id),
    display: detail.reference,
    title: detail.title,
    url: detail.webUrl,
    status: statusOf(detail.labels, detail.state, config.statuses),
    relations: view?.relations ?? [],
    description: detail.description,
    labels: detail.labels,
    assignees: detail.assignees,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    activity: notes
      .filter((n) => n.system !== true)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
      .map((n) => ({
        kind: "comment" as const,
        id: String(n.id),
        ...(n.author ? { author: n.author.username } : {}),
        body: n.body,
        at: n.createdAt,
      })),
    details: {
      project: detail.project,
      iid: detail.iid,
      state: detail.state,
      // The issue has more than MAX_NOTES notes (comments and GitLab's own
      // system notes together): activity holds the comments among the first.
      activityTruncated,
    },
  });

  const statusNamed = (name: string): Status => {
    const status = config.statuses.find((s) => s.name === name);
    if (status === undefined) {
      throw new Failure(
        "invalid",
        `no status '${name}': ${names(config.statuses.map((s) => s.name))}`,
      );
    }
    return status;
  };

  const relationPair = async (issueRef: string, toRef: string) => {
    const fromDetail = await issue(issueRef);
    const toDetail = await issue(toRef);
    return {
      from: await viewOf(fromDetail),
      to: await viewOf(toDetail),
    };
  };

  return {
    async fetch_issue(req: { issue: string }) {
      const detail = await issue(req.issue);
      const notes = await gitlab("list_issue_notes", {
        project: detail.project,
        iid: detail.iid,
        limit: MAX_NOTES,
      });
      return ticketOf(
        detail,
        await viewOf(detail),
        notes.notes as Note[],
        notes.truncated === true,
      );
    },

    async create(req: { title: string; body: string; type: string }) {
      const typeLabel = config.types[req.type];
      if (typeLabel === undefined) {
        throw new Failure(
          "invalid",
          `no type '${req.type}': ${names(Object.keys(config.types))}`,
        );
      }
      const initial = config.statuses.find((s) => s.state === "opened") ??
        config.statuses[0];
      const labels = [typeLabel, initial.label];
      const created = detailOf(
        await gitlab("create_issue", {
          project: config.project,
          title: req.title,
          description: withoutQuickActions(req.body),
          labels,
        }),
      );
      // The issue exists from here: a failure to finish labelling it is
      // logged, never answered, so a retry never files a second issue.
      let detail = created;
      const missing = labels.filter((l) => !created.labels.includes(l));
      if (missing.length > 0) {
        try {
          detail = detailOf(
            await gitlab("update_issue", {
              project: created.project,
              iid: created.iid,
              addLabels: missing,
            }),
          );
        } catch (error) {
          ctx.logger.info(
            "Created {display} but could not add labels {labels}: {error}",
            {
              display: created.reference,
              labels: missing.join(", "),
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }
      return ticketOf(detail, null, []);
    },

    async comment(req: { issue: string; body: string }) {
      const body = withoutQuickActions(req.body);
      if (body.trim() === "") {
        throw new Failure(
          "invalid",
          "the comment body is empty (once carriage returns are removed)",
        );
      }
      const detail = await issue(req.issue);
      const data = await gitlab("add_issue_note", {
        project: detail.project,
        iid: detail.iid,
        body,
      });
      const note = (data.notes as Note[] | undefined)?.[0];
      if (note === undefined) {
        throw new Failure("upstream", "add_issue_note reported no note");
      }
      return {
        id: String(note.id),
        ...(detail.webUrl === ""
          ? {}
          : { url: `${detail.webUrl}#note_${note.id}` }),
      };
    },

    async set_status(req: { issue: string; status: string }) {
      const target = statusNamed(req.status);
      const detail = await issue(req.issue);
      const done = { id: target.label, name: target.name };
      const current = statusOf(detail.labels, detail.state, config.statuses);
      const others = config.statuses
        .filter((s) => s.label !== target.label)
        .map((s) => s.label)
        .filter((l) => detail.labels.includes(l));
      // Already there only with no other status label left beside it.
      if (
        current.name === target.name && detail.labels.includes(target.label) &&
        detail.state === target.state && others.length === 0
      ) {
        return { changed: false, status: done };
      }
      await gitlab("update_issue", {
        project: detail.project,
        iid: detail.iid,
        ...(detail.labels.includes(target.label)
          ? {}
          : { addLabels: [target.label] }),
        ...(others.length === 0 ? {} : { removeLabels: others }),
        ...(detail.state === target.state
          ? {}
          : { stateEvent: target.state === "closed" ? "close" : "reopen" }),
      });
      return { changed: true, status: done };
    },

    async relate(req: { issue: string; type: RelationType; to: string }) {
      const { from, to } = await relationPair(req.issue, req.to);
      if (from.id === to.id) {
        throw new Failure(
          "invalid",
          `${from.display} cannot be related to itself`,
        );
      }
      if (hasRelation(from, req.type, to)) {
        // A link made earlier whose record never landed: write it now.
        const pair = from.links.get(to.id);
        if (pair?.pending) {
          await syncLink(ctx, gitlab, from, to, pair, pair.edges);
        } else {
          // The link has its own record (or none is being made): any
          // pending record left from a failed clear types nothing.
          await clearPending(ctx, [from.id, to.id]);
        }
        return { changed: false };
      }
      await checkRules(walk, from, req.type, to);
      const pair = from.links.get(to.id);
      await syncLink(ctx, gitlab, from, to, pair, [
        ...(pair?.edges ?? []),
        { type: req.type, from: from.id, to: to.id },
      ]);
      return { changed: true };
    },

    async unrelate(req: { issue: string; type: RelationType; to: string }) {
      const { from, to } = await relationPair(req.issue, req.to);
      const pair = from.links.get(to.id);
      const isIt = (e: Edge) =>
        e.type === req.type && e.from === from.id && e.to === to.id;
      if (pair === undefined) {
        // No link in GitLab: a pending record left from a failed create
        // must not type a link someone makes later.
        await clearPending(ctx, [from.id, to.id]);
        return { changed: false };
      }
      if (!pair.edges.some(isIt)) return { changed: false };
      await syncLink(
        ctx,
        gitlab,
        from,
        to,
        pair,
        pair.edges.filter((e) => !isIt(e)),
      );
      return { changed: true };
    },

    async assign(req: { issue: string; user: string }) {
      const user = req.user.trim();
      if (user === "") throw new Failure("invalid", "no user to assign");
      const detail = await issue(req.issue);
      const status = statusOf(detail.labels, detail.state, config.statuses)
        .name;
      const current = detail.assignees;
      if (current.some((u) => u.toLowerCase() === user.toLowerCase())) {
        return { changed: false, user, status, dropped: [] };
      }
      const set = (usernames: string[]) =>
        gitlab("set_issue_assignees", {
          project: detail.project,
          iid: detail.iid,
          usernames,
        });
      const lower = (list: string[]) => list.map((u) => u.toLowerCase());
      try {
        await set([...current, user]);
        return { changed: true, user, status, dropped: [] };
      } catch (error) {
        if (
          current.length === 0 || !(error instanceof Failure) ||
          error.kind !== "invalid"
        ) throw error;
        const missing = missingAssignees(error.detail);
        if (missing === null) throw error;
        // GitLab kept the user and dropped the others: Free's one-assignee
        // limit, and the replacement is already made.
        if (!lower(missing).includes(user.toLowerCase())) {
          const gone = new Set(lower(missing));
          return {
            changed: true,
            user,
            status,
            dropped: current.filter((u) => gone.has(u.toLowerCase())),
          };
        }
        // Free's limit keeps exactly one of the current assignees and drops
        // the user. Anything else (an unknown user on a GitLab that keeps
        // several) is the answer, with the assignees left as they were.
        const gone = new Set(lower(missing));
        const kept = current.filter((u) => !gone.has(u.toLowerCase()));
        if (kept.length !== 1) throw error;
      }
      // With one assignee, an unknown user looks the same as Free's limit,
      // so the replacement is tried and the assignees put back if it fails.
      try {
        await set([user]);
        return { changed: true, user, status, dropped: current };
      } catch (error) {
        try {
          await set(current);
        } catch (restore) {
          const why = restore instanceof Failure
            ? restore.detail
            : restore instanceof Error
            ? restore.message
            : String(restore);
          throw new Failure(
            error instanceof Failure ? error.kind : "upstream",
            `${
              error instanceof Failure ? error.detail : String(error)
            }; putting back ${current.join(", ")} also failed, so the ` +
              `issue may be unassigned: ${why}`,
          );
        }
        throw error;
      }
    },
  };
}

// =============================================================================
// Requests
// =============================================================================

const RelationRequest = z.object({
  issue: z.string().min(1),
  type: z.enum(RELATION_TYPES),
  to: z.string().min(1),
});

const REQUESTS = {
  fetch_issue: z.object({ issue: z.string().min(1) }),
  create: z.object({
    title: z.string().min(1),
    body: z.string(),
    type: z.string().min(1),
  }),
  comment: z.object({ issue: z.string().min(1), body: z.string().min(1) }),
  set_status: z.object({ issue: z.string().min(1), status: z.string() }),
  relate: RelationRequest,
  unrelate: RelationRequest,
  assign: z.object({ issue: z.string().min(1), user: z.string() }),
} as const;

type Offered = keyof typeof REQUESTS;

/** Make one operation and return its result; a failure throws a Failure. */
export async function perform(
  ctx: TrackerContext,
  operation: Operation,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!(operation in REQUESTS)) {
    throw new Failure(
      "invalid",
      `the gitlab tracker does not offer '${operation}' ` +
        "(it offers fetch_issue, create, comment, set_status, relate, unrelate and assign)",
    );
  }
  const offered = operation as Offered;
  const parsed = REQUESTS[offered].safeParse(request);
  if (!parsed.success) {
    throw new Failure(
      "invalid",
      `${operation} request: ${z.prettifyError(parsed.error)}`,
    );
  }
  const tracker = trackerOf(ctx, configOf(ctx.globalArgs ?? {}));
  // deno-lint-ignore no-explicit-any
  return await (tracker[offered] as (req: any) => Promise<any>)(parsed.data);
}

// =============================================================================
// Model
// =============================================================================

const AnswerSchema = z.object({
  operation: z.string(),
  run: z.string().optional(),
  ok: z.boolean(),
}).passthrough();

const DescriptionSchema = z.object({
  tracker: z.string(),
  contract: z.number(),
  origin: z.literal("snapshot"),
  capabilities: z.object({
    history: z.boolean(),
    assign: z.boolean(),
    pullRequests: z.boolean(),
  }),
  closesDuplicates: z.boolean(),
  assignee: z.string().optional(),
});

const OperateArgs = z.object({
  operation: z.enum(OPERATIONS),
  request: z.union([z.record(z.string(), z.unknown()), z.string()]),
  answer: z.string().regex(/^answer-[A-Za-z0-9._-]+$/),
  run: z.string().optional(),
});

/** The GitLab tracker for stagecraft: tickets are issues in one project. */
export const model = {
  type: "@webframp/stagecraft/gitlab-tracker",
  version: "2026.12.20.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    answer: {
      description: "operate's answers, under the names stagecraft gave them",
      schema: AnswerSchema,
      lifetime: "infinite" as const,
      garbageCollection: "30d",
    },
    description: {
      description:
        "What this tracker says of itself, for stagecraft to bind to",
      schema: DescriptionSchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    link: {
      description:
        "The stagecraft relations one GitLab issue link carries, and the link type the tracker made it with",
      schema: LinkRecordSchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    pendingLink: {
      description:
        "The relations a link between two issues is being made for, written before the create; cleared once the link's own record is written",
      schema: PendingLinkSchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    describe: {
      description:
        "Record what this tracker is (gitlab, contract 1, assign), for stagecraft's publisher to bind to",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: TrackerContext) => {
        const assignee = ctx.globalArgs?.assignee;
        const handle = await ctx.writeResource("description", "description", {
          tracker: TRACKER,
          contract: CONTRACT,
          origin: "snapshot",
          capabilities: { history: false, assign: true, pullRequests: false },
          closesDuplicates: false,
          ...(typeof assignee === "string" && assignee !== ""
            ? { assignee }
            : {}),
        });
        ctx.logger.info("Described the {tracker} tracker", {
          tracker: TRACKER,
        });
        return { dataHandles: [handle] };
      },
    },
    operate: {
      description:
        "Make one tracker operation on GitLab and write its answer under the given name; an answer that succeeded is never made again, and every failure is an answer",
      arguments: OperateArgs,
      execute: async (
        args: z.infer<typeof OperateArgs>,
        ctx: TrackerContext,
      ) => {
        const prior = await ctx.readResource(args.answer);
        if (prior?.ok === true) return { dataHandles: [] };
        const run = args.run === undefined ? {} : { run: args.run };
        const token = typeof ctx.globalArgs?.token === "string"
          ? ctx.globalArgs.token
          : "";
        let answer: Record<string, unknown>;
        try {
          let request: Record<string, unknown>;
          if (typeof args.request === "string") {
            let value: unknown;
            try {
              value = JSON.parse(args.request);
            } catch {
              throw new Failure("invalid", "the request is not a JSON object");
            }
            if (
              value === null || typeof value !== "object" ||
              Array.isArray(value)
            ) {
              throw new Failure("invalid", "the request is not a JSON object");
            }
            request = value as Record<string, unknown>;
          } else {
            request = args.request;
          }
          const result = await perform(ctx, args.operation, request);
          answer = { operation: args.operation, ...run, ok: true, result };
        } catch (error) {
          const failure = error instanceof Failure ? error : new Failure(
            "upstream",
            error instanceof Error ? error.message : String(error),
          );
          answer = {
            operation: args.operation,
            ...run,
            ok: false,
            kind: failure.kind,
            ...(failure.reason === undefined ? {} : { reason: failure.reason }),
            detail: scrub(failure.detail, token),
          };
        }
        const handle = await ctx.writeResource("answer", args.answer, answer);
        if (answer.ok === true) {
          ctx.logger.info("{operation} answered ok", {
            operation: args.operation,
          });
        } else {
          ctx.logger.warn("{operation} answered {kind}: {detail}", {
            operation: args.operation,
            kind: `${answer.kind}`,
            detail: `${answer.detail ?? ""}`,
          });
        }
        return { dataHandles: [handle] };
      },
    },
  },
};
