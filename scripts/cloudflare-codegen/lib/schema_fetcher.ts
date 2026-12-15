/**
 * Schema fetcher — downloads and caches the Cloudflare OpenAPI spec.
 *
 * Fetches from GitHub (pinned to a SHA), caches locally in .cache/,
 * and parses the JSON into a typed intermediate representation.
 */

import { SCHEMA_URL } from "../config.ts";
import { join } from "@std/path";

const CACHE_DIR = ".cache";
const CACHE_FILE = "openapi.json";

export interface OpenAPISpec {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, PathItem>;
  components: {
    schemas: Record<string, SchemaObject>;
    parameters?: Record<string, ParameterObject>;
    responses?: Record<string, unknown>;
  };
}

export interface PathItem {
  [method: string]: OperationObject | ParameterObject[] | undefined;
  parameters?: ParameterObject[];
}

export interface OperationObject {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: ParameterObject[];
  requestBody?: RequestBodyObject;
  responses?: Record<string, ResponseObject>;
  deprecated?: boolean;
  "x-cfPermissionsRequired"?: Record<string, string>;
}

export interface ParameterObject {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  description?: string;
  required?: boolean;
  schema?: SchemaObject;
  example?: unknown;
}

export interface RequestBodyObject {
  required?: boolean;
  content?: Record<string, { schema?: SchemaObject }>;
}

export interface ResponseObject {
  description?: string;
  content?: Record<string, { schema?: SchemaObject }>;
}

export interface SchemaObject {
  type?: string;
  format?: string;
  description?: string;
  properties?: Record<string, SchemaObject>;
  required?: string[];
  items?: SchemaObject;
  enum?: (string | number | boolean)[];
  allOf?: SchemaObject[];
  oneOf?: SchemaObject[];
  anyOf?: SchemaObject[];
  $ref?: string;
  nullable?: boolean;
  readOnly?: boolean;
  writeOnly?: boolean;
  default?: unknown;
  example?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  additionalProperties?: SchemaObject | boolean;
  "x-auditable"?: boolean;
  /** Cloudflare's own marker for a credential or secret value. */
  "x-sensitive"?: boolean;
  /**
   * Codegen annotation (see sensitivity.ts): this node holds a secret, either
   * because it carries `x-sensitive` or because its `$ref` target does.
   */
  "x-swamp-sensitive"?: boolean;
  /** Codegen annotation: this node, or its `$ref` target, is `writeOnly`. */
  "x-swamp-write-only"?: boolean;
  /**
   * Codegen annotation: emit this object with `.passthrough()`. Set on the
   * skeleton objects sensitivity.ts builds for opaque `$ref` fields, which
   * declare only the path to a secret and must keep every other key.
   */
  "x-swamp-loose"?: boolean;
}

/** Fetch or load from cache the Cloudflare OpenAPI spec */
export async function fetchSchema(
  cacheDir?: string,
): Promise<OpenAPISpec> {
  const dir = cacheDir ?? CACHE_DIR;
  const cachePath = join(dir, CACHE_FILE);

  // Try cache first
  try {
    const stat = await Deno.stat(cachePath);
    // Cache valid for 24 hours
    const age = Date.now() - (stat.mtime?.getTime() ?? 0);
    if (age < 24 * 60 * 60 * 1000) {
      const cached = await Deno.readTextFile(cachePath);
      return JSON.parse(cached) as OpenAPISpec;
    }
  } catch {
    // Cache miss — proceed to fetch
  }

  console.log(`Fetching Cloudflare OpenAPI spec from ${SCHEMA_URL}...`);
  const response = await fetch(SCHEMA_URL);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch schema: ${response.status} ${response.statusText}`,
    );
  }

  const text = await response.text();

  // Write to cache
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(cachePath, text);
  console.log(`Cached schema to ${cachePath} (${text.length} bytes)`);

  return JSON.parse(text) as OpenAPISpec;
}

/** Force re-fetch regardless of cache age */
export async function fetchSchemaFresh(
  cacheDir?: string,
): Promise<OpenAPISpec> {
  const dir = cacheDir ?? CACHE_DIR;
  const cachePath = join(dir, CACHE_FILE);

  // Remove cache if exists
  try {
    await Deno.remove(cachePath);
  } catch {
    // Doesn't exist — fine
  }

  return fetchSchema(dir);
}

/**
 * Resolve a $ref string to the schema object it points to.
 * Only handles local refs (#/components/schemas/...).
 */
export function resolveRef(
  spec: OpenAPISpec,
  ref: string,
): SchemaObject {
  if (!ref.startsWith("#/")) {
    throw new Error(`External $ref not supported: ${ref}`);
  }
  const parts = ref.replace("#/", "").split("/");
  // deno-lint-ignore no-explicit-any
  let current: any = spec;
  for (const part of parts) {
    current = current[part];
    if (current === undefined) {
      throw new Error(`Failed to resolve $ref: ${ref}`);
    }
  }
  return current as SchemaObject;
}

/**
 * Recursively resolve a schema, inlining all $ref.
 * Handles circular references by tracking visited refs.
 */
export function resolveSchema(
  spec: OpenAPISpec,
  schema: SchemaObject,
  visited: Set<string> = new Set(),
): SchemaObject {
  if (schema.$ref) {
    if (visited.has(schema.$ref)) {
      // Circular reference — return z.unknown()
      return { type: "object", description: "[circular ref]" };
    }
    visited.add(schema.$ref);
    const resolved = resolveRef(spec, schema.$ref);
    return resolveSchema(spec, resolved, visited);
  }

  if (schema.allOf) {
    // Flatten allOf into a single object
    const merged: SchemaObject = {
      type: "object",
      properties: {},
      required: [],
    };
    // A schema's own properties sit beside its allOf (`allOf: [base],
    // properties: {extra}`) and apply on top of the composed parts.
    const own: SchemaObject = {};
    if (schema.properties) own.properties = schema.properties;
    if (schema.required) own.required = schema.required;
    for (const sub of [...schema.allOf, own]) {
      const resolved = resolveSchema(spec, sub, new Set(visited));
      if (resolved.properties) {
        merged.properties = { ...merged.properties, ...resolved.properties };
      }
      if (resolved.required) {
        merged.required = [
          ...new Set([...(merged.required ?? []), ...resolved.required]),
        ];
      }
      // Keep whether the composed object accepts undeclared keys: a map part
      // (`additionalProperties`) must not turn into a closed empty object.
      if (resolved.additionalProperties && !merged.additionalProperties) {
        merged.additionalProperties = resolved.additionalProperties;
      }
    }
    if (merged.required?.length === 0) delete merged.required;
    return merged;
  }

  if (schema.oneOf) {
    return {
      ...schema,
      oneOf: schema.oneOf.map((v) => resolveSchema(spec, v, new Set(visited))),
    };
  }

  if (schema.anyOf) {
    return {
      ...schema,
      anyOf: schema.anyOf.map((v) => resolveSchema(spec, v, new Set(visited))),
    };
  }

  return schema;
}
