/**
 * Method classifier — determines the swamp method type for each operation
 * and generates the model source code.
 *
 * Classifies operations as:
 * - list: GET returning a collection
 * - get: GET returning a single item (path ends with {id})
 * - create: POST that creates a resource
 * - update: PUT/PATCH that modifies a resource
 * - delete: DELETE
 * - action: POST that performs an action (not a standard CRUD create)
 */

import type { GroupedOperation, ServiceGroup } from "./service_grouper.ts";
import { pathHasPrefix, sendsWholeBody } from "./service_grouper.ts";
import type { SchemaObject } from "./schema_fetcher.ts";
import {
  schemaToZod,
  type TypeMapperOptions,
  unionStripsVariants,
} from "./type_mapper.ts";
import { ZOD_VERSION } from "../config.ts";
import type { ServiceConfig } from "../config.ts";
import {
  emitsObject,
  isSensitiveArgField,
  isSensitiveResponseField,
  keyPathOf,
  SECRET_ARG_HINT,
  type SensitivePath,
} from "./sensitivity.ts";

/** Type-mapper options for request arguments: mark secrets, hint vault use. */
const ARG_ZOD_OPTIONS: TypeMapperOptions = {
  indent: 2,
  isSensitive: isSensitiveArgField,
  sensitiveHint: SECRET_ARG_HINT,
  keepAcceptedKeys: true,
};

/** Type-mapper options for resource schemas: mark secrets for the vault. */
const RESOURCE_ZOD_OPTIONS: TypeMapperOptions = {
  indent: 2,
  lenient: true,
  isSensitive: isSensitiveResponseField,
};

/**
 * How one method keeps returned secrets out of plaintext storage.
 *
 * Swamp moves a resource field marked `{ sensitive: true }` into a vault, but
 * only along plain object properties of the resource the method writes.
 * Anything else is stripped before the write.
 */
export interface MethodSecretPlan {
  /** Key paths of returned secrets swamp stores in a vault. */
  vaulted: string[][];
  /**
   * Paths deleted from the value before writeResource, relative to that value
   * (for a collection response, the array).
   */
  strip: SensitivePath[];
  /** The response is itself a secret; the body writes `{ value: result }`. */
  wrapRoot: boolean;
  /**
   * The response is itself a secret but the resource schema cannot vault it,
   * so the body writes an empty object instead of the value.
   */
  dropRoot: boolean;
  /** Names of secret inputs the method accepts. */
  inputs: string[];
  /**
   * Arguments marked sensitive whole, each with the secrets it holds; see
   * GroupedOperation.inputSecretArgs.
   */
  inputArgs: Record<string, string[]>;
  /** Secret inputs that sit outside every value in inputArgs. */
  inputsOutside: string[];
}

export interface SecretPlan {
  methods: Map<string, MethodSecretPlan>;
  /**
   * Per resource: top-level fields added to the primary method's schema via
   * `.extend()`, because another method writing the same resource returns a
   * secret the primary's schema does not declare.
   */
  extensions: Map<string, Record<string, SchemaObject>>;
}

/** The resource spec a method writes to (delete methods write none). */
export function resourceNameOf(method: ClassifiedMethod): string {
  return method.type === "list"
    ? method.name.replace(/^list_/, "")
    : method.name.replace(/^(get|create|update|action)_/, "");
}

/**
 * True when a method persists a resource. Deletes never do; a create, update
 * or action whose only success response carries no body (e.g. a 204 with no
 * application/json schema) performs a side-effecting call but has nothing to
 * store, so it writes no resource and declares no resource spec. A get or list
 * always reads a body and always writes.
 */
export function methodWritesResource(method: ClassifiedMethod): boolean {
  if (method.type === "delete") return false;
  // A no-body update or action (e.g. a 204 PATCH/POST) has nothing to persist,
  // so it writes no resource. A create is NOT included: POST creates return the
  // created entity (HTTP 200 with `result`), and an unresolved response schema
  // means the spec was incomplete, not that the body is empty. A create always
  // writes, keeping its id/hash instance-naming fallback.
  if (
    (method.type === "update" || method.type === "action") &&
    !method.operation.hasSuccessResponseBody
  ) {
    return false;
  }
  return true;
}

/**
 * The schema a resource-writing method's response is emitted from. A wrapped
 * secret response becomes `{ value: <secret> }`.
 */
function storedSchemaOf(method: ClassifiedMethod): SchemaObject | undefined {
  const schema = method.operation.responseSchema;
  if (schema && method.operation.responseSecrets?.wrapRoot) {
    return {
      type: "object",
      properties: { value: { ...schema, "x-swamp-sensitive": true } },
    };
  }
  return schema;
}

/** True when a resource's primary schema is a plain ZodObject (has .extend). */
function primaryIsExtendable(primary: ClassifiedMethod): boolean {
  if (primary.type === "list") return true;
  const schema = storedSchemaOf(primary);
  if (!schema) return true;
  return emitsObject(schema) && !schema.nullable;
}

/**
 * Decide, for every method, which returned secrets are vaulted and which are
 * stripped. Shared by the model source, the README and the generated tests so
 * they can never disagree.
 */
export function planSecrets(methods: ClassifiedMethod[]): SecretPlan {
  const plan: SecretPlan = { methods: new Map(), extensions: new Map() };
  const writers = new Map<string, ClassifiedMethod[]>();
  for (const method of methods) {
    plan.methods.set(method.name, {
      vaulted: [],
      strip: [],
      wrapRoot: false,
      dropRoot: false,
      inputs: method.operation.inputSecrets ?? [],
      inputArgs: method.operation.inputSecretArgs ?? {},
      inputsOutside: method.operation.inputSecretsOutsideArgs ??
        method.operation.inputSecrets ?? [],
    });
    if (!methodWritesResource(method)) continue;
    const r = resourceNameOf(method);
    writers.set(r, [...(writers.get(r) ?? []), method]);
  }

  for (const [resource, group] of writers) {
    const primary = group[0];
    const isVaultable = (m: ClassifiedMethod) =>
      m.type !== "list" && !m.operation.isCollection;
    const vaultableOf = (m: ClassifiedMethod) =>
      isVaultable(m) ? m.operation.responseSecrets?.vaultable ?? [] : [];

    // Fields the resource schema declares sensitive: the primary's own, plus
    // any another writer needs and the primary's schema can be extended with.
    const effective = new Set(vaultableOf(primary).map((p) => p.join(".")));
    const extensions: Record<string, SchemaObject> = {};
    if (primaryIsExtendable(primary)) {
      for (const writer of group.slice(1)) {
        const stored = storedSchemaOf(writer);
        for (const path of vaultableOf(writer)) {
          if (effective.has(path.join("."))) continue;
          const top = path[0];
          if (top in extensions) continue;
          const prop = stored?.properties?.[top];
          if (!prop) continue;
          extensions[top] = prop;
          for (const p of vaultableOf(writer)) {
            if (p[0] === top) effective.add(p.join("."));
          }
        }
      }
    }
    if (Object.keys(extensions).length > 0) {
      plan.extensions.set(resource, extensions);
    }

    for (const writer of group) {
      const secrets = writer.operation.responseSecrets;
      const entry = plan.methods.get(writer.name)!;
      const collection = writer.operation.isCollection;
      const prefix: SensitivePath = collection ? [{ each: true }] : [];
      const vaulted = vaultableOf(writer).filter((p) =>
        effective.has(p.join("."))
      );
      const vaultedKeys = new Set(vaulted.map((p) => p.join(".")));
      entry.vaulted = vaulted;
      entry.wrapRoot = Boolean(secrets?.wrapRoot) && vaultedKeys.has("value");
      entry.dropRoot = Boolean(secrets?.wrapRoot) && !entry.wrapRoot;

      const strip: SensitivePath[] = [];
      const seen = new Set<string>();
      const add = (path: SensitivePath) => {
        const full = [...prefix, ...path];
        const key = JSON.stringify(full);
        if (seen.has(key)) return;
        seen.add(key);
        strip.push(full);
      };
      for (const leaf of secrets?.leaves ?? []) {
        const keys = keyPathOf(leaf);
        if (!keys || !vaultedKeys.has(keys.join(".")) || collection) add(leaf);
      }
      // A name-flagged field the resource schema cannot vault is stripped too.
      for (const path of vaultableOf(writer)) {
        if (!vaultedKeys.has(path.join("."))) {
          add(path.map((k) => ({ k })));
        }
      }
      entry.strip = strip;
    }
  }
  return plan;
}

