/**
 * Type mapper — converts OpenAPI schema objects to Zod source code strings.
 *
 * Generates TypeScript source code that defines Zod schemas matching
 * the shapes described by the OpenAPI spec. Handles:
 * - Primitives (string, number, integer, boolean)
 * - Objects with properties and required fields
 * - Arrays
 * - Enums
 * - Nullable
 * - Optional (not in required array)
 * - Unions (oneOf/anyOf)
 * - Records (additionalProperties)
 */

import type { SchemaObject } from "./schema_fetcher.ts";

/** Configuration for type mapper output */
export interface TypeMapperOptions {
  /** Indent level (number of spaces per level) */
  indent?: number;
  /** Maximum depth before collapsing to z.unknown() */
  maxDepth?: number;
  /**
   * Ignore the OpenAPI `required` array and mark every object field
   * `.optional()` (or `.nullable().optional()`), at every depth.
   *
   * Response schemas validate data that may have been persisted to a
   * datastore resource under an earlier model version. The upgrade chain for
   * additive changes is the identity transform — it does not backfill new
   * keys — so a field the live API newly marks required can still be absent
   * from an old stored resource. Without this, Zod throws "Required" the
   * first time such a resource is read back. Request/argument schemas
   * describe a fresh call, not stored data, so they keep the spec's
   * required-ness as-is.
   */
  lenient?: boolean;
  /**
   * Decide whether an object field holds a secret. A matching field gets
   * `.meta({ sensitive: true })`, which makes swamp redact it (arguments) or
   * move it into a vault (resource fields). Applied at every depth. When
   * omitted, nothing is marked.
   */
  isSensitive?: (name: string, prop: SchemaObject) => boolean;
  /**
   * Appended to (or used as) the description of every field `isSensitive`
   * marks. Used for arguments, to tell the caller to pass a vault reference.
   */
  sensitiveHint?: string;
  /**
   * Keep the undeclared keys of every object that accepts them: a free-form
   * `{ type: object }` with no properties, and an object whose
   * `additionalProperties` allows more than it declares. Used for arguments,
   * where the value is sent to the API as given.
   */
  keepAcceptedKeys?: boolean;
  /**
   * Make every object, at every depth, keep the keys it does not declare, and
   * drop declared defaults. Used for the variants of a union body, where
   * z.union picks the first variant that parses: a variant chosen for another
   * shape's input must neither strip that input's keys nor add its own
   * defaults to it. The API applies its defaults itself.
   */
  openObjects?: boolean;
}

type ResolvedOptions =
  & Required<Omit<TypeMapperOptions, "isSensitive" | "sensitiveHint">>
  & Pick<TypeMapperOptions, "isSensitive" | "sensitiveHint">;

const DEFAULT_OPTIONS: ResolvedOptions = {
  indent: 2,
  maxDepth: 8,
  lenient: false,
  keepAcceptedKeys: false,
  openObjects: false,
};

/**
 * Convert an OpenAPI SchemaObject to a Zod schema source code string.
 */
export function schemaToZod(
  schema: SchemaObject,
  options?: TypeMapperOptions,
  depth = 0,
): string {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  if (depth > opts.maxDepth) {
    return "z.unknown()";
  }

  // Handle nullable wrapper
  const nullable = schema.nullable === true;
  let base = schemaToZodInner(schema, opts, depth);

  if (nullable) {
    base = `${base}.nullable()`;
  }

  return base;
}

