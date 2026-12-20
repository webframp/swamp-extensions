// A fake GitLab for the tracker's tests: an in-memory project of issues,
// notes and issue links answering the GraphQL operations and REST endpoints
// @webframp/gitlab calls, behind a fetch mock. No network.
// SPDX-License-Identifier: Apache-2.0
// deno-lint-ignore-file no-explicit-any

import { createModelTestContext } from "@swamp-club/swamp-testing";
import { model as gitlabModel } from "../../../../../gitlab/extensions/models/gitlab/projects.ts";

export const HOST = "gitlab.example.org";
export const TOKEN = "glpat-test-secret-token-0123456789";
export const PROJECT = "adoption/requests";

export interface FakeIssue {
  id: number;
  iid: number;
  project: string;
  title: string;
  description: string;
  state: "opened" | "closed";
  labels: string[];
  assignees: string[];
  createdAt: string;
  updatedAt: string;
}

export interface FakeNote {
  id: number;
  issue: number;
  body: string;
  system: boolean;
  author: string;
  createdAt: string;
}

/** A stored link, as GitLab keeps it: relates_to or blocks (source blocks target). */
export interface FakeLink {
  id: number;
  source: number;
  target: number;
  type: "relates_to" | "blocks";
}

export interface FakeOptions {
  /** GitLab without blocking links: is_blocked_by and blocks store relates_to. */
  noBlocking?: boolean;
  /** GitLab Free: one assignee per issue. */
  singleAssignee?: boolean;
  /** With singleAssignee, keep the last username asked for, not the first. */
  singleAssigneeKeepsLast?: boolean;
  /** createIssue drops the labels it was given (the tracker adds them after). */
  dropLabelsOnCreate?: boolean;
}

export class FakeGitLab {
  issues = new Map<number, FakeIssue>();
  notes: FakeNote[] = [];
  links: FakeLink[] = [];
  users = new Set(["ada", "grace", "linus"]);
  /** Every request, as `METHOD what`. */
  requests: string[] = [];
  /** Headers of every request, to check the credential goes only there. */
  tokens: string[] = [];
  /** The next requests fail with this status (rate limits, outages). */
  failNext: Array<{ status: number; match?: RegExp; message?: string }> = [];
  options: FakeOptions;
  private nextId = 1000;
  private clock = Date.parse("2026-10-01T00:00:00Z");

  constructor(options: FakeOptions = {}) {
    this.options = options;
  }

  now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  addIssue(partial: Partial<FakeIssue> = {}): FakeIssue {
    const project = partial.project ?? PROJECT;
    const iid = partial.iid ??
      [...this.issues.values()].filter((i) => i.project === project).length +
        1;
    const at = this.now();
    const issue: FakeIssue = {
      id: partial.id ?? this.nextId++,
      iid,
      project,
      title: partial.title ?? `Issue ${iid}`,
      description: partial.description ?? "",
      state: partial.state ?? "opened",
      labels: partial.labels ?? [],
      assignees: partial.assignees ?? [],
      createdAt: at,
      updatedAt: at,
    };
    this.issues.set(issue.id, issue);
    return issue;
  }

  byIid(project: string, iid: number): FakeIssue | undefined {
    return [...this.issues.values()].find((i) =>
      i.project === project && i.iid === iid
    );
  }

  linksOf(id: number): FakeLink[] {
    return this.links.filter((l) => l.source === id || l.target === id);
  }

  private reference(issue: FakeIssue): string {
    return `${issue.project}#${issue.iid}`;
  }

  private webUrl(issue: FakeIssue): string {
    return `https://${HOST}/${issue.project}/-/issues/${issue.iid}`;
  }

  private gqlIssue(issue: FakeIssue) {
    return {
      id: `gid://gitlab/Issue/${issue.id}`,
      iid: String(issue.iid),
      title: issue.title,
      description: issue.description,
      state: issue.state,
      webUrl: this.webUrl(issue),
      reference: this.reference(issue),
      labels: { nodes: issue.labels.map((title) => ({ title })) },
      assignees: { nodes: issue.assignees.map((username) => ({ username })) },
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
    };
  }

  private restIssue(issue: FakeIssue) {
    return {
      id: issue.id,
      iid: issue.iid,
      title: issue.title,
      description: issue.description,
      state: issue.state,
      labels: issue.labels,
      assignees: issue.assignees.map((username) => ({ username })),
      web_url: this.webUrl(issue),
      references: { full: this.reference(issue) },
      created_at: issue.createdAt,
      updated_at: issue.updatedAt,
    };
  }

  private touch(issue: FakeIssue) {
    issue.updatedAt = this.now();
  }

  private systemNote(issue: FakeIssue, body: string) {
    this.notes.push({
      id: this.nextId++,
      issue: issue.id,
      body,
      system: true,
      author: "ada",
      createdAt: this.now(),
    });
  }