export type MethodType =
  | "list"
  | "get"
  | "create"
  | "update"
  | "delete"
  | "action";

export interface ClassifiedMethod {
  /** swamp method name (e.g., list_buckets, get_bucket, create_bucket) */
  name: string;
  /** The classification */
  type: MethodType;
  /** Description for the method */
  description: string;
  /** The original operation */
  operation: GroupedOperation;
}

/**
 * Classify an operation into a swamp method type.
 */
export function classifyOperation(op: GroupedOperation): MethodType {
  const { httpMethod, path, isCollection } = op;

  switch (httpMethod) {
    case "get":
      if (isCollection) return "list";
      return "get";
    case "post": {
      // Heuristic: if path ends without {id} param and has a request body
      // with properties matching a resource shape, it's a create.
      // Otherwise it's an action.
      const lastSegment = path.split("/").pop() ?? "";
      if (lastSegment.startsWith("{")) return "action";
      if (op.requestBody?.properties) return "create";
      return "action";
    }
    case "put":
    case "patch":
      return "update";
    case "delete":
      return "delete";
    default:
      return "action";
  }
}

/**
 * Generate a method name from the operation.
 * Uses the operationId if available, otherwise constructs from path + method.
 */
export function generateMethodName(
  op: GroupedOperation,
  type: MethodType,
): string {
  // Try to extract a clean name from operationId
  if (op.operationId) {
    // CF operationIds are like "r2-list-buckets" or "workers-kv-list-namespaces"
    // Remove the service prefix: everything up to and including the first verb
    let name = op.operationId.replace(/-/g, "_");

    // Strip known service prefixes (e.g., "r2_", "workers_kv_", "d1_")
    // Strategy: remove everything before the first recognized verb
    const verbPrefixes = [
      "list",
      "get",
      "create",
      "update",
      "delete",
      "put",
      "patch",
    ];
    for (const verb of verbPrefixes) {
      const idx = name.indexOf(`${verb}_`);
      if (idx > 0) {
        name = name.slice(idx);
        break;
      }
      // Also check if name ends with or equals the verb (no trailing resource)
      if (name.endsWith(`_${verb}`) || name === verb) {
        name = name.slice(name.lastIndexOf(`_${verb}`) + 1);
        break;
      }
    }

    // If no verb was found in the name, prefix with the type
    const hasVerb = verbPrefixes.some((v) => name.startsWith(v));
    if (!hasVerb && type !== "action") {
      name = `${type}_${name}`;
    }

    return sanitizeMethodName(name);
  }

  // Fallback: construct from path
  const segments = op.path.split("/").filter((s) => s && !s.startsWith("{"));
  const lastSegments = segments.slice(-2);
  const resource = lastSegments.join("_");
  return sanitizeMethodName(`${type}_${resource}`);
}

/** Sanitize a method name to valid TypeScript identifier */
function sanitizeMethodName(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}

/**
 * Classify all operations in a service group into methods.
 *
 * Names are assigned in two passes, so no operation is silently dropped:
 *
 * 1. Every operation tries its {@link generateMethodName} name, first come
 *    first served. Primary operations go before those under the service's
 *    `variantPathPrefixes`, and otherwise keep spec order, so for a given spec
 *    every name that pass 1 assigned before keeps its operation.
 * 2. Each operation that lost its name in pass 1 is named after its full
 *    operationId, which the OpenAPI spec keeps unique, or, without one, after
 *    its HTTP method and path.
 *
 * A name still taken after pass 2 throws: generating would otherwise drop an
 * endpoint without a word.
 *
 * A changed spec can still hand a name to another operation, for example when
 * the operation that held it is removed. main.ts refuses that through
 * endpoint_guard.ts, which compares each name's endpoint with the model on
 * disk.
 *
 * A variant operation's description ends in the service's `variantLabel`.
 */
export function classifyServiceMethods(
  group: ServiceGroup,
): ClassifiedMethod[] {
  const variantPrefixes = group.config.variantPathPrefixes ?? [];
  const isVariant = (op: GroupedOperation) =>
    variantPrefixes.some((prefix) => pathHasPrefix(op.path, prefix));
  const ordered = [
    ...group.operations.filter((op) => !isVariant(op)),
    ...group.operations.filter(isVariant),
  ];

  const taken = new Map<string, GroupedOperation>();
  const named: { op: GroupedOperation; type: MethodType; name?: string }[] = [];

  // Pass 1: the generated name, first come first served.
  for (const op of ordered) {
    const type = classifyOperation(op);
    const name = generateMethodName(op, type);
    if (taken.has(name)) {
      named.push({ op, type });
    } else {
      taken.set(name, op);
      named.push({ op, type, name });
    }
  }

  // Pass 2: operations whose name was taken get one from their identity.
  for (const entry of named) {
    if (entry.name !== undefined) continue;
    const { op } = entry;
    const name = op.operationId
      ? sanitizeMethodName(op.operationId)
      : sanitizeMethodName(`${op.httpMethod}_${op.path}`);
    const holder = taken.get(name);
    if (holder) {
      throw new Error(
        `${group.config.name}: cannot name ${op.httpMethod.toUpperCase()} ` +
          `${op.path}; "${name}" already names ` +
          `${holder.httpMethod.toUpperCase()} ${holder.path}`,
      );
    }
    taken.set(name, op);
    entry.name = name;
  }

  const label = group.config.variantLabel ?? "variant";
  return named.map(({ op, type, name }) => {
    const description = op.summary || op.description || `${type} operation`;
    return {
      name: name!,
      type,
      description: isVariant(op) ? `${description} (${label})` : description,
      operation: op,
    };
  });
}

/**
 * Generate the complete model TypeScript source file for a service.
 */