function schemaToZodInner(
  schema: SchemaObject,
  opts: ResolvedOptions,
  depth: number,
): string {
  // Enum takes priority
  if (schema.enum) {
    return enumToZod(schema.enum);
  }

  // Union types
  if (schema.oneOf || schema.anyOf) {
    const variants = (schema.oneOf ?? schema.anyOf)!;
    if (variants.length === 1) {
      return schemaToZod(variants[0], opts, depth + 1);
    }
    // An argument union whose variants overlap keeps every key, at any depth,
    // and adds no defaults; see unionStripsVariants.
    const memberOpts = opts.keepAcceptedKeys && unionStripsVariants(variants)
      ? { ...opts, openObjects: true }
      : opts;
    const members = variants.map((v) => schemaToZod(v, memberOpts, depth + 1));
    return `z.union([${members.join(", ")}])`;
  }

  switch (schema.type) {
    case "string":
      return stringToZod(schema);
    case "number":
    case "integer":
      return numberToZod(schema);
    case "boolean":
      return "z.boolean()";
    case "array":
      return arrayToZod(schema, opts, depth);
    case "object":
      return objectToZod(schema, opts, depth);
    default:
      // No type specified — could be a freeform object or unknown
      if (schema.properties) {
        return objectToZod(schema, opts, depth);
      }
      return "z.unknown()";
  }
}

function stringToZod(schema: SchemaObject): string {
  let s = "z.string()";
  if (schema.format === "date-time") {
    // Keep as plain string — CF datetime fields vary in format precision
    // and .datetime() is overly strict for observational data
  }
  if (schema.minLength !== undefined) {
    s += `.min(${schema.minLength})`;
  }
  if (schema.maxLength !== undefined) {
    s += `.max(${schema.maxLength})`;
  }
  if (schema.pattern !== undefined) {
    // new RegExp(...) with a JSON-encoded source so backslashes and quotes in
    // the spec's pattern survive into valid TypeScript.
    s += `.regex(new RegExp(${JSON.stringify(schema.pattern)}))`;
  }
  return s;
}

function numberToZod(schema: SchemaObject): string {
  let s = "z.number()";
  if (schema.type === "integer") {
    s += ".int()";
  }
  if (schema.minimum !== undefined) {
    s += `.min(${schema.minimum})`;
  }
  if (schema.maximum !== undefined) {
    s += `.max(${schema.maximum})`;
  }
  return s;
}

function enumToZod(values: (string | number | boolean)[]): string {
  // Filter to only string values for z.enum (most common in CF API)
  const stringValues = values.filter((v) => typeof v === "string") as string[];
  if (stringValues.length === values.length && stringValues.length > 0) {
    const literals = stringValues.map((v) => `"${escapeString(v)}"`);
    return `z.enum([${literals.join(", ")}])`;
  }
  // Mixed types — use z.union of literals
  const literals = values.map((v) => {
    if (typeof v === "string") return `z.literal("${escapeString(v)}")`;
    if (typeof v === "boolean") return `z.literal(${v})`;
    return `z.literal(${v})`;
  });
  return `z.union([${literals.join(", ")}])`;
}

function arrayToZod(
  schema: SchemaObject,
  opts: ResolvedOptions,
  depth: number,
): string {
  if (!schema.items) {
    return "z.array(z.unknown())";
  }
  const itemType = schemaToZod(schema.items, opts, depth + 1);
  return `z.array(${itemType})`;
}

