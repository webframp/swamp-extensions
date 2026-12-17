/**
 * Config Snapshot Report Extension
 *
 * Aggregates the latest effectiveSettings, roles, groups, organizations,
 * Security Center posture, and directory user count from a
 * `@webframp/anthropic/compliance` model into one JSON artifact, meant to be exported to a git-tracked config repo so drift
 * and growth are visible via `git log`/`git diff` over time.
 *
 * Individual user rosters and group membership are deliberately excluded —
 * that data is SCIM/Entra-owned, not config, and carries PII. Only the total
 * directory user count is captured. For the same reason, posture attestations
 * keep their state and time but not who attested (`attested_by`).
 *
 * @module
 * SPDX-License-Identifier: Apache-2.0
 */

/** Low-level data access available on all report contexts. */
interface DataRepository {
  getContent(
    modelType: unknown,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Uint8Array | null>;
}

/** Context provided by swamp when executing a method-scoped report. */
interface MethodReportContext {
  modelType: string;
  modelId: string;
  globalArgs: Record<string, unknown>;
  dataRepository: DataRepository;
  logger: { warn: (msg: string, props: Record<string, unknown>) => void };
}

interface SettingEntry {
  name: string;
  value: unknown;
}

interface RoleEntry {
  id: string;
  name: string;
  description: string | null;
}

interface GroupEntry {
  id: string;
  name: string;
  description: string | null;
  member_count: number | null;
}

interface PostureControlEntry {
  id: string;
  display_name: string | null;
  section: string | null;
  setting_name: string | null;
  status: string | null;
  rating: string;
  current_value: string | null;
  desired_state: string | null;
  attestation: {
    state: string | null;
    attested_at: string | null;
    attested_by?: unknown;
  } | null;
}

/** Ratings in the order the markdown summary lists them. */
const RATING_ORDER = ["failed", "not_attested", "passed", "descriptive"];

interface OrganizationEntry {
  id: string;
  name: string;
  type: string | null;
}

/**
 * Read a data record by name and JSON-parse it. Returns null if absent or
 * unparseable, but logs a warning naming the spec and model when the read or
 * parse fails outright, so a storage-backend outage isn't silently
 * indistinguishable from a spec that was simply never collected.
 */
async function readSpec(
  repo: DataRepository,
  modelType: unknown,
  modelId: string,
  dataName: string,
  logger: { warn: (msg: string, props: Record<string, unknown>) => void },
): Promise<Record<string, unknown> | null> {
  let raw: Uint8Array | null;
  try {
    raw = await repo.getContent(modelType, modelId, dataName);
  } catch (err) {
    logger.warn(
      "Failed to read data spec {dataName} for model {modelId}: {error}",
      { dataName, modelId, error: String(err) },
    );
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch (err) {
    logger.warn(
      "Failed to parse data spec {dataName} for model {modelId} as JSON: {error}",
      { dataName, modelId, error: String(err) },
    );
    return null;
  }
}

type Logger = {
  warn: (msg: string, props: Record<string, unknown>) => void;
};

/**
 * Return `data[field]` when it is an array whose every entry is a (non-array)
 * object with a non-empty string at each of `requiredKeys`. Otherwise return
 * null, so the caller omits the whole section: a list with a bad entry dropped
 * would diff as a deletion, and a non-object entry would make the copy or sort
 * throw and lose every other section. A field that is absent or not an array
 * is omitted silently, as before; an array with a bad entry logs a warning.
 */
function checkedEntries<T>(
  data: Record<string, unknown> | null,
  field: string,
  requiredKeys: string[],
  dataName: string,
  modelId: string,
  logger: Logger,
): T[] | null {
  const list = data?.[field];
  if (!Array.isArray(list)) return null;
  const bad = list.findIndex((e) =>
    !e || typeof e !== "object" || Array.isArray(e) ||
    requiredKeys.some((k) => {
      const v = (e as Record<string, unknown>)[k];
      return typeof v !== "string" || v === "";
    })
  );
  if (bad !== -1) {
    const problem = requiredKeys.length > 0
      ? `is not an object with a non-empty ${requiredKeys.join(" and ")}`
      : "is not an object";
    logger.warn(
      "Omitting {dataName} for model {modelId}: entry {index} of {field} {problem}",
      {
        dataName,
        modelId,
        index: bad,
        field,
        problem,
        requiredKeys,
      },
    );
    return null;
  }
  return list as T[];
}

function byId(a: { id: string }, b: { id: string }): number {
  return a.id.localeCompare(b.id);
}

/** Copy a control's known fields, without who attested (`attested_by`). */
function snapshotControl(c: PostureControlEntry): PostureControlEntry {
  return {
    id: c.id,
    display_name: c.display_name ?? null,
    section: c.section ?? null,
    setting_name: c.setting_name ?? null,
    status: c.status ?? null,
    rating: c.rating,
    current_value: c.current_value ?? null,
    desired_state: c.desired_state ?? null,
    attestation: c.attestation && typeof c.attestation === "object" &&
        !Array.isArray(c.attestation)
      ? {
        state: c.attestation.state ?? null,
        attested_at: c.attestation.attested_at ?? null,
      }
      : null,
  };
}

/**
 * Sort by name. The model stores `""` when the API omits a name, so a missing
 * or non-string name sorts as `""` instead of throwing.
 */
function byName(a: { name: unknown }, b: { name: unknown }): number {
  const an = typeof a.name === "string" ? a.name : "";
  const bn = typeof b.name === "string" ? b.name : "";
  return an.localeCompare(bn);
}

/**
 * Config snapshot report — aggregates effective settings, roles, groups,
 * organizations, security posture, and directory user count into one JSON artifact, for
 * exporting into a git-tracked config repo.
 */
export const report = {
  name: "@webframp/compliance-config-snapshot",
  description:
    "Aggregate effective settings, roles, groups, organizations, security posture, and directory user count into one git-diffable config snapshot",
  scope: "method" as const,
  labels: ["anthropic", "compliance", "config", "snapshot"],

  execute: async (
    context: MethodReportContext,
  ): Promise<{ markdown: string; json: Record<string, unknown> }> => {
    const modelType = String(context.modelType || "");
    if (!modelType.includes("anthropic/compliance")) {
      return {
        markdown: `*Report skipped: not a compliance model (${modelType})*`,
        json: { skipped: true, reason: "not-compliance-model" },
      };
    }

    const repo = context.dataRepository;
    const [
      settingsData,
      rolesData,
      groupsData,
      orgsData,
      usersData,
      postureData,
    ] = await Promise.all([
      readSpec(
        repo,
        context.modelType,
        context.modelId,
        "effectiveSettings",
        context.logger,
      ),
      readSpec(
        repo,
        context.modelType,
        context.modelId,
        "roles",
        context.logger,
      ),
      readSpec(
        repo,
        context.modelType,
        context.modelId,
        "groups",
        context.logger,
      ),
      readSpec(
        repo,
        context.modelType,
        context.modelId,
        "all",
        context.logger,
      ),
      readSpec(
        repo,
        context.modelType,
        context.modelId,
        "users",
        context.logger,
      ),
      readSpec(
        repo,
        context.modelType,
        context.modelId,
        "securityPosture",
        context.logger,
      ),
    ]);

    const json: Record<string, unknown> = {
      orgId: (settingsData?.orgId ?? rolesData?.orgId ?? groupsData?.orgId ??
        usersData?.orgId ?? postureData?.orgId ?? context.globalArgs?.orgId ??
        null) as
          | string
          | null,
    };

    const fetchedTimestamps: string[] = [];
    const markNoteTimestamp = (data: Record<string, unknown> | null) => {
      if (typeof data?.fetchedAt === "string") {
        fetchedTimestamps.push(data.fetchedAt);
      }
    };

    const { modelId, logger } = context;
    const settingsList = checkedEntries<SettingEntry>(
      settingsData,
      "settings",
      [],
      "effectiveSettings",
      modelId,
      logger,
    );
    const rolesList = checkedEntries<RoleEntry>(
      rolesData,
      "roles",
      [],
      "roles",
      modelId,
      logger,
    );
    const groupsList = checkedEntries<GroupEntry>(
      groupsData,
      "groups",
      [],
      "groups",
      modelId,
      logger,
    );
    const orgsList = checkedEntries<OrganizationEntry>(
      orgsData,
      "organizations",
      [],
      "all",
      modelId,
      logger,
    );
    const controlsList = checkedEntries<PostureControlEntry>(
      postureData,
      "controls",
      ["id", "rating"],
      "securityPosture",
      modelId,
      logger,
    );

    if (settingsData && settingsList) {
      const settings = [...settingsList].sort(byName);
      json.effectiveSettings = { settings };
      markNoteTimestamp(settingsData);
    }

    if (rolesData && rolesList) {
      const roles = [...rolesList].sort(byName);
      json.roles = roles;
      // Sibling flag (not a wrapper) so the array shape stays stable; set only
      // when the read was cut short, so a partial list isn't diffed as deletions.
      if (rolesData.has_more === true) json.rolesTruncated = true;
      markNoteTimestamp(rolesData);
    }

    if (groupsData && groupsList) {
      const groups = [...groupsList].sort(byName);
      json.groups = groups;
      // Sibling flag (not a wrapper) so the array shape stays stable; set only
      // when the read was cut short, so a partial list isn't diffed as deletions.
      if (groupsData.has_more === true) json.groupsTruncated = true;
      markNoteTimestamp(groupsData);
    }

    if (orgsData && orgsList) {
      const organizations = [...orgsList].sort(byName);
      json.organizations = organizations;
      markNoteTimestamp(orgsData);
    }

    // An empty controls array, or one with a bad entry, is omitted, never
    // written as an all-clear posture.
    if (postureData && controlsList && controlsList.length > 0) {
      const controls = controlsList.map(snapshotControl).sort(byId);
      // evaluatedAt is left out: the API evaluates on every request, so it
      // would change on every export without the posture changing.
      json.securityPosture = {
        commentsStatus: typeof postureData.commentsStatus === "string"
          ? postureData.commentsStatus
          : null,
        controls,
      };
      markNoteTimestamp(postureData);
    }

    if (usersData) {
      const count = typeof usersData.count === "number"
        ? usersData.count
        : Array.isArray(usersData.users)
        ? usersData.users.length
        : 0;
      json.directoryUserCount = {
        count,
        asOf: typeof usersData.fetchedAt === "string"
          ? usersData.fetchedAt
          : null,
        // Only present when the directory read was truncated, so a capped
        // count is not mistaken for a real drop in users.
        ...(usersData.has_more === true ? { truncated: true } : {}),
      };
      markNoteTimestamp(usersData);
    }

    json.capturedAt = fetchedTimestamps.length > 0
      ? [...fetchedTimestamps].sort().at(-1)!
      : null;

    const sections: string[] = [];
    sections.push("# Claude Enterprise Config Snapshot");
    sections.push("");
    sections.push(`**Org ID**: ${json.orgId ?? "unknown"}`);
    sections.push(`**Captured At**: ${json.capturedAt ?? "unknown"}`);
    sections.push("");
    if (json.effectiveSettings) {
      const n = (json.effectiveSettings as { settings: unknown[] }).settings
        .length;
      sections.push(`- Effective settings: ${n}`);
    }
    if (json.roles) {
      sections.push(`- Roles: ${(json.roles as unknown[]).length}`);
    }
    if (json.groups) {
      sections.push(`- Groups: ${(json.groups as unknown[]).length}`);
    }
    if (json.organizations) {
      sections.push(
        `- Organizations: ${(json.organizations as unknown[]).length}`,
      );
    }
    if (json.securityPosture) {
      const controls =
        (json.securityPosture as { controls: PostureControlEntry[] }).controls;
      const counts = new Map<string, number>();
      for (const c of controls) {
        counts.set(c.rating, (counts.get(c.rating) ?? 0) + 1);
      }
      const ratings = [
        ...RATING_ORDER.filter((r) => counts.has(r)),
        ...[...counts.keys()].filter((r) => !RATING_ORDER.includes(r)).sort(),
      ];
      sections.push(
        `- Security posture controls: ${controls.length} (${
          ratings.map((r) => `${counts.get(r)} ${r}`).join(", ")
        })`,
      );
      // Anything not passed or descriptive needs attention, including
      // ratings the API adds later.
      const open = controls.filter((c) =>
        c.rating !== "passed" && c.rating !== "descriptive"
      );
      for (const c of open) {
        sections.push(`  - ${c.rating}: ${c.id}`);
      }
    }
    if (json.directoryUserCount) {
      sections.push(
        `- Directory users: ${
          (json.directoryUserCount as { count: number }).count
        }`,
      );
    }

    return { markdown: sections.join("\n"), json };
  },
};