export function generateModelSource(
  group: ServiceGroup,
  methods: ClassifiedMethod[],
  version: string,
  upgradesBlock = "  upgrades: [],",
): string {
  const { config } = group;
  const modelType = `@webframp/cloudflare/${config.name}`;

  const lines: string[] = [];

  // Header
  lines.push(`/**`);
  lines.push(` * ${config.description}`);
  lines.push(` *`);
  lines.push(
    ` * Auto-generated by scripts/cloudflare-codegen — do not edit manually.`,
  );
  lines.push(` *`);
  lines.push(` * @module`);
  lines.push(` */`);
  lines.push(
    `// SPDX-License-Identifier: Apache-2.0`,
  );
  lines.push(``);
  lines.push(`import { z } from "npm:zod@${ZOD_VERSION}";`);

  // Only import the API helpers that are actually used
  const usesCfApi = methods.some((m) => m.type !== "list");
  const usesCfApiPaginated = methods.some((m) =>
    m.type === "list" && !m.operation.usesCursorPagination
  );
  const usesCfApiPaginatedCursor = methods.some((m) =>
    m.type === "list" && m.operation.usesCursorPagination
  );
  const apiImports: string[] = [];
  if (usesCfApi) apiImports.push("cfApi");
  if (usesCfApiPaginated) apiImports.push("cfApiPaginated");
  if (usesCfApiPaginatedCursor) apiImports.push("cfApiPaginatedCursor");
  // sanitizeInstanceName is emitted only by bodies that build an instance name
  // from an API-influenced value: every `create`, and any `get`/`update`
  // targeting a resource by a path id. `list` ("main") and `action` ("<resource>-current")
  // use constant instance names and never call it. Import it only when a body
  // actually references it, or deno lint fails with no-unused-vars.
  const usesSanitize = methods.some(methodEmitsSanitize);
  if (usesSanitize) apiImports.push("sanitizeInstanceName");
  if (methods.some((m) => methodEmitsShortHash(m, group.config))) {
    apiImports.push("shortHash");
  }
  const plan = planSecrets(methods);
  const usesStrip = [...plan.methods.values()].some((p) => p.strip.length > 0);
  if (usesStrip) apiImports.push("stripSensitive");
  if (apiImports.length > 0) {
    lines.push(
      `import { ${apiImports.join(", ")} } from "./_lib/api.ts";`,
    );
  }
  lines.push(``);
  // EXTENSION_NAME is referenced by list method bodies (collectedBy metadata).
  // Only emit it when a list method exists, or it would be an unused const.
  const hasListMethod = methods.some((m) => m.type === "list");
  if (hasListMethod) {
    lines.push(`const EXTENSION_NAME = "${modelType}";`);
    lines.push(``);
  }

  // Schemas section
  lines.push(
    `// =============================================================================`,
  );
  lines.push(`// Schemas`);
  lines.push(
    `// =============================================================================`,
  );
  lines.push(``);

  // GlobalArgs
  lines.push(generateGlobalArgsSchema(config));
  lines.push(``);

  // Generate response schemas for each unique response shape
  const schemaNames = generateResponseSchemas(methods, lines, plan);

  // Model definition
  lines.push(
    `// =============================================================================`,
  );
  lines.push(`// Model Definition`);
  lines.push(
    `// =============================================================================`,
  );
  lines.push(``);
  lines.push(`/** ${config.description} */`);
  lines.push(`export const model = {`);
  lines.push(`  type: "${modelType}",`);
  lines.push(`  version: "${version}",`);
  lines.push(`  globalArguments: GlobalArgsSchema,`);
  lines.push(``);
  lines.push(upgradesBlock);
  lines.push(``);

  // Resources
  lines.push(`  resources: {`);
  const seenResources = new Set<string>();
  for (const method of methods) {
    if (!methodWritesResource(method)) continue;
    const resourceName = method.type === "list"
      ? method.name.replace(/^list_/, "")
      : method.name.replace(/^(get|create|update|action)_/, "");
    if (seenResources.has(resourceName)) continue;
    seenResources.add(resourceName);
    lines.push(
      `    "${resourceName}": {`,
    );
    lines.push(`      description: "${escapeStr(method.description)}",`);
    lines.push(
      `      schema: ${schemaNames.get(method.name) ?? "z.object({})"},`,
    );
    lines.push(`      lifetime: "infinite" as const,`);
    lines.push(
      `      garbageCollection: ${method.type === "list" ? 10 : 20},`,
    );
    lines.push(`    },`);
  }
  lines.push(`  },`);
  lines.push(``);

  // Methods
  lines.push(`  methods: {`);
  for (const method of methods) {
    lines.push(
      generateMethod(
        method,
        config,
        schemaNames,
        plan.methods.get(method.name),
      ),
    );
  }
  lines.push(`  },`);
  lines.push(`};`);
  lines.push(``);

  return lines.join("\n");
}

/**
 * Describe text for the apiToken global argument. Leads with the vault; the
 * environment-variable fallback is named only as a discouraged fallback.
 */
export const API_TOKEN_DESCRIPTION =
  'Cloudflare API token. Wire it with ${{ vault.get("cloudflare", "API_TOKEN") }}; never pass the literal token. The CLOUDFLARE_API_TOKEN environment variable is read as a fallback, but it is not redacted and is not recommended.';

/** Generate GlobalArgsSchema based on service scope */
function generateGlobalArgsSchema(config: ServiceConfig): string {
  const lines = [`const GlobalArgsSchema = z.object({`];
  lines.push(
    `  apiToken: z.string().meta({ sensitive: true }).describe(${
      JSON.stringify(API_TOKEN_DESCRIPTION)
    }).optional(),`,
  );

  if (config.scope === "account") {
    lines.push(
      `  accountId: z.string().describe("Cloudflare account ID"),`,
    );
  } else if (config.scope === "zone") {
    lines.push(
      `  zoneId: z.string().describe("Cloudflare zone ID"),`,
    );
  }

  lines.push(`});`);
  return lines.join("\n");
}

/** Generate Zod schemas for all unique response shapes */
function generateResponseSchemas(
  methods: ClassifiedMethod[],
  lines: string[],
  plan: SecretPlan,
): Map<string, string> {
  const schemaNames = new Map<string, string>();

  // First pass: determine which methods will actually produce resources
  // (dedup by resource name, matching the resources section logic)
  const seenResources = new Set<string>();
  const methodsWithResources: ClassifiedMethod[] = [];

  for (const method of methods) {
    if (!methodWritesResource(method)) continue;
    const resourceName = resourceNameOf(method);
    if (!seenResources.has(resourceName)) {
      seenResources.add(resourceName);
      methodsWithResources.push(method);
    }
  }

  for (const method of methodsWithResources) {
    const schema = storedSchemaOf(method);
    if (!schema) {
      schemaNames.set(method.name, "z.object({})");
      continue;
    }

    const varName = toPascalCase(method.name) + "Schema";
    schemaNames.set(method.name, varName);

    if (method.type === "list") {
      // For list methods, generate both item schema and list wrapper. Item
      // fields are not marked sensitive: swamp never looks inside the items
      // array, so list secrets are stripped by the method body instead.
      const itemVarName = toPascalCase(method.name.replace(/^list_/, "")) +
        "ItemSchema";
      const itemZod = withPassthrough(
        schemaToZod(schema, { indent: 2, lenient: true }, 1),
      );
      lines.push(`const ${itemVarName} = ${itemZod};`);
      lines.push(``);
      lines.push(`const ${varName} = z.object({`);
      lines.push(`  items: z.array(${itemVarName}),`);
      lines.push(`  truncated: z.boolean(),`);
      lines.push(`  fetchedAt: z.string(),`);
      lines.push(
        `  durationMs: z.number().optional().describe(`,
      );
      lines.push(`    "Method execution duration in milliseconds",`);
      lines.push(`  ),`);
      lines.push(
        `  collectedBy: z.string().optional().describe(`,
      );
      lines.push(`    "Extension that collected this data",`);
      lines.push(`  ),`);
      lines.push(`});`);
    } else {
      // A collection response written whole (an array) cannot be vaulted
      // either; leave its fields unmarked like a list item's.
      const opts = method.operation.isCollection
        ? { indent: 2, lenient: true }
        : RESOURCE_ZOD_OPTIONS;
      const zodStr = withPassthrough(schemaToZod(schema, opts, 1));
      lines.push(`const ${varName} = ${zodStr};`);
    }
    lines.push(``);
  }

  // A resource another method also writes may need fields the primary's
  // schema lacks, so the secret that method returns is declared and vaulted.
  for (const method of methodsWithResources) {
    const extensions = plan.extensions.get(resourceNameOf(method));
    if (!extensions) continue;
    const extra = schemaToZod(
      { type: "object", properties: extensions },
      RESOURCE_ZOD_OPTIONS,
      1,
    );
    const base = schemaNames.get(method.name) ?? "z.object({})";
    schemaNames.set(method.name, `${base}.extend(${extra}.shape)`);
  }

  // For methods that share a resource name but aren't the "primary" one,
  // map them to the same schema variable
  for (const method of methods) {
    if (!methodWritesResource(method)) continue;
    if (schemaNames.has(method.name)) continue;
    const resourceName = resourceNameOf(method);
    // Find the primary method for this resource
    const primary = methodsWithResources.find((m) =>
      resourceNameOf(m) === resourceName
    );
    if (primary) {
      schemaNames.set(
        method.name,
        schemaNames.get(primary.name) ?? "z.object({})",
      );
    } else {
      schemaNames.set(method.name, "z.object({})");
    }
  }

  return schemaNames;
}

/** Generate a single method definition */
function generateMethod(
  method: ClassifiedMethod,
  config: ServiceConfig,
  _schemaNames: Map<string, string>,
  secretPlan?: MethodSecretPlan,
): string {
  const { operation } = method;
  const lines: string[] = [];
  const indent = "    ";

  lines.push(`${indent}${method.name}: {`);
  lines.push(
    `${indent}  description: "${escapeStr(method.description)}",`,
  );

  // Arguments schema
  lines.push(`${indent}  arguments: ${generateArgsSchema(operation)},`);

  // Execute function. The body is generated first so the parameter name can be
  // derived from whether the body actually references `args`, rather than
  // predicted ahead of time by methodUsesArgs(). Prediction and reality can
  // disagree — a path template placeholder the spec never declares still
  // produces an `args.<name>` reference — and when they do, the generated method
  // does not compile. Deriving it removes the whole class of mismatch.
  const bodyLines = generateExecuteBody(method, config, indent, secretPlan);
  const argsParam = bodyReferencesArgs(bodyLines) ? "args" : "_args";
  lines.push(
    `${indent}  execute: async (${argsParam}: Record<string, unknown>, context: { globalArgs: Record<string, string>; writeResource: (spec: string, instance: string, data: unknown) => Promise<{ name: string }>; logger: { info: (msg: string, props: Record<string, unknown>) => void } }) => {`,
  );
  lines.push(...bodyLines);

  lines.push(`${indent}  },`);
  lines.push(`${indent}},`);

  return lines.join("\n");
}