function objectToZod(
  schema: SchemaObject,
  opts: ResolvedOptions,
  depth: number,
): string {
  // Record type (additionalProperties without fixed properties)
  if (
    schema.additionalProperties && !schema.properties
  ) {
    if (schema.additionalProperties === true) {
      return "z.record(z.string(), z.unknown())";
    }
    const valueType = schemaToZod(
      schema.additionalProperties as SchemaObject,
      opts,
      depth + 1,
    );
    return `z.record(z.string(), ${valueType})`;
  }

  if (!schema.properties) {
    // An object that only composes others (`allOf: [{ $ref }]`) is not
    // resolved this deep, so its fields are unknown here. A bare z.object({})
    // would strip every key the caller passes, such as a registration's
    // `contacts`; keep them instead.
    return schema.allOf || opts.keepAcceptedKeys || opts.openObjects
      ? "z.object({}).passthrough()"
      : "z.object({})";
  }

  const required = opts.lenient
    ? new Set<string>()
    : new Set(schema.required ?? []);
  const indent = " ".repeat(opts.indent * (depth + 1));
  const closingIndent = " ".repeat(opts.indent * depth);

  const fields: string[] = [];
  for (const [name, prop] of Object.entries(schema.properties)) {
    const safeName = isSafeIdentifier(name) ? name : `"${name}"`;
    let fieldType = schemaToZod(prop, opts, depth + 1);

    // Add .optional() for non-required fields
    if (!required.has(name)) {
      fieldType += ".optional()";
    }

    // Add .default() if the schema declares a default value
    if (prop.default !== undefined && !opts.openObjects) {
      fieldType += `.default(${JSON.stringify(prop.default)})`;
    }

    const sensitive = opts.isSensitive?.(name, prop) ?? false;
    const hint = sensitive ? opts.sensitiveHint : undefined;

    // Add .describe() if there's a description (only for top-level fields).
    // A secret argument always carries the vault hint, at any depth.
    if (prop.description && depth < 2) {
      const desc = truncateDescription(prop.description);
      fieldType += `.describe(${
        JSON.stringify(hint ? `${desc} ${hint}` : desc)
      })`;
    } else if (hint) {
      fieldType += `.describe(${JSON.stringify(hint)})`;
    }

    if (sensitive) {
      fieldType += ".meta({ sensitive: true })";
    }

    fields.push(`${indent}${safeName}: ${fieldType},`);
  }

  if (fields.length === 0) {
    return opts.keepAcceptedKeys || opts.openObjects
      ? "z.object({}).passthrough()"
      : "z.object({})";
  }

  // Skeleton objects (sensitivity.ts) declare only the path to a secret and
  // must keep every other key of the real value.
  const loose = schema["x-swamp-loose"] || opts.openObjects ||
      (opts.keepAcceptedKeys && schema.additionalProperties)
    ? ".passthrough()"
    : "";
  return `z.object({\n${fields.join("\n")}\n${closingIndent}})${loose}`;
}

/** Generate a Zod schema variable name from an operation/resource name */
export function schemaVarName(baseName: string): string {
  // Convert to PascalCase + "Schema" suffix
  const pascal = baseName
    .replace(/[-_](.)/g, (_, c) => c.toUpperCase())
    .replace(/^(.)/, (_, c) => c.toUpperCase());
  return `${pascal}Schema`;
}

/** Generate a TypeScript-safe identifier for a field name */
function isSafeIdentifier(name: string): boolean {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name);
}

/** Escape string for use inside a double-quoted TypeScript string */
function escapeString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Truncate long descriptions for .describe() calls */
function truncateDescription(desc: string): string {
  const oneLine = desc.replace(/\s+/g, " ").trim();
  if (oneLine.length <= 100) return oneLine;
  return oneLine.slice(0, 97) + "...";
}

/**
 * True when some variant of a union body would win a later variant's input
 * and strip its extra keys: every field the earlier one requires is a field of
 * the later one, which declares fields the earlier one lacks, and no shared
 * enum field (a discriminator such as `action`) tells them apart. A body of
 * the later shape would then reach the API without its extra fields.
 *
 * Exported for the request-body union in method_classifier.ts and for direct
 * unit testing.
 */
export function unionStripsVariants(variants: SchemaObject[]): boolean {
  const keys = variants.map((v) => Object.keys(v.properties ?? {}));
  const discriminated = (a: SchemaObject, b: SchemaObject) =>
    Object.entries(a.properties ?? {}).some(([k, pa]) => {
      const pb = b.properties?.[k];
      return pa.enum !== undefined && pb?.enum !== undefined &&
        !pa.enum.some((v) => pb.enum!.includes(v));
    });
  return variants.some((earlier, i) =>
    variants.slice(i + 1).some((later, d) =>
      (earlier.required ?? []).every((k) => keys[i + 1 + d].includes(k)) &&
      keys[i + 1 + d].some((k) => !keys[i].includes(k)) &&
      !discriminated(earlier, later)
    )
  );
}
