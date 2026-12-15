/**
 * Service grouper — maps OpenAPI paths/operations into logical service groups.
 *
 * Takes the raw OpenAPI spec and the service registry config, then produces
 * a grouped intermediate representation: one ServiceGroup per extension,
 * containing all operations that belong to that service.
 */

import type {
  OpenAPISpec,
  OperationObject,
  ParameterObject,
  RequestBodyObject,
  SchemaObject,
} from "./schema_fetcher.ts";
import { resolveRef, resolveSchema } from "./schema_fetcher.ts";
import type { ServiceConfig } from "../config.ts";
import {
  annotateSensitive,
  collectInputSecretNames,
  markOpaqueInputSecrets,
  prepareResponseSchema,
  type ResponseSecrets,
} from "./sensitivity.ts";

/** A single API operation grouped into a service */
export interface GroupedOperation {
  /** HTTP method (get, post, put, patch, delete) */
  httpMethod: string;
  /** Full path (e.g., /accounts/{account_id}/r2/buckets/{bucket_name}) */
  path: string;
  /** OpenAPI operationId */
  operationId: string;
  /** Human-readable summary */
  summary: string;
  /** Full description */
  description: string;
  /** Path parameters (excluding scope params like account_id, zone_id) */
  pathParams: ParameterObject[];
  /** Query parameters */
  queryParams: ParameterObject[];
  /** Resolved request body schema (if POST/PUT/PATCH) */
  requestBody?: SchemaObject;
  /** Resolved success response schema (the `result` field) */
  responseSchema?: SchemaObject;
  /**
   * Whether a 2xx success response actually carries an application/json body.
   * False for 204 No Content and any 2xx with no JSON schema — a write with no
   * response body has nothing to persist, so it must not be treated as a
   * resource-writing create/update/action.
   */
  hasSuccessResponseBody: boolean;
  /** Whether the response is a collection (array) or single item */
  isCollection: boolean;
  /** Whether this endpoint uses cursor-based pagination (not page-based) */
  usesCursorPagination: boolean;
  /** Whether this endpoint is deprecated */
  deprecated: boolean;
  /** Tags from the OpenAPI spec */
  tags: string[];
  /**
   * Names of the secrets this operation accepts (request body, at any depth,
   * and query params). Drives the README's secret-handling notes.
   */
  inputSecrets?: string[];
  /**
   * Values marked sensitive as a whole because the secrets they hold cannot
   * be marked one by one, keyed by their argument path (`origin`, or
   * `body.origin` inside a `body` argument), each with the names of those
   * secrets. The README tells the caller to pass that value from a vault.
   */
  inputSecretArgs?: Record<string, string[]>;
  /**
   * The secret names the README lists on their own: those not inside a value
   * marked whole. Defaults to inputSecrets.
   */
  inputSecretsOutsideArgs?: string[];
  /** Whether the spec marks the request body as required. */
  requestBodyRequired?: boolean;
  /**
   * Where the secrets in the response sit and how the generated method keeps
   * them out of plaintext storage (see sensitivity.ts).
   */
  responseSecrets?: ResponseSecrets;
}