/**
 * True when generated body text references the `args` parameter.
 *
 * Comments are stripped first: a comment mentioning `args` says nothing about
 * whether the code uses it, and naming the parameter `args` on that basis would
 * produce a misleading signature.
 *
 * Word-boundary matched so `_args`, `argsSchema`, `context.globalArgs`, or a
 * field literally named `myargs` do not count as uses.
 *
 * Exported for direct unit testing.
 */
export function bodyReferencesArgs(bodyLines: string[]): boolean {
  const code = bodyLines
    .join("\n")
    // Line comments only. Block comments are not emitted into method bodies by
    // any generator path, and stripping them naively would corrupt string
    // literals containing "/*".
    .replace(/\/\/[^\n]*/g, "");
  return /(^|[^.\w])args\b/.test(code);
}

/** Generate the statements inside a method's execute function */
function generateExecuteBody(
  method: ClassifiedMethod,
  config: ServiceConfig,
  indent: string,
  secretPlan?: MethodSecretPlan,
): string[] {
  const { operation, type } = method;
  const lines: string[] = [];

  const scopeId = config.scope === "account" ? "accountId" : "zoneId";

  // Build the API path with parameter substitution
  const apiPath = buildApiPath(operation.path, config.scope);

  // Only destructure the scope var if the path actually uses it
  const scopeParam = config.scope === "account" ? "account_id" : "zone_id";
  const pathUsesScopeVar = operation.path.includes(`{${scopeParam}}`);
  if (pathUsesScopeVar) {
    lines.push(
      `${indent}    const { apiToken, ${scopeId} } = context.globalArgs;`,
    );
  } else {
    lines.push(
      `${indent}    const { apiToken } = context.globalArgs;`,
    );
  }

  if (type === "list") {
    lines.push(generateListBody(method, apiPath, indent, secretPlan));
  } else if (type === "get") {
    lines.push(generateGetBody(method, apiPath, indent, secretPlan));
  } else if (!methodWritesResource(method) && type !== "delete") {
    // A create/update/action whose success response carries no body (a 204 or
    // a 2xx with no JSON schema) issues the call for its side effect and
    // persists nothing — storing an empty {} under a constant instance name
    // would be a data bug.
    lines.push(generateNoContentBody(method, apiPath, indent));
  } else if (type === "create") {
    lines.push(
      generateCreateBody(method, config, apiPath, indent, secretPlan),
    );
  } else if (type === "update") {
    lines.push(generateUpdateBody(method, apiPath, indent, secretPlan));
  } else if (type === "delete") {
    lines.push(generateDeleteBody(method, apiPath, indent));
  } else {
    lines.push(generateActionBody(method, apiPath, indent, secretPlan));
  }

  return lines;
}

/**
 * True when a method's arguments keep keys they do not declare, which swamp
 * cannot redact: read from the arguments schema the method is generated
 * with, so it matches what is actually sent. A body redacted whole does not
 * count.
 */