  /** Answer one GraphQL request. */
  private graphql(query: string, v: any): unknown {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    this.requests.push(`GRAPHQL ${op}`);
    switch (op) {
      case "getIssueById": {
        const id = parseInt(String(v.id).split("/").pop()!, 10);
        const issue = this.issues.get(id);
        return { data: { issue: issue ? this.gqlIssue(issue) : null } };
      }
      case "getIssue":
      case "issueId": {
        const issue = this.byIid(v.fullPath, parseInt(v.iid, 10));
        return {
          data: {
            project: { issue: issue ? this.gqlIssue(issue) : null },
          },
        };
      }
      case "issueNotes": {
        const issue = this.byIid(v.fullPath, parseInt(v.iid, 10));
        if (!issue) return { data: { project: { issue: null } } };
        const all = this.notes.filter((n) => n.issue === issue.id);
        const start = v.after ? parseInt(v.after, 10) : 0;
        const page = all.slice(start, start + v.first);
        return {
          data: {
            project: {
              issue: {
                notes: {
                  nodes: page.map((n) => ({
                    id: `gid://gitlab/Note/${n.id}`,
                    body: n.body,
                    system: n.system,
                    createdAt: n.createdAt,
                    author: { username: n.author },
                  })),
                  pageInfo: {
                    hasNextPage: start + v.first < all.length,
                    endCursor: String(start + page.length),
                  },
                },
              },
            },
          },
        };
      }
      case "createIssue": {
        const issue = this.addIssue({
          project: v.projectPath,
          title: v.title,
          description: v.description ?? "",
          labels: this.options.dropLabelsOnCreate ? [] : v.labels ?? [],
        });
        return {
          data: { createIssue: { issue: this.gqlIssue(issue), errors: [] } },
        };
      }
      case "createNote": {
        const id = parseInt(String(v.noteableId).split("/").pop()!, 10);
        const issue = this.issues.get(id);
        if (!issue) return { data: { createNote: null } };
        const note: FakeNote = {
          id: this.nextId++,
          issue: issue.id,
          body: v.body,
          system: false,
          author: "ada",
          createdAt: this.now(),
        };
        this.notes.push(note);
        this.touch(issue);
        return {
          data: {
            createNote: {
              note: {
                id: `gid://gitlab/Note/${note.id}`,
                body: note.body,
                createdAt: note.createdAt,
                author: { username: note.author },
              },
              errors: [],
            },
          },
        };
      }
      case "setIssueAssignees": {
        const issue = this.byIid(v.projectPath, parseInt(v.iid, 10));
        if (!issue) return { data: { issueSetAssignees: null } };
        let usernames: string[] = (v.usernames as string[]).filter((u) =>
          this.users.has(u.toLowerCase())
        );
        if (this.options.singleAssignee) {
          usernames = this.options.singleAssigneeKeepsLast
            ? usernames.slice(-1)
            : usernames.slice(0, 1);
        }
        issue.assignees = usernames;
        this.touch(issue);
        return {
          data: {
            issueSetAssignees: {
              issue: {
                iid: String(issue.iid),
                assignees: {
                  nodes: usernames.map((username) => ({ username })),
                },
              },
              errors: [],
            },
          },
        };
      }
      default:
        throw new Error(`the fake GitLab has no GraphQL operation ${op}`);
    }
  }