/** A complete service group ready for code generation */
export interface ServiceGroup {
  config: ServiceConfig;
  operations: GroupedOperation[];
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

/** Scope parameters that become globalArgs, not method args */
// Note: only the PRIMARY scope param is stripped; secondary scope params
// (e.g., zone_id in an account-scoped service) become method arguments.

/**
 * Group all operations in the spec into their service groups.
 * Operations that don't match any configured service are silently dropped.
 */
export function groupOperations(
  spec: OpenAPISpec,
  services: ServiceConfig[],
): ServiceGroup[] {
  const groups: Map<string, ServiceGroup> = new Map();
  for (const config of services) {
    groups.set(config.name, { config, operations: [] });
  }

  for (const [path, pathItem] of Object.entries(spec.paths)) {
    if (!pathItem) continue;

    // Find which service this path belongs to
    const service = findService(path, pathItem, services);
    if (!service) continue;

    const group = groups.get(service.name)!;

    // Path-level parameters
    const pathLevelParams = (pathItem.parameters ?? []) as ParameterObject[];

    // Determine which scope param is primary for this service
    const primaryScopeParam = service.scope === "account"
      ? "account_id"
      : "zone_id";

    for (const method of HTTP_METHODS) {
      const operation = pathItem[method] as OperationObject | undefined;
      if (!operation) continue;
      if (
        typeof operation !== "object" ||
        !("responses" in operation || "tags" in operation)
      ) continue;

      const grouped = extractOperation(
        spec,
        method,
        path,
        operation,
        pathLevelParams,
        primaryScopeParam,
      );
      if (grouped) {
        group.operations.push(grouped);
      }
    }
  }

  for (const group of groups.values()) markFieldlessSecretBodies(group);

  // Filter out services with no operations
  return Array.from(groups.values()).filter((g) => g.operations.length > 0);
}

/**
 * Copy `readOnly` onto a body's `id` when the schema says so only indirectly:
 * through a `$ref` to a read-only identifier, or an `allOf` member that is
 * read-only. The arguments schema can then tell a server-assigned id, which
 * it leaves out, from one the caller chooses.
 *
 * Exported for direct unit testing.
 */
export function readOnlyIds(
  spec: OpenAPISpec,
  body: SchemaObject,
): SchemaObject {
  const id = body.properties?.id;
  if (!id || id.readOnly || !isReadOnly(spec, id)) return body;
  return {
    ...body,
    properties: { ...body.properties, id: { ...id, readOnly: true } },
  };
}

function isReadOnly(spec: OpenAPISpec, s: SchemaObject, depth = 0): boolean {
  if (depth > 8) return false;
  if (s.readOnly) return true;
  if (s.$ref) {
    try {
      return isReadOnly(spec, resolveRef(spec, s.$ref), depth + 1);
    } catch {
      return false;
    }
  }
  return (s.allOf ?? []).some((part) => isReadOnly(spec, part, depth + 1));
}

/**
 * True when the request body is sent whole from a `body` argument: a union of
 * shapes, or an object that declares no fields of its own but accepts some (a
 * free-form object or a map). Spreading such a body's fields into arguments
 * would leave none, so every key the caller passes would be dropped. A closed
 * empty object (`additionalProperties: false`) accepts no keys and is not
 * sent whole.
 *
 * Exported for direct unit testing.
 */
export function sendsWholeBody(body: SchemaObject | undefined): boolean {
  if (!body || body.type === "array") return false;
  if (body.oneOf) return true;
  if (body.properties && Object.keys(body.properties).length > 0) return false;
  if (body.additionalProperties === false) return false;
  return body.type === "object" || body.additionalProperties !== undefined;
}

/**
 * Mark a field-less body sensitive when it writes the same objects as a
 * sibling that names secrets: a request to the same path, or to one item
 * under it (`PUT /ipsec_tunnels` beside `POST /ipsec_tunnels` and
 * `PUT /ipsec_tunnels/{id}`, which take a `psk`). The body declares no fields,
 * so nothing inside it can be marked; swamp redacts it whole instead.
 *
 * Exported for direct unit testing.
 */
export function markFieldlessSecretBodies(group: ServiceGroup): void {
  // The secrets each operation's own request body takes, read before any body
  // is marked so the result does not depend on the order of operations. Query
  // parameter secrets and bodiless requests (a GET) say nothing about a body.
  const bodySecrets = new Map(
    group.operations.map((o) => {
      const query = new Set(o.queryParams.map((p) => p.name));
      return [
        o,
        o.requestBody
          ? (o.inputSecrets ?? []).filter((n) => !query.has(n))
          : [],
      ];
    }),
  );
  for (const op of group.operations) {
    const body = op.requestBody;
    if (!body || body.oneOf || !sendsWholeBody(body)) continue;
    if (body["x-swamp-sensitive"]) continue;
    // One path parameter segment under this path: `<path>/{id}`.
    const isItem = (path: string) => {
      const rest = path.startsWith(`${op.path}/`)
        ? path.slice(op.path.length + 1)
        : "";
      return /^\{[^/{}]+\}$/.test(rest);
    };
    const secrets = new Set<string>();
    for (const sibling of group.operations) {
      if (sibling === op) continue;
      if (sibling.path !== op.path && !isItem(sibling.path)) continue;
      for (const s of bodySecrets.get(sibling) ?? []) secrets.add(s);
    }
    if (secrets.size === 0) continue;
    const names = [...secrets].sort();
    op.requestBody = { ...body, "x-swamp-sensitive": true };
    op.inputSecrets = [...new Set([...(op.inputSecrets ?? []), ...names])]
      .sort();
    op.inputSecretArgs = { ...op.inputSecretArgs, body: names };
    op.inputSecretsOutsideArgs = (op.inputSecretsOutsideArgs ??
      op.inputSecrets).filter((n) => !secrets.has(n));
  }
}

/**
 * True when `path` is `prefix` or lies under it, matching whole path segments
 * only. A plain string prefix would let `/accounts/{account_id}/registrar`
 * claim `/accounts/{account_id}/registrar-sandbox/...` as well.
 *
 * Exported for direct unit testing.
 */
export function pathHasPrefix(path: string, prefix: string): boolean {
  const base = prefix.replace(/\/+$/, "");
  return path === base || path.startsWith(`${base}/`);
}

/** Determine which service a path belongs to */
function findService(
  path: string,
  pathItem: Record<string, unknown>,
  services: ServiceConfig[],
): ServiceConfig | null {
  for (const service of services) {
    // Check exclusions first
    if (service.excludePaths?.some((ex) => pathHasPrefix(path, ex))) {
      continue;
    }

    // Check path prefix match
    const prefixes = [
      ...service.pathPrefixes,
      ...(service.variantPathPrefixes ?? []),
    ];
    if (prefixes.some((prefix) => pathHasPrefix(path, prefix))) {
      return service;
    }

    // Check tag match as fallback
    if (service.tags) {
      for (const method of HTTP_METHODS) {
        const op = pathItem[method] as OperationObject | undefined;
        if (op?.tags?.some((t) => service.tags!.includes(t))) {
          return service;
        }
      }
    }
  }
  return null;
}

/**
 * Union path-template placeholders into the spec-declared path parameters.
 *
 * Two sources describe a path parameter: the OpenAPI `parameters` list, and the
 * `{placeholder}` tokens in the path template itself. Code generation reads the
 * template, so any placeholder absent from `parameters` still becomes an
 * `args.<name>` reference in the generated body — while the arguments schema and
 * the `args`/`_args` signature decision are both derived from `parameters`.
 * When they disagree the generated method does not compile.
 *
 * Declared parameters win on conflict, so their schema and description survive.
 * Synthesized ones are required strings, matching how a path segment behaves.
 *
 * Only the PRIMARY scope param is skipped. Secondary scope params are
 * deliberately kept, because buildApiPath() in method_classifier.ts emits
 * `${args.account_id}` / `${args.zone_id}` for them — they are method arguments,
 * not globalArgs. Changing this to skip both scope params would reintroduce the
 * exact signature/body mismatch this function exists to prevent.
 *
 * Exported for direct unit testing.
 */
export function withTemplatePlaceholders(
  path: string,
  declared: ParameterObject[],
  primaryScopeParam: string,
): ParameterObject[] {
  const seen = new Set(declared.map((p) => p.name));
  const result = [...declared];

  for (const match of path.matchAll(/\{([^}]+)\}/g)) {
    const name = match[1];
    // The primary scope param comes from globalArgs, never from method args.
    if (name === primaryScopeParam) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    result.push({
      name,
      in: "path",
      required: true,
      schema: { type: "string" },
    } as ParameterObject);
  }

