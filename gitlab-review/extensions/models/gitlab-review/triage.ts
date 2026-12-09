// SPDX-License-Identifier: Apache-2.0
import { z } from "npm:zod@4.6.7";

/**
 * A project path or numeric ID. "." and ".." are rejected: encodeURIComponent
 * leaves dots alone, so the URL parser would collapse them into another path.
 */
const ProjectPath = z.string().min(1).refine((p) => !/^\.{1,2}$/.test(p), {
  message: 'project must not be "." or ".."',
});
const Comment = z.object({
  path: z.string().min(1),
  newLine: z.number().int().positive(),
  body: z.string().min(1).max(20000),
}).strict();
type Ctx = {
  globalArgs: { host: string; token: string };
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  writeResource: (
    spec: string,
    name: string,
    data: unknown,
  ) => Promise<{ name: string }>;
};
const name = (project: string, iid: number) =>
  `mrDiff-${encodeURIComponent(project)}-${iid}`;
const api = (host: string, path: string) => `https://${host}/api/v4${path}`;
async function request(
  ctx: Ctx,
  label: string,
  path: string,
  init?: RequestInit,
) {
  const response = await fetch(api(ctx.globalArgs.host, path), {
    ...init,
    headers: {
      "PRIVATE-TOKEN": ctx.globalArgs.token,
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  if (!response.ok) {
    let body: string;
    try {
      body = await response.text();
    } catch {
      body = "[unable to read response body]";
    }
    throw new Error(`${label}: GitLab API ${response.status}: ${body}`);
  }
  return response;
}
async function readJson<T>(label: string, response: Response): Promise<T> {
  try {
    return await response.json() as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${label}: response was not valid JSON: ${msg}`, {
      cause: err,
    });
  }
}
/** First 16 hex chars of the SHA-256 of the body, normalised like post_discussion. */
async function bodyHash(body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(body.replace(/\r\n?/g, "\n").trimEnd()),
  );
  return Array.from(new Uint8Array(digest).slice(0, 8))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
export function changedLines(diff: string): Set<number> {
  const lines = new Set<number>();
  let current = 0;
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      current = Number(hunk[1]);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      lines.add(current);
      current++;
    } else if (!line.startsWith("-") && !line.startsWith("\\")) current++;
  }
  return lines;
}
/**
 * Rejects duplicate positions and lines that are not added in the snapshot's
 * diff. Shared with the line-comment draft methods in inline.ts.
 */
export function validateComments(
  snapshot: Record<string, unknown>,
  comments: z.infer<typeof Comment>[],
): void {
  const files = Array.isArray(snapshot.diffs)
    ? snapshot.diffs as Record<string, unknown>[]
    : [];
  const seenPositions = new Set<string>();
  for (const comment of comments) {
    const position = `${comment.path}:${comment.newLine}`;
    if (seenPositions.has(position)) {
      throw new Error(
        `Comment ${position} is duplicated in this request`,
      );
    }
    seenPositions.add(position);
  }
  for (const comment of comments) {
    const file = files.find((f) => f.newPath === comment.path);
    if (
      !file || !changedLines(String(file.diff ?? "")).has(comment.newLine)
    ) {
      throw new Error(
        `Comment ${comment.path}:${comment.newLine} is not a changed line in the immutable diff`,
      );
    }
  }
}
/** GitLab review augmentation for SHA-bound, changed-line inline reviews. */
export const extension = {
  type: "@webframp/gitlab-review",
  methods: [{
    post_inline_review: {
      description:
        "Post a SHA-bound batch of validated changed-line comments, optionally removing approval.",
      // Not strict: swamp merges the definition's globalArguments (host, token) into
      // the method arguments before validating them; the default object strips them.
      arguments: z.object({
        project: ProjectPath,
        iid: z.number().int().positive(),
        expectedHeadSha: z.string().min(1),
        comments: z.array(Comment).min(1).max(50),
        action: z.enum(["comment", "request_changes"]),
      }),
      execute: async (
        args: {
          project: string;
          iid: number;
          expectedHeadSha: string;
          comments: z.infer<typeof Comment>[];
          action: "comment" | "request_changes";
        },
        context: Ctx,
      ) => {
        const label = `post_inline_review ${args.project}!${args.iid}`;
        const snapshot = await context.readResource(
          name(args.project, args.iid),
        );
        if (!snapshot || snapshot.state !== "opened") {
          throw new Error(
            `${label}: a current opened immutable mrDiff snapshot is required`,
          );
        }
        // Snapshots from get_mr_diff 2026.12.09.1+ record the head they were
        // taken at. The comments were validated against that diff, so they
        // must be posted at that head, not one fetched separately later.
        const diffRefs = snapshot.diffRefs as { headSha?: unknown } | null;
        if (
          typeof diffRefs?.headSha === "string" &&
          diffRefs.headSha !== args.expectedHeadSha
        ) {
          throw new Error(
            `${label}: expectedHeadSha ${args.expectedHeadSha} is not the head the mrDiff snapshot was taken at (${diffRefs.headSha}); re-run get_mr_diff, review the diff, and post at its head (for post_line_comments, store the draft again with edit_line_comments passing that head as expectedHeadSha)`,
          );
        }
        try {
          validateComments(snapshot, args.comments);
        } catch (err) {
          throw new Error(`${label}: ${(err as Error).message}`);
        }
        const project = encodeURIComponent(args.project);
        const versions = await readJson<
          Array<{
            base_commit_sha?: string;
            start_commit_sha?: string;
            head_commit_sha?: string;
          }>
        >(
          label,
          await request(
            context,
            label,
            `/projects/${project}/merge_requests/${args.iid}/versions`,
          ),
        );
        if (!Array.isArray(versions)) {
          throw new Error(`${label}: expected an array of MR diff versions`);
        }
        const version = versions[0];
        if (
          !version?.base_commit_sha ||
          !version.start_commit_sha ||
          version.head_commit_sha !== args.expectedHeadSha
        ) {
          throw new Error(
            `${label}: MR head SHA changed since ${args.expectedHeadSha}; re-run get_mr_diff, review the diff, and post at its head (for post_line_comments, store the draft again with edit_line_comments passing that head as expectedHeadSha)`,
          );
        }
        const resourceName = `${project}-${args.iid}-${args.expectedHeadSha}`;
        const existing = await context.readResource(resourceName);
        const discussions: Array<
          {
            discussionId: string;
            noteId: number;
            path: string;
            newLine: number;
            bodyHash?: string;
          }
        > = Array.isArray(existing?.discussions)
          ? [...(existing?.discussions as typeof discussions)]
          : [];
        const posted = new Map(
          discussions.map((d) => [`${d.path}:${d.newLine}`, d]),
        );
        // A position already posted at this head is skipped. If its body has
        // since changed, skipping would drop the edit silently, so fail before
        // posting anything. Records written before bodyHash existed are skipped
        // as before.
        const hashes = new Map<string, string>();
        for (const comment of args.comments) {
          const key = `${comment.path}:${comment.newLine}`;
          hashes.set(key, await bodyHash(comment.body));
        }
        const edited = args.comments
          .map((c) => `${c.path}:${c.newLine}`)
          .filter((key) => {
            const previous = posted.get(key)?.bodyHash;
            return previous !== undefined && previous !== hashes.get(key);
          });
        if (edited.length > 0) {
          throw new Error(
            `${label}: comment(s) ${
              edited.join(", ")
            } were already posted at this head with a different body. Edit the posted note in GitLab, and restore or remove the entry with edit_line_comments so the rest of the draft can post`,
          );
        }
        const files = Array.isArray(snapshot.diffs)
          ? snapshot.diffs as Record<string, unknown>[]
          : [];
        for (const comment of args.comments) {
          const key = `${comment.path}:${comment.newLine}`;
          if (posted.has(key)) continue;
          // For a renamed file the old side has the old path.
          const file = files.find((f) => f.newPath === comment.path);
          const oldPath = typeof file?.oldPath === "string" && file.oldPath
            ? file.oldPath
            : comment.path;
          const response = await request(
            context,
            label,
            `/projects/${project}/merge_requests/${args.iid}/discussions`,
            {
              method: "POST",
              body: JSON.stringify({
                body: comment.body,
                position: {
                  position_type: "text",
                  base_sha: version.base_commit_sha,
                  start_sha: version.start_commit_sha,
                  head_sha: version.head_commit_sha,
                  old_path: oldPath,
                  new_path: comment.path,
                  new_line: comment.newLine,
                },
              }),
            },
          );
          const data = await readJson<{
            id?: string;
            notes?: Array<{ id?: number }>;
          }>(label, response);
          if (!data.id || !data.notes?.[0]?.id) {
            throw new Error(
              `${label}: GitLab returned an invalid inline discussion response`,
            );
          }
          const record = {
            discussionId: data.id,
            noteId: data.notes[0].id,
            path: comment.path,
            newLine: comment.newLine,
            bodyHash: hashes.get(key)!,
          };
          discussions.push(record);
          posted.set(key, record);
          await context.writeResource("inlineReview", resourceName, {
            project: args.project,
            iid: args.iid,
            expectedHeadSha: args.expectedHeadSha,
            action: args.action,
            discussions,
            postedAt: new Date().toISOString(),
          });
        }
        if (args.action === "request_changes") {
          const response = await fetch(
            api(
              context.globalArgs.host,
              `/projects/${project}/merge_requests/${args.iid}/unapprove`,
            ),
            {
              method: "POST",
              headers: { "PRIVATE-TOKEN": context.globalArgs.token },
            },
          );
          // 404 means there was no approval to remove: the wanted end state.
          if (!response.ok && response.status !== 404) {
            let body: string;
            try {
              body = await response.text();
            } catch {
              body = "[unable to read response body]";
            }
            throw new Error(
              `${label}: GitLab request changes failed: ${response.status}: ${body}`,
            );
          }
        }
        const handle = await context.writeResource(
          "inlineReview",
          resourceName,
          {
            project: args.project,
            iid: args.iid,
            expectedHeadSha: args.expectedHeadSha,
            action: args.action,
            discussions,
            postedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  }],
};