  /** Answer one REST request. */
  private rest(method: string, path: string, body: any): [number, unknown] {
    const m =
      /^\/api\/v4\/projects\/([^/]+)\/issues\/(\d+)(\/links(?:\/(\d+))?)?$/
        .exec(path);
    this.requests.push(`${method} ${path}`);
    if (!m) return [404, { message: "404 Not Found" }];
    const project = decodeURIComponent(m[1]);
    const issue = this.byIid(project, parseInt(m[2], 10));
    if (!issue) return [404, { message: "404 Issue Not Found" }];
    if (m[3] === undefined && method === "PUT") {
      const remove = String(body.remove_labels ?? "").split(",").filter(
        Boolean,
      );
      const add = String(body.add_labels ?? "").split(",").filter(Boolean);
      issue.labels = issue.labels.filter((l) => !remove.includes(l));
      for (const l of add) if (!issue.labels.includes(l)) issue.labels.push(l);
      if (body.state_event === "close") issue.state = "closed";
      if (body.state_event === "reopen") issue.state = "opened";
      this.systemNote(issue, "changed labels or state");
      this.touch(issue);
      return [200, this.restIssue(issue)];
    }
    if (m[3] !== undefined && m[4] === undefined && method === "GET") {
      return [
        200,
        this.linksOf(issue.id).map((l) => {
          const otherId = l.source === issue.id ? l.target : l.source;
          const other = this.issues.get(otherId)!;
          const linkType = l.type === "relates_to"
            ? "relates_to"
            : l.source === issue.id
            ? "blocks"
            : "is_blocked_by";
          return {
            ...this.restIssue(other),
            issue_link_id: l.id,
            link_type: linkType,
          };
        }),
      ];
    }
    if (m[3] !== undefined && m[4] === undefined && method === "POST") {
      const target = this.byIid(
        body.target_project_id,
        parseInt(body.target_issue_iid, 10),
      );
      if (!target) return [404, { message: "404 Not found" }];
      if (target.id === issue.id) {
        return [400, { message: "Cannot link an issue to itself" }];
      }
      if (
        this.linksOf(issue.id).some((l) =>
          l.source === target.id || l.target === target.id
        )
      ) {
        return [409, { message: "Issue(s) already assigned" }];
      }
      const asked = body.link_type ?? "relates_to";
      const link: FakeLink = this.options.noBlocking || asked === "relates_to"
        ? {
          id: this.nextId++,
          source: issue.id,
          target: target.id,
          type: "relates_to",
        }
        : asked === "blocks"
        ? {
          id: this.nextId++,
          source: issue.id,
          target: target.id,
          type: "blocks",
        }
        : {
          id: this.nextId++,
          source: target.id,
          target: issue.id,
          type: "blocks",
        };
      this.links.push(link);
      this.systemNote(issue, "marked this issue as related");
      return [
        201,
        {
          source_issue: this.restIssue(issue),
          target_issue: this.restIssue(target),
          link_type: asked,
        },
      ];
    }
    if (m[4] !== undefined && method === "DELETE") {
      const id = parseInt(m[4], 10);
      const link = this.links.find((l) =>
        l.id === id && (l.source === issue.id || l.target === issue.id)
      );
      if (!link) return [404, { message: "404 Not found" }];
      this.links = this.links.filter((l) => l !== link);
      return [200, { link_type: link.type }];
    }
    return [404, { message: "404 Not Found" }];
  }

  /** The fetch this fake answers; install it with `install`. */
  fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url,
    );
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    this.tokens.push(headers.get("PRIVATE-TOKEN") ?? "");
    const respond = (status: number, body: unknown) =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    if (url.host !== HOST) return respond(502, { message: "wrong host" });
    const failing = this.failNext.findIndex((f) =>
      f.match === undefined ||
      f.match.test(`${method} ${url.pathname} ${init?.body ?? ""}`)
    );
    if (failing >= 0) {
      const [f] = this.failNext.splice(failing, 1);
      return respond(f.status, {
        message: f.message ?? `${f.status} injected`,
      });
    }
    if (headers.get("PRIVATE-TOKEN") !== TOKEN) {
      return respond(401, { message: "401 Unauthorized" });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname === "/api/graphql") {
      return respond(200, this.graphql(body.query, body.variables ?? {}));
    }
    const [status, out] = this.rest(method, url.pathname, body);
    return respond(status, out);
  };
}

/** Swap globalThis.fetch for the fake's; returns the restore. */
export function install(fake: FakeGitLab): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = fake.fetch as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** What a runModel call was asked, for checks on credential handling. */
export interface RunModelCall {
  definition: string;
  method: string;
  arguments: Record<string, unknown>;
}

/**
 * A runModel that runs the real @webframp/gitlab methods, as swamp would:
 * the caller's arguments split into the target's global and method
 * arguments by its schemas, the method's arguments parsed with their
 * defaults, and the written data handed back as handles with attributes.
 * A thrown error comes back as `{ ok: false }`.
 */
export function fakeRunModel(
  calls: RunModelCall[],
  definitions = new Set(["stagecraft-gitlab"]),
) {
  return async (options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => {
    calls.push({
      definition: options.definition,
      method: options.method,
      arguments: { ...(options.arguments ?? {}) },
    });
    if (!definitions.has(options.definition)) {
      return {
        ok: false as const,
        error: { message: `Definition "${options.definition}" not found.` },
      };
    }
    const method = (gitlabModel.methods as any)[options.method];
    if (method === undefined) {
      return {
        ok: false as const,
        error: { message: `Method "${options.method}" not found` },
      };
    }
    const { host, token, ...rest } = options.arguments ?? {};
    const parsed = method.arguments.safeParse(rest);
    if (!parsed.success) {
      return {
        ok: false as const,
        error: { message: `invalid arguments: ${parsed.error.message}` },
      };
    }
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: { host, token },
    });
    try {
      await method.execute(parsed.data, context as any);
    } catch (error) {
      return {
        ok: false as const,
        error: {
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    return {
      ok: true as const,
      resources: getWrittenResources().map((r) => ({
        name: r.name,
        specName: r.specName,
        attributes: r.data as Record<string, unknown>,
      })),
    };
  };
}