  return result;
}

/** Extract a single operation into our intermediate form */
function extractOperation(
  spec: OpenAPISpec,
  httpMethod: string,
  path: string,
  operation: OperationObject,
  pathLevelParams: ParameterObject[],
  primaryScopeParam: string,
): GroupedOperation | null {
  // Skip deprecated by default (can be made configurable)
  if (operation.deprecated) return null;

  // Skip endpoints whose success response is non-JSON (binary, streaming, raw text).
  // These require hand-written implementations that handle raw bytes.
  if (hasNonJsonSuccessResponse(operation)) return null;

  // Resolve $ref on requestBody before content-type checks. The Cloudflare spec
  // uses $ref to #/components/requestBodies/... for several endpoints (Workers
  // script uploads, dispatch namespace uploads, zone snippets). Without
  // resolution, the content-type filter sees no `content` property and lets
  // multipart-only endpoints through, producing methods with empty bodies.
  if (operation.requestBody) {
    const rawRb = operation.requestBody as unknown as Record<string, unknown>;
    if (typeof rawRb.$ref === "string") {
      operation = {
        ...operation,
        requestBody: resolveRef(
          spec,
          rawRb.$ref,
        ) as unknown as RequestBodyObject,
      };
    }
  }

  // Skip endpoints whose request body is exclusively non-JSON (multipart/form-data,
  // octet-stream). These require hand-written implementations with FormData or
  // raw byte handling that cfApi's JSON serialization cannot support.
  if (hasNonJsonRequestBody(operation)) return null;

  const allParams = [
    ...pathLevelParams,
    ...(operation.parameters ?? []),
  ] as ParameterObject[];

  // Only strip the PRIMARY scope param — secondary scope params become method args
  const declaredPathParams = allParams.filter(
    (p) => p.in === "path" && p.name !== primaryScopeParam,
  );
  // The Cloudflare spec does not always declare every `{placeholder}` that
  // appears in a path template. Code generation reads the template directly
  // (buildApiPath regexes it and emits `args.<name>`), so a placeholder missing
  // from `parameters` produced a method whose body referenced an argument that
  // was neither in the signature nor in the arguments schema — a type error and
  // an unusable method. Union the template placeholders in so both sources of
  // truth agree.
  const pathParams = withTemplatePlaceholders(
    path,
    declaredPathParams,
    primaryScopeParam,
  );
  const queryParams = allParams.filter((p) => p.in === "query");

  // Extract request body schema
  let requestBody: SchemaObject | undefined;
  if (operation.requestBody?.content) {
    const jsonContent = operation.requestBody.content["application/json"];
    if (jsonContent?.schema) {
      requestBody = readOnlyIds(
        spec,
        anyOfBodyAsOneOf(
          unwrapEnvelopeBody(spec, resolveSchema(spec, jsonContent.schema)),
        ),
      );
    }
  }

  // Extract response schema — look for 200/201/2xx success responses
  const { responseSchema, isCollection, hasSuccessResponseBody } =
    extractResponseSchema(
      spec,
      operation,
    );

  const operationId = operation.operationId ??
    `${httpMethod}_${path.replace(/[^a-zA-Z0-9]/g, "_")}`;

  // Flag secret-holding nodes so the type mapper can mark them, and reshape
  // the response schema so swamp can move its secrets into a vault.
  annotateSensitive(spec, requestBody);
  for (const p of queryParams) annotateSensitive(spec, p.schema);
  // Collected before an opaque argument is marked whole, so the names are the
  // secrets themselves (`psk`, not the `psks` list holding them): the README
  // lists them, and the instance-name hash leaves out only those leaves.
  const inputSecrets = collectInputSecretNames(spec, requestBody, queryParams);
  const inputSecretArgs: Record<string, string[]> = {};
  const argRoot = sendsWholeBody(requestBody) ? ["body"] : [];
  const marked = markOpaqueInputSecrets(spec, requestBody, (at, secrets) => {
    const key = [...argRoot, ...at].join(".");
    inputSecretArgs[key] = [
      ...new Set([...(inputSecretArgs[key] ?? []), ...secrets]),
    ].sort();
  });
  // Walked again once marked: a marked value hides its own secrets, so what
  // remains are the secrets outside every such value.
  const markedKeys = new Set(
    Object.keys(inputSecretArgs).map((k) => k.split(".").pop()!),
  );
  const outside = marked === requestBody
    ? undefined
    : collectInputSecretNames(spec, marked, queryParams).filter((n) =>
      !markedKeys.has(n)
    );
  requestBody = marked;
  if (
    requestBody && typeof requestBody.additionalProperties === "object" &&
    requestBody.additionalProperties.$ref
  ) {
    // A map body's value schema, so the type mapper can type its entries.
    requestBody = {
      ...requestBody,
      additionalProperties: resolveSchema(
        spec,
        requestBody.additionalProperties,
      ),
    };
  }
  const prepared = prepareResponseSchema(spec, responseSchema, isCollection);

  return {
    httpMethod,
    path,
    operationId,
    summary: operation.summary ?? "",
    description: operation.description ?? "",
    pathParams,
    queryParams,
    requestBody,
    responseSchema: prepared.schema,
    hasSuccessResponseBody,
    isCollection,
    usesCursorPagination: queryParams.some((p) => p.name === "cursor"),
    deprecated: operation.deprecated ?? false,
    tags: operation.tags ?? [],
    inputSecrets,
    ...(Object.keys(inputSecretArgs).length > 0 ? { inputSecretArgs } : {}),
    ...(outside ? { inputSecretsOutsideArgs: outside } : {}),
    ...(operation.requestBody?.required ? { requestBodyRequired: true } : {}),
    responseSecrets: prepared.secrets,
  };
}