export function argumentsKeepUndeclaredKeys(op: GroupedOperation): boolean {
  if (op.requestBody?.["x-swamp-sensitive"]) return false;
  return /\.passthrough\(\)|z\.record\(/.test(generateArgsSchema(op));
}

/** Generate the arguments schema for a method */
function generateArgsSchema(op: GroupedOperation): string {
  const fields: string[] = [];
  const seenFields = new Set<string>();

  // Path params (minus scope)
  for (const p of op.pathParams) {
    const fieldName = sanitizeFieldName(p.name);
    if (seenFields.has(fieldName)) continue;
    seenFields.add(fieldName);
    const desc = p.description
      ? `.describe("${escapeStr(p.description)}")`
      : "";
    fields.push(`  ${fieldName}: z.string()${desc},`);
  }

  // Query params (for list/get methods)
  for (const p of op.queryParams) {
    const fieldName = sanitizeFieldName(p.name);
    if (seenFields.has(fieldName)) continue;
    seenFields.add(fieldName);
    const desc = p.description
      ? `.describe("${escapeStr(p.description)}")`
      : "";
    let zodType = "z.string()";
    if (p.schema?.type === "integer" || p.schema?.type === "number") {
      zodType = "z.number()";
    } else if (p.schema?.type === "boolean") {
      zodType = "z.boolean()";
    } else if (p.schema?.enum) {
      const vals = (p.schema.enum as string[]).map((v) =>
        `"${escapeStr(String(v))}"`
      );
      zodType = `z.enum([${vals.join(", ")}])`;
    }
    const secret = isSensitiveArgField(p.name, p.schema ?? {});
    fields.push(
      `  ${fieldName}: ${zodType}.optional()${
        secret ? secretDescribe(p.description) : desc
      },`,
    );
  }

  // Request body fields (for create/update).
  //
  // Order matters: a discriminated-union body (oneOf) sometimes carries a
  // sibling top-level `properties` entry that is just the discriminator field
  // (e.g. `kind`), already duplicated inside every oneOf variant. Checking
  // `properties` first would surface only that discriminator and silently
  // drop the variant-specific fields the body generators (which check oneOf
  // before properties) actually need — the args schema and the body builder
  // must agree on which shape they're using. So array and oneOf are checked
  // ahead of a bare `properties` object here, matching generateCreateBody /
  // generateUpdateBody / generateActionBody.
  if (op.requestBody?.type === "array" && op.requestBody.items) {
    // Bare-array request body (e.g., PUT /schedules expects an array of cron
    // objects). Expose as a required `items` argument containing the array.
    const itemZod = schemaToZod(op.requestBody.items, ARG_ZOD_OPTIONS, 2);
    const desc = op.requestBody.description
      ? `.describe("${escapeStr(truncateStr(op.requestBody.description))}")`
      : "";
    if (!seenFields.has("items")) {
      seenFields.add("items");
      fields.push(`  items: z.array(${itemZod})${desc},`);
    }
  } else if (op.requestBody?.oneOf) {
    // Discriminated union request body (e.g., workers_secret with oneOf variants).
    // Expose the union as a required `body` argument using z.union.
    // z.union keeps the first variant that parses, strips the keys it does
    // not declare and fills in its defaults. Where an earlier variant accepts
    // a later one's input, every object of every variant, at any depth, keeps
    // the keys it is given and adds no defaults.
    const variantOpts = unionStripsVariants(op.requestBody.oneOf)
      ? { ...ARG_ZOD_OPTIONS, openObjects: true }
      : ARG_ZOD_OPTIONS;
    const variantZods = op.requestBody.oneOf.map((variant) =>
      schemaToZod(variant, variantOpts, 2)
    );
    const desc = op.requestBody.description
      ? `.describe("${escapeStr(truncateStr(op.requestBody.description))}")`
      : "";
    if (!seenFields.has("body")) {
      seenFields.add("body");
      if (variantZods.length === 1) {
        fields.push(`  body: ${variantZods[0]}${desc},`);
      } else {
        fields.push(
          `  body: z.union([${variantZods.join(", ")}])${desc},`,
        );
      }
    }
  } else if (sendsWholeBody(op.requestBody)) {
    // A free-form object or map body: its keys are the caller's to choose.
    // Optional unless the spec requires a body, as it was when no argument
    // could carry it; the field names it requires are checked by hand, since
    // it declares no fields to make required.
    const reqBody = op.requestBody!;
    let zod = schemaToZod(reqBody, ARG_ZOD_OPTIONS, 2);
    const needs = Object.keys(reqBody.properties ?? {}).length > 0
      ? []
      : reqBody.required ?? [];
    if (needs.length > 0) {
      zod += `.refine((b) =>
      typeof b === "object" && b !== null &&
      ${JSON.stringify(needs)}.every((k) => k in b), {
      message: "body requires ${needs.map(escapeStr).join(", ")}",
    })`;
    }
    if (!op.requestBodyRequired) zod += ".optional()";
    const desc = reqBody["x-swamp-sensitive"]
      ? secretDescribe(reqBody.description)
      : reqBody.description
      ? `.describe("${escapeStr(truncateStr(reqBody.description))}")`
      : "";
    if (!seenFields.has("body")) {
      seenFields.add("body");
      fields.push(`  body: ${zod}${desc},`);
    }
  } else if (op.requestBody?.properties) {
    const required = new Set(op.requestBody.required ?? []);
    for (const [name, prop] of Object.entries(op.requestBody.properties)) {
      // A server-assigned id is not the caller's to send. One the caller
      // chooses (a gateway's or a variant's name) is declared like any other
      // field; a path parameter of the same name already took its place.
      if (name === "id" && prop.readOnly) continue;
      const fieldName = sanitizeFieldName(name);
      if (seenFields.has(fieldName)) continue;
      seenFields.add(fieldName);
      const fieldZod = schemaToZod(prop, ARG_ZOD_OPTIONS, 2);
      const optSuffix = required.has(name) ? "" : ".optional()";
      const desc = isSensitiveArgField(name, prop)
        ? secretDescribe(prop.description)
        : prop.description
        ? `.describe("${escapeStr(truncateStr(prop.description))}")`
        : "";
      fields.push(
        `  ${fieldName}: ${fieldZod}${optSuffix}${desc},`,
      );
    }
  }

  // A body that declares fields and also accepts others (`properties` with
  // `additionalProperties`) is built from every argument but the path and
  // query ones, so the extra keys must survive parsing to reach it.
  const open = !sendsWholeBody(op.requestBody) &&
      op.requestBody?.type !== "array" && op.requestBody?.properties &&
      op.requestBody.additionalProperties
    ? ".passthrough()"
    : "";

  if (fields.length === 0) {
    return `z.object({})${open}`;
  }

  return `z.object({\n${fields.join("\n")}\n    })${open}`;
}

/**
 * `.describe(...)` plus `.meta({ sensitive: true })` for a secret argument:
 * swamp redacts the value, and the description tells the caller to pass a
 * vault reference.
 */
function secretDescribe(description: string | undefined): string {
  const text = description
    ? `${truncateStr(description)} ${SECRET_ARG_HINT}`
    : SECRET_ARG_HINT;
  return `.describe("${escapeStr(text)}").meta({ sensitive: true })`;
}

/**
 * The value a method body hands to writeResource, after keeping returned
 * secrets out of it per the method's secret plan.
 *
 * Returns `setup` (statement lines, each ending in a newline, or "") and `ref`
 * (the expression to write). With nothing to strip or wrap, `ref` is `source`
 * and the generated body is unchanged.
 */
function storedValue(
  plan: MethodSecretPlan | undefined,
  source: string,
  indent: string,
  name = "stored",
): { setup: string; ref: string } {
  if (plan?.wrapRoot) {
    return {
      setup:
        `${indent}    // The response is itself a secret. Wrapping it lets swamp move it\n` +
        `${indent}    // into a vault; the resource keeps only a vault reference.\n` +
        `${indent}    const ${name} = { value: ${source} };\n`,
      ref: name,
    };
  }
  if (plan?.dropRoot) {
    return {
      setup:
        `${indent}    // The response is itself a secret this resource cannot vault, so\n` +
        `${indent}    // it is not stored.\n` +
        `${indent}    const ${name} = {};\n`,
      ref: name,
    };
  }
  if (plan && plan.strip.length > 0) {
    return {
      setup:
        `${indent}    // Secrets swamp cannot move into a vault (inside lists, maps or\n` +
        `${indent}    // unions) are removed before the resource is written.\n` +
        `${indent}    const ${name} = stripSensitive(${source}, ${
          JSON.stringify(plan.strip)
        });\n`,
      ref: name,
    };
  }
  return { setup: "", ref: source };
}

/** Generate list method body */
function generateListBody(
  method: ClassifiedMethod,
  apiPath: string,
  indent: string,
  secretPlan?: MethodSecretPlan,
): string {
  const resourceName = method.name.replace(/^list_/, "");
  const { setup: listStrip, ref: listItems } = storedValue(
    secretPlan,
    "results",
    indent,
    "storedItems",
  );
  const pathParamNames = method.operation.pathParams
    .map((p) => sanitizeFieldName(p.name));

  // Cursor-based endpoints: follow result_info.cursor across pages so the
  // caller sees the full result set (or an honest truncated: true) instead
  // of only page one. A caller-supplied cursor flows through as the
  // starting point (cfApiPaginatedCursor reads it off params.cursor) so
  // resuming from a prior truncated result still works.
  if (method.operation.usesCursorPagination) {
    const excludeNames = [...pathParamNames];
    return `${indent}    const startMs = Date.now();
${indent}    const params: Record<string, string> = {};
${indent}    const excludeKeys = new Set(${JSON.stringify(excludeNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (v !== undefined && !excludeKeys.has(k)) params[k] = String(v);
${indent}    }
${indent}
${indent}    const { results, truncated } = await cfApiPaginatedCursor<Record<string, unknown>>(
${indent}      apiToken,
${indent}      \`${apiPath}\`,
${indent}      params,
${indent}    );
${indent}
${indent}    if (truncated) {
${indent}      context.logger.info("WARNING: results truncated at {count} (pagination cap)", { count: results.length });
${indent}    }
${indent}
${listStrip}${indent}    const handle = await context.writeResource("${resourceName}", "main", {
${indent}      items: ${listItems},
${indent}      truncated,
${indent}      fetchedAt: new Date().toISOString(),
${indent}      durationMs: Date.now() - startMs,
${indent}      collectedBy: EXTENSION_NAME,
${indent}    });
${indent}
${indent}    context.logger.info("Found {count} ${resourceName}", { count: results.length });
${indent}    return { dataHandles: [handle] };`;
  }

  // Page-based: use cfApiPaginated, exclude path params and pagination params
  const excludeNames = [...pathParamNames, "page", "per_page"];

  return `${indent}    const startMs = Date.now();
${indent}    const params: Record<string, string> = {};
${indent}    const excludeKeys = new Set(${JSON.stringify(excludeNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (v !== undefined && !excludeKeys.has(k)) params[k] = String(v);
${indent}    }
${indent}
${indent}    const { results, truncated } = await cfApiPaginated<Record<string, unknown>>(
${indent}      apiToken,
${indent}      \`${apiPath}\`,
${indent}      params,
${indent}    );
${indent}
${indent}    if (truncated) {
${indent}      context.logger.info("WARNING: results truncated at {count} (pagination cap)", { count: results.length });
${indent}    }
${indent}
${listStrip}${indent}    const handle = await context.writeResource("${resourceName}", "main", {
${indent}      items: ${listItems},
${indent}      truncated,
${indent}      fetchedAt: new Date().toISOString(),
${indent}      durationMs: Date.now() - startMs,
${indent}      collectedBy: EXTENSION_NAME,
${indent}    });
${indent}
${indent}    context.logger.info("Found {count} ${resourceName}", { count: results.length });
${indent}    return { dataHandles: [handle] };`;
}

/**
 * Whether a get method forwards query parameters, and so derives a suffix for
 * its instance name from them.
 */
function getForwardsQuery(method: ClassifiedMethod): boolean {
  return method.type === "get" && method.operation.queryParams.length > 0;
}

/** Generate get method body */
function generateGetBody(
  method: ClassifiedMethod,
  apiPath: string,
  indent: string,
  secretPlan?: MethodSecretPlan,
): string {
  const resourceName = method.name.replace(/^get_/, "");
  const specName = resourceNameOf(method);
  const stored = storedValue(secretPlan, "result", indent);
  const idParam = method.operation.pathParams[
    method.operation.pathParams.length - 1
  ];

  // Query parameters are forwarded to the API, and a call that supplies any
  // gets its own instance: two calls that differ only in a filter must not
  // share (and so overwrite) one stored result.
  const forwardsQuery = getForwardsQuery(method);
  const queryNames = Object.fromEntries(
    method.operation.queryParams.map((
      p,
    ) => [sanitizeFieldName(p.name), p.name]),
  );
  const queryBuild = forwardsQuery
    ? `${indent}    const queryNames: Record<string, string> = ${
      JSON.stringify(queryNames)
    };
${indent}    const queryParts: string[] = [];
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (v !== undefined && k in queryNames) queryParts.push(\`\${encodeURIComponent(queryNames[k])}=\${encodeURIComponent(String(v))}\`);
${indent}    }
${indent}    queryParts.sort();
${indent}    const qs = queryParts.length > 0 ? \`?\${queryParts.join("&")}\` : "";
${indent}    const querySuffix = qs ? \`-\${await shortHash(qs)}\` : "";
${indent}
`
    : "";
  const pathSuffix = forwardsQuery ? "${qs}" : "";
  const instanceExpr = idParam
    ? forwardsQuery
      ? `sanitizeInstanceName(\`\${String(args.${
        sanitizeFieldName(idParam.name)
      })}\${querySuffix}\`)`
      : `sanitizeInstanceName(String(args.${sanitizeFieldName(idParam.name)}))`
    : forwardsQuery
    ? `\`${resourceName}-current\${querySuffix}\``
    : `"${resourceName}-current"`;

  return `${queryBuild}${indent}    const result = await cfApi<Record<string, unknown>>(
${indent}      apiToken,
${indent}      "GET",
${indent}      \`${apiPath}${pathSuffix}\`,
${indent}    );
${indent}
${stored.setup}${indent}    const handle = await context.writeResource("${specName}", ${instanceExpr}, ${stored.ref});
${indent}    context.logger.info("Fetched ${resourceName}", {});
${indent}    return { dataHandles: [handle] };`;
}

/**
 * Response fields that identify a created resource, in the order they are
 * tried. `id` is tried on every object response, declared or not; the others
 * only when the response schema declares them (a Turnstile widget is keyed by
 * its `sitekey`).
 */
const CREATED_ID_FIELDS = ["id", "sitekey", "uuid", "uid", "tag"];

/** The id-like response fields a create body reads, in order. */
export function createdIdFields(method: ClassifiedMethod): string[] {
  const schema = method.operation.responseSchema;
  // A secret response written as `{ value }` (or not at all) is no record.
  if (
    method.operation.responseSecrets?.wrapRoot ||
    (schema && !emitsObject(schema))
  ) {
    return [];
  }
  const declared = new Set(Object.keys(schema?.properties ?? {}));
  return CREATED_ID_FIELDS.filter((f) => f === "id" || declared.has(f));
}

/**
 * Path parameters that scope a create call, excluding the service's own
 * account/zone scope (a global argument shared by every call).
 */
function scopingPathParams(
  method: ClassifiedMethod,
  config: ServiceConfig,
): string[] {
  const scopeParam = config.scope === "account" ? "account_id" : "zone_id";
  return method.operation.pathParams
    .map((p) => p.name)
    .filter((n) => n !== scopeParam)
    .map(sanitizeFieldName);
}

/**
 * How a create body names the instance it writes. Two creates must not share
 * an instance (the second would overwrite the first, and its vaulted secret
 * with it), and the same create must land on the same instance every time.
 * In order: an id-like field of the response; else the path parameters that
 * scope the call (a tunnel's management token is per tunnel); else a short
 * hash of the request arguments, leaving out secret-valued ones.
 */
export function createInstanceSource(
  method: ClassifiedMethod,
  config: ServiceConfig,
): { idFields: string[]; fallback: "path" | "hash"; pathParams: string[] } {
  const pathParams = scopingPathParams(method, config);
  return {
    idFields: createdIdFields(method),
    fallback: pathParams.length > 0 ? "path" : "hash",
    pathParams,
  };
}

/** The argument names a method takes at the top level of `args`. */
function topLevelArgNames(method: ClassifiedMethod): Set<string> {
  const { operation } = method;
  return new Set(
    [
      ...operation.pathParams.map((p) => p.name),
      ...operation.queryParams.map((p) => p.name),
      ...Object.keys(operation.requestBody?.properties ?? {}),
    ].map(sanitizeFieldName),
  );
}

/**
 * Property names that occur below the top level of a method's request body,
 * at any depth, as far as the body is resolved here. A secret under one of
 * them must be stripped recursively before the request is hashed, even when
 * the same name is also a top-level field. A secret that is not a top-level
 * field at all sits deeper still, behind a `$ref` this walk cannot follow.
 */
function nestedBodyNames(method: ClassifiedMethod): Set<string> {
  const names = new Set<string>();
  const seen = new Set<SchemaObject>();
  const walk = (schema: SchemaObject | undefined, nested: boolean) => {
    if (!schema || seen.has(schema)) return;
    seen.add(schema);
    for (const [name, prop] of Object.entries(schema.properties ?? {})) {
      if (nested) names.add(sanitizeFieldName(name));
      walk(prop, true);
    }
    walk(schema.items, true);
    if (typeof schema.additionalProperties === "object") {
      walk(schema.additionalProperties, true);
    }
    for (const v of [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]) {
      walk(v, nested);
    }
  };
  walk(method.operation.requestBody, false);
  return names;
}

function createInstanceStatement(
  method: ClassifiedMethod,
  config: ServiceConfig,
  indent: string,
  secretPlan?: MethodSecretPlan,
): string {
  const { idFields, fallback, pathParams } = createInstanceSource(
    method,
    config,
  );
  const lines: string[] = [];
  let fallbackExpr: string;
  if (fallback === "path" && pathParams.length === 1) {
    fallbackExpr = `String(args.${pathParams[0]})`;
  } else if (fallback === "path") {
    // JSON delimits each part unambiguously, so ("a_b", "c") and ("a", "b_c")
    // never meet on one name.
    fallbackExpr = `await shortHash(JSON.stringify([${
      pathParams.map((p) => `String(args.${p})`).join(", ")
    }]))`;
  } else {
    const secretKeys = (secretPlan?.inputs ?? []).map(sanitizeFieldName);
    lines.push(
      `${indent}    // No id in the response and no path parameter to key on: name the`,
      `${indent}    // instance by a hash of the request, leaving out secret arguments.`,
      `${indent}    const secretArgs = new Set<string>(${
        JSON.stringify([...new Set(secretKeys)].sort())
      });`,
    );
    const topLevel = topLevelArgNames(method);
    const nested = nestedBodyNames(method);
    if (secretKeys.some((k) => !topLevel.has(k) || nested.has(k))) {
      // A secret nested in the body (e.g. domains[].auth_code) must leave the
      // hash too: an instance name derived from it is stored unredacted.
      lines.push(
        `${indent}    const omitSecrets = (v: unknown): unknown =>`,
        `${indent}      Array.isArray(v)`,
        `${indent}        ? v.map(omitSecrets)`,
        `${indent}        : v !== null && typeof v === "object"`,
        `${indent}        ? Object.fromEntries(`,
        `${indent}          Object.entries(v)`,
        `${indent}            .filter(([k]) => !secretArgs.has(k))`,
        `${indent}            .map(([k, x]) => [k, omitSecrets(x)]),`,
        `${indent}        )`,
        `${indent}        : v;`,
        `${indent}    const requestKey = Object.entries(`,
        `${indent}      omitSecrets(args) as Record<string, unknown>,`,
        `${indent}    ).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));`,
      );
    } else {
      lines.push(
        `${indent}    const requestKey = Object.entries(args)`,
        `${indent}      .filter(([k]) => !secretArgs.has(k))`,
        `${indent}      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));`,
      );
    }
    fallbackExpr = `await shortHash(JSON.stringify(requestKey))`;
  }
  if (idFields.length === 0) {
    lines.push(
      `${indent}    const id = sanitizeInstanceName(${fallbackExpr});`,
    );
    return lines.join("\n");
  }
  const type = `{ ${idFields.map((f) => `${f}?: unknown`).join("; ")} }`;
  lines.push(
    `${indent}    const created = result as ${type} | null | undefined;`,
    `${indent}    const id = sanitizeInstanceName(String(${
      idFields.map((f) => `created?.${f}`).join(" ?? ")
    } ?? ${fallbackExpr}));`,
  );
  return lines.join("\n");
}

/** True when a method's generated body calls shortHash. */
function methodEmitsShortHash(
  method: ClassifiedMethod,
  config: ServiceConfig,
): boolean {
  if (getForwardsQuery(method)) return methodWritesResource(method);
  if (method.type !== "create") return false;
  // A no-content create uses generateNoContentBody, which never derives an
  // instance name and so never calls shortHash.
  if (!methodWritesResource(method)) return false;
  const { fallback, pathParams } = createInstanceSource(method, config);
  return fallback === "hash" || pathParams.length > 1;
}

/** Generate create method body */
function generateCreateBody(
  method: ClassifiedMethod,
  config: ServiceConfig,
  apiPath: string,
  indent: string,
  secretPlan?: MethodSecretPlan,
): string {
  const resourceName = method.name.replace(/^create_/, "");
  const specName = resourceNameOf(method);
  const stored = storedValue(secretPlan, "result", indent);
  const pathParamNames = method.operation.pathParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const queryParamNames = method.operation.queryParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const excludeNames = [...pathParamNames, ...queryParamNames];

  // Build query string from query params if any exist
  const hasQueryParams = queryParamNames.length > 0;
  const queryBuild = hasQueryParams
    ? `\n${indent}    const queryParts: string[] = [];
${indent}    const queryKeys = new Set(${JSON.stringify(queryParamNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (v !== undefined && queryKeys.has(k)) queryParts.push(\`\${k}=\${encodeURIComponent(String(v))}\`);
${indent}    }
${indent}    const qs = queryParts.length > 0 ? \`?\${queryParts.join("&")}\` : "";`
    : "";
  const pathSuffix = hasQueryParams ? "${qs}" : "";

  // Determine how to build the request body based on schema shape.
  const reqBody = method.operation.requestBody;
  let bodyFilter: string;
  if (reqBody?.type === "array") {
    bodyFilter = `\n${indent}    const body = args.items;`;
  } else if (sendsWholeBody(reqBody)) {
    bodyFilter = `\n${indent}    const body = args.body;`;
  } else if (excludeNames.length > 0) {
    bodyFilter = `\n${indent}    const body: Record<string, unknown> = {};
${indent}    const excludeKeys = new Set(${JSON.stringify(excludeNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (!excludeKeys.has(k)) body[k] = v;
${indent}    }`;
  } else {
    bodyFilter = `\n${indent}    const body = args;`;
  }

  return `${bodyFilter}${queryBuild}
${indent}
${indent}    const result = await cfApi<Record<string, unknown>>(
${indent}      apiToken,
${indent}      "POST",
${indent}      \`${apiPath}${pathSuffix}\`,
${indent}      body,
${indent}    );
${indent}
${createInstanceStatement(method, config, indent, secretPlan)}
${stored.setup}${indent}    const handle = await context.writeResource("${specName}", id, ${stored.ref});
${indent}    context.logger.info("Created ${resourceName} {id}", { id });
${indent}    return { dataHandles: [handle] };`;
}

/** Generate update method body */
function generateUpdateBody(
  method: ClassifiedMethod,
  apiPath: string,
  indent: string,
  secretPlan?: MethodSecretPlan,
): string {
  const resourceName = method.name.replace(/^update_/, "");
  const specName = resourceNameOf(method);
  const stored = storedValue(secretPlan, "result", indent);
  const httpMethod = method.operation.httpMethod.toUpperCase();
  const idParam = method.operation.pathParams[
    method.operation.pathParams.length - 1
  ];
  const instanceExpr = idParam
    ? `sanitizeInstanceName(String(args.${sanitizeFieldName(idParam.name)}))`
    : '"updated"';
  const pathParamNames = method.operation.pathParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const queryParamNames = method.operation.queryParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const excludeNames = [...pathParamNames, ...queryParamNames];

  const hasQueryParams = queryParamNames.length > 0;
  const queryBuild = hasQueryParams
    ? `\n${indent}    const queryParts: string[] = [];
${indent}    const queryKeys = new Set(${JSON.stringify(queryParamNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (v !== undefined && queryKeys.has(k)) queryParts.push(\`\${k}=\${encodeURIComponent(String(v))}\`);
${indent}    }
${indent}    const qs = queryParts.length > 0 ? \`?\${queryParts.join("&")}\` : "";`
    : "";
  const pathSuffix = hasQueryParams ? "${qs}" : "";

  // Determine how to build the request body based on schema shape.
  // Bare-array bodies (exposed as `items` arg) must be sent as the raw array.
  // Union and free-form bodies (exposed as `body` arg) must be sent as the raw
  // value.
  // Standard object bodies are built by filtering path/query params from args.
  let bodyFilter: string;
  const reqBody = method.operation.requestBody;
  if (reqBody?.type === "array") {
    bodyFilter = `\n${indent}    const body = args.items;`;
  } else if (sendsWholeBody(reqBody)) {
    bodyFilter = `\n${indent}    const body = args.body;`;
  } else if (excludeNames.length > 0) {
    bodyFilter = `\n${indent}    const body: Record<string, unknown> = {};
${indent}    const excludeKeys = new Set(${JSON.stringify(excludeNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (!excludeKeys.has(k)) body[k] = v;
${indent}    }`;
  } else {
    bodyFilter = `\n${indent}    const body = args;`;
  }

  return `${bodyFilter}${queryBuild}
${indent}
${indent}    const result = await cfApi<Record<string, unknown>>(
${indent}      apiToken,
${indent}      "${httpMethod}",
${indent}      \`${apiPath}${pathSuffix}\`,
${indent}      body,
${indent}    );
${indent}
${stored.setup}${indent}    const handle = await context.writeResource("${specName}", ${instanceExpr}, ${stored.ref});
${indent}    context.logger.info("Updated ${resourceName}", {});
${indent}    return { dataHandles: [handle] };`;
}

/** Generate delete method body */
function generateDeleteBody(
  method: ClassifiedMethod,
  apiPath: string,
  indent: string,
): string {
  const idParam = method.operation.pathParams[
    method.operation.pathParams.length - 1
  ];
  const idRef = idParam
    ? `args.${sanitizeFieldName(idParam.name)}`
    : '"unknown"';

  const hasBody = method.operation.requestBody !== undefined;
  const pathParamNames = method.operation.pathParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const queryParamNames = method.operation.queryParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const excludeNames = [...pathParamNames, ...queryParamNames];

  const hasQueryParams = queryParamNames.length > 0;
  const queryBuild = hasQueryParams
    ? `\n${indent}    const queryParts: string[] = [];
${indent}    const queryKeys = new Set(${JSON.stringify(queryParamNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (v !== undefined && queryKeys.has(k)) queryParts.push(\`\${k}=\${encodeURIComponent(String(v))}\`);
${indent}    }
${indent}    const qs = queryParts.length > 0 ? \`?\${queryParts.join("&")}\` : "";`
    : "";
  const pathSuffix = hasQueryParams ? "${qs}" : "";

  // Determine how to build the request body, matching the same array/whole/
  // properties priority as generateArgsSchema so the declared arguments and
  // the value actually sent agree.
  let bodySetup = "";
  let bodyArg = "";
  const reqBody = method.operation.requestBody;
  if (hasBody && reqBody?.type === "array") {
    bodySetup = `\n${indent}    const body = args.items;\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody && sendsWholeBody(reqBody)) {
    bodySetup = `\n${indent}    const body = args.body;\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody && excludeNames.length > 0) {
    bodySetup = `\n${indent}    const body: Record<string, unknown> = {};
${indent}    const excludeKeys = new Set(${JSON.stringify(excludeNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (!excludeKeys.has(k)) body[k] = v;
${indent}    }\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody) {
    bodyArg = `\n${indent}      args,`;
  }

  return `${bodySetup}${queryBuild}
${indent}    await cfApi(
${indent}      apiToken,
${indent}      "DELETE",
${indent}      \`${apiPath}${pathSuffix}\`,${bodyArg}
${indent}    );
${indent}
${indent}    context.logger.info("Deleted resource {id}", { id: ${idRef} });
${indent}    return { dataHandles: [] };`;
}

/**
 * Generate the body for a write (create / update / action) whose success
 * response carries no content (a 204, or a 2xx with no JSON schema). It issues
 * the call for its side effect and persists nothing — storing an empty `{}`
 * under a constant instance name would be a data bug. Mirrors the
 * request-building of the create/update/action generators (array body, whole
 * union or free-form body, or flat body with path/query params excluded; query string
 * appended) but never calls writeResource and never derives an instance name.
 */
function generateNoContentBody(
  method: ClassifiedMethod,
  apiPath: string,
  indent: string,
): string {
  const httpMethod = method.operation.httpMethod.toUpperCase();
  const hasBody = method.operation.requestBody !== undefined;
  const pathParamNames = method.operation.pathParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const queryParamNames = method.operation.queryParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const excludeNames = [...pathParamNames, ...queryParamNames];

  const hasQueryParams = queryParamNames.length > 0;
  const queryBuild = hasQueryParams
    ? `\n${indent}    const queryParts: string[] = [];
${indent}    const queryKeys = new Set(${JSON.stringify(queryParamNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (v !== undefined && queryKeys.has(k)) queryParts.push(\`\${k}=\${encodeURIComponent(String(v))}\`);
${indent}    }
${indent}    const qs = queryParts.length > 0 ? \`?\${queryParts.join("&")}\` : "";`
    : "";
  const pathSuffix = hasQueryParams ? "${qs}" : "";

  // Build the request body the same way the create/action generators do, so
  // the declared arguments and the value actually sent agree.
  let bodySetup = "";
  let bodyArg = "";
  const reqBody = method.operation.requestBody;
  if (hasBody && reqBody?.type === "array") {
    bodySetup = `\n${indent}    const body = args.items;\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody && sendsWholeBody(reqBody)) {
    bodySetup = `\n${indent}    const body = args.body;\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody && excludeNames.length > 0) {
    bodySetup = `\n${indent}    const body: Record<string, unknown> = {};
${indent}    const excludeKeys = new Set(${JSON.stringify(excludeNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (!excludeKeys.has(k)) body[k] = v;
${indent}    }\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody) {
    bodyArg = `\n${indent}      args,`;
  }

  return `${bodySetup}${queryBuild}
${indent}    await cfApi(
${indent}      apiToken,
${indent}      "${httpMethod}",
${indent}      \`${apiPath}${pathSuffix}\`,${bodyArg}
${indent}    );
${indent}
${indent}    context.logger.info("Executed ${method.name}", {});
${indent}    return { dataHandles: [] };`;
}

/** Generate action method body */
function generateActionBody(
  method: ClassifiedMethod,
  apiPath: string,
  indent: string,
  secretPlan?: MethodSecretPlan,
): string {
  const resourceName = method.name.replace(/^action_/, "");
  const specName = resourceNameOf(method);
  const stored = storedValue(secretPlan, "result ?? {}", indent);
  const httpMethod = method.operation.httpMethod.toUpperCase();
  const hasBody = method.operation.requestBody !== undefined;
  const pathParamNames = method.operation.pathParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const queryParamNames = method.operation.queryParams.map((p) =>
    sanitizeFieldName(p.name)
  );
  const excludeNames = [...pathParamNames, ...queryParamNames];

  const hasQueryParams = queryParamNames.length > 0;
  const queryBuild = hasQueryParams
    ? `\n${indent}    const queryParts: string[] = [];
${indent}    const queryKeys = new Set(${JSON.stringify(queryParamNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (v !== undefined && queryKeys.has(k)) queryParts.push(\`\${k}=\${encodeURIComponent(String(v))}\`);
${indent}    }
${indent}    const qs = queryParts.length > 0 ? \`?\${queryParts.join("&")}\` : "";`
    : "";
  const pathSuffix = hasQueryParams ? "${qs}" : "";

  let bodySetup = "";
  let bodyArg = "";
  const reqBody = method.operation.requestBody;
  if (hasBody && reqBody?.type === "array") {
    bodySetup = `\n${indent}    const body = args.items;\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody && sendsWholeBody(reqBody)) {
    bodySetup = `\n${indent}    const body = args.body;\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody && excludeNames.length > 0) {
    bodySetup = `\n${indent}    const body: Record<string, unknown> = {};
${indent}    const excludeKeys = new Set(${JSON.stringify(excludeNames)});
${indent}    for (const [k, v] of Object.entries(args)) {
${indent}      if (!excludeKeys.has(k)) body[k] = v;
${indent}    }\n`;
    bodyArg = `\n${indent}      body,`;
  } else if (hasBody) {
    bodyArg = `\n${indent}      args,`;
  }

  return `${bodySetup}${queryBuild}
${indent}    const result = await cfApi<Record<string, unknown>>(
${indent}      apiToken,
${indent}      "${httpMethod}",
${indent}      \`${apiPath}${pathSuffix}\`,${bodyArg}
${indent}    );
${indent}
${stored.setup}${indent}    const handle = await context.writeResource("${specName}", "${resourceName}-current", ${stored.ref});
${indent}    context.logger.info("Executed ${method.name}", {});
${indent}    return { dataHandles: [handle] };`;
}

/** Build the API path with template literal substitution */
function buildApiPath(path: string, scope: string): string {
  // Single-pass replacement: scope params → globalArgs vars, others → args refs.
  // Handle BOTH account_id and zone_id in case a service spans both scopes —
  // the primary scope determines which is in globalArgs, the other becomes a
  // method arg if present.
  const primaryParam = scope === "account" ? "account_id" : "zone_id";
  const primaryVar = scope === "account" ? "accountId" : "zoneId";

  return path.replace(/\{([^}]+)\}/g, (_, name) => {
    if (name === primaryParam) {
      return `\${${primaryVar}}`;
    }
    // Secondary scope param (e.g., zone_id in an account-scoped service)
    // becomes an args reference — the method's globalArgs won't have it
    if (name === "account_id") {
      return `\${args.account_id}`;
    }
    if (name === "zone_id") {
      return `\${args.zone_id}`;
    }
    return `\${args.${sanitizeFieldName(name)}}`;
  });
}

function sanitizeFieldName(name: string): string {
  // Replace special characters with underscores, collapse multiples
  return name
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .replace(/^\d/, "_$&"); // prefix leading digit with underscore
}

/**
 * True when a method's generated body references sanitizeInstanceName. This
 * MUST stay in lockstep with the body generators:
 *   - create: always (see createInstanceStatement)
 *   - get / update: only when a trailing path param supplies the instance id
 *     (otherwise the body uses the constant "<resource>-current"/"updated")
 *   - list ("main"), action ("<resource>-current"), delete (no resource): never
 */
function methodEmitsSanitize(method: ClassifiedMethod): boolean {
  // A no-content write uses generateNoContentBody, which never references
  // sanitizeInstanceName.
  if (!methodWritesResource(method)) return false;
  if (method.type === "create") return true;
  if (method.type === "get" || method.type === "update") {
    return method.operation.pathParams.length > 0;
  }
  return false;
}

function toPascalCase(name: string): string {
  return name
    .split("_")
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join("");
}

/**
 * Append `.passthrough()` to a generated object schema so unknown API-returned
 * fields survive validation instead of being stripped. Output/resource schemas
 * describe observed reality, which the spec never fully captures, so unknown
 * fields must pass through. Only applies to a top-level `z.object({...})`; other
 * shapes (records, unions, unknown) are returned unchanged.
 */
function withPassthrough(zodExpr: string): string {
  if (!zodExpr.startsWith("z.object({")) return zodExpr;
  // `.passthrough()` must attach to the ZodObject, not a wrapper: a nullable
  // object is `z.object({...}).nullable()` and ZodNullable has no
  // `.passthrough()`. Insert before the trailing `.nullable()` in that case.
  if (zodExpr.endsWith(".nullable()")) {
    return `${
      zodExpr.slice(0, -".nullable()".length)
    }.passthrough().nullable()`;
  }
  return `${zodExpr}.passthrough()`;
}

function escapeStr(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
}

function truncateStr(s: string): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length <= 80 ? oneLine : oneLine.slice(0, 77) + "...";
}