/** Extract the success response schema and determine if it's a collection */
function extractResponseSchema(
  spec: OpenAPISpec,
  operation: OperationObject,
): {
  responseSchema?: SchemaObject;
  isCollection: boolean;
  hasSuccessResponseBody: boolean;
} {
  if (!operation.responses) {
    return { isCollection: false, hasSuccessResponseBody: false };
  }

  // Try 200, 201, then any 2xx
  const successCodes = ["200", "201"];
  let responseObj: Record<string, { schema?: SchemaObject }> | undefined;

  for (const code of successCodes) {
    const resp = operation.responses[code] as
      | { content?: Record<string, { schema?: SchemaObject }> }
      | undefined;
    if (resp?.content?.["application/json"]) {
      responseObj = resp.content;
      break;
    }
  }

  if (!responseObj?.["application/json"]?.schema) {
    // A 204 No Content, or a 2xx whose success response declares no JSON
    // schema: there is no body to persist.
    return { isCollection: false, hasSuccessResponseBody: false };
  }

  const fullResponseSchema = resolveSchema(
    spec,
    responseObj["application/json"].schema,
  );

  // The CF API wraps responses in an envelope. The actual data is in `result`.
  // Check if this is a collection (api-response-collection) or single (api-response-common).
  // Heuristic: if the result type is array, it's a collection.
  let responseSchema: SchemaObject | undefined;
  let isCollection = false;

  if (fullResponseSchema.properties?.result) {
    const resultSchema = resolveSchema(
      spec,
      fullResponseSchema.properties.result,
    );
    if (resultSchema.type === "array" && resultSchema.items) {
      responseSchema = resolveSchema(spec, resultSchema.items);
      isCollection = true;
    } else {
      responseSchema = resultSchema;
    }
  } else {
    // Some schemas use allOf to compose the envelope — try to extract result
    responseSchema = fullResponseSchema;
  }

  return { responseSchema, isCollection, hasSuccessResponseBody: true };
}

/** The fields of Cloudflare's response envelope. */
const ENVELOPE_FIELDS = ["success", "errors", "messages", "result"];

/**
 * A request body the spec declares as a whole response envelope (`success`,
 * `errors`, `messages`, `result`), as Cloudflare does for the Workers
 * environment-settings PATCH, is the `result` schema: that is what the API
 * reads. Generating from the envelope would make the envelope fields the
 * method's arguments and leave the real settings unreachable.
 *
 * Exported for direct unit testing.
 */
export function unwrapEnvelopeBody(
  spec: OpenAPISpec,
  body: SchemaObject,
): SchemaObject {
  const props = body.properties;
  if (!props || !ENVELOPE_FIELDS.every((f) => f in props)) return body;
  return resolveSchema(spec, props.result);
}

/**
 * A body that is only an `anyOf` of variants (Access applications and
 * identity providers) is generated as the `oneOf` union it amounts to for a
 * request. Without this it has no properties to declare, its arguments schema
 * is an empty z.object, and every key the caller passes is stripped, so the
 * method sends `{}`.
 *
 * Exported for direct unit testing.
 */
export function anyOfBodyAsOneOf(body: SchemaObject): SchemaObject {
  if (!body.anyOf || body.oneOf || body.properties) return body;
  const { anyOf, ...rest } = body;
  return { ...rest, oneOf: anyOf };
}

/**
 * Detect if an operation's success response uses a non-JSON content type.
 * These endpoints return raw bytes (octet-stream, images, PDFs, etc.)
 * or streaming responses (text/event-stream) that don't fit the standard
 * Cloudflare JSON envelope pattern and require hand-written implementations.
 */
function hasNonJsonSuccessResponse(operation: OperationObject): boolean {
  if (!operation.responses) return false;

  for (const code of ["200", "201"]) {
    const resp = operation.responses[code] as
      | { content?: Record<string, unknown> }
      | undefined;
    if (!resp?.content) continue;

    const contentTypes = Object.keys(resp.content);
    // If the ONLY success content type is non-JSON, skip this endpoint.
    // If it has both JSON and non-JSON (e.g., Workers AI with json + event-stream),
    // keep it — the JSON path is the standard one.
    const hasJson = contentTypes.some((t) => t.includes("json"));
    if (!hasJson) return true;
  }

  return false;
}

/**
 * Detect if an operation's request body is exclusively non-JSON.
 * Endpoints requiring multipart/form-data (file uploads, Workers script content)
 * or application/octet-stream cannot be served by cfApi's JSON serialization.
 * If the request body has BOTH JSON and non-JSON content types, the JSON path
 * is usable and the endpoint is kept.
 */
function hasNonJsonRequestBody(operation: OperationObject): boolean {
  if (!operation.requestBody?.content) return false;

  const contentTypes = Object.keys(operation.requestBody.content);
  if (contentTypes.length === 0) return false;

  const hasJson = contentTypes.some((t) => t.includes("json"));
  return !hasJson;
}
