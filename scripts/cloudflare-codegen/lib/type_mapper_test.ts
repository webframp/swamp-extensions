/**
 * Tests for the type mapper module.
 */

import { assertEquals } from "@std/assert";
import { schemaToZod, schemaVarName } from "./type_mapper.ts";
import type { SchemaObject } from "./schema_fetcher.ts";

// ---------------------------------------------------------------------------
// Primitive Types
// ---------------------------------------------------------------------------

Deno.test("type_mapper: string type", () => {
  const schema: SchemaObject = { type: "string" };
  assertEquals(schemaToZod(schema), "z.string()");
});

Deno.test("type_mapper: string with maxLength", () => {
  const schema: SchemaObject = { type: "string", maxLength: 255 };
  assertEquals(schemaToZod(schema), "z.string().max(255)");
});

Deno.test("type_mapper: string with minLength and maxLength", () => {
  const schema: SchemaObject = { type: "string", minLength: 1, maxLength: 100 };
  assertEquals(schemaToZod(schema), "z.string().min(1).max(100)");
});

Deno.test("type_mapper: string with pattern emits .regex(new RegExp(...))", () => {
  const schema: SchemaObject = { type: "string", pattern: "^[a-z0-9]+$" };
  assertEquals(
    schemaToZod(schema),
    'z.string().regex(new RegExp("^[a-z0-9]+$"))',
  );
});

Deno.test("type_mapper: pattern with backslashes survives JSON encoding", () => {
  const schema: SchemaObject = { type: "string", pattern: "\\d{3}-\\d{4}" };
  // JSON.stringify escapes the backslashes so the emitted source is valid TS.
  assertEquals(
    schemaToZod(schema),
    'z.string().regex(new RegExp("\\\\d{3}-\\\\d{4}"))',
  );
});

Deno.test("type_mapper: integer type", () => {
  const schema: SchemaObject = { type: "integer" };
  assertEquals(schemaToZod(schema), "z.number().int()");
});

Deno.test("type_mapper: number with min/max", () => {
  const schema: SchemaObject = { type: "number", minimum: 0, maximum: 100 };
  assertEquals(schemaToZod(schema), "z.number().min(0).max(100)");
});

Deno.test("type_mapper: boolean type", () => {
  const schema: SchemaObject = { type: "boolean" };
  assertEquals(schemaToZod(schema), "z.boolean()");
});

// ---------------------------------------------------------------------------
// Nullable
// ---------------------------------------------------------------------------

Deno.test("type_mapper: nullable string", () => {
  const schema: SchemaObject = { type: "string", nullable: true };
  assertEquals(schemaToZod(schema), "z.string().nullable()");
});

Deno.test("type_mapper: nullable integer", () => {
  const schema: SchemaObject = { type: "integer", nullable: true };
  assertEquals(schemaToZod(schema), "z.number().int().nullable()");
});

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

Deno.test("type_mapper: string enum", () => {
  const schema: SchemaObject = { enum: ["active", "pending", "deleted"] };
  assertEquals(
    schemaToZod(schema),
    'z.enum(["active", "pending", "deleted"])',
  );
});

Deno.test("type_mapper: mixed enum (uses union of literals)", () => {
  const schema: SchemaObject = { enum: [1, "two", true] };
  assertEquals(
    schemaToZod(schema),
    'z.union([z.literal(1), z.literal("two"), z.literal(true)])',
  );
});

// ---------------------------------------------------------------------------
// Arrays
// ---------------------------------------------------------------------------

Deno.test("type_mapper: array of strings", () => {
  const schema: SchemaObject = { type: "array", items: { type: "string" } };
  assertEquals(schemaToZod(schema), "z.array(z.string())");
});

Deno.test("type_mapper: array without items defaults to unknown", () => {
  const schema: SchemaObject = { type: "array" };
  assertEquals(schemaToZod(schema), "z.array(z.unknown())");
});

// ---------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------

Deno.test("type_mapper: empty object", () => {
  const schema: SchemaObject = { type: "object" };
  assertEquals(schemaToZod(schema), "z.object({})");
});

Deno.test("type_mapper: an unresolved allOf object keeps the caller's keys", () => {
  const schema: SchemaObject = {
    type: "object",
    allOf: [{ $ref: "#/components/schemas/registrar_registration_contacts" }],
  };
  assertEquals(schemaToZod(schema), "z.object({}).passthrough()");
});

Deno.test("type_mapper: object with properties", () => {
  const schema: SchemaObject = {
    type: "object",
    properties: {
      id: { type: "string" },
      name: { type: "string" },
    },
    required: ["id"],
  };
  const result = schemaToZod(schema);
  // id is required, name is optional
  assertEquals(result.includes("id: z.string(),"), true);
  assertEquals(result.includes("name: z.string().optional(),"), true);
});

Deno.test("type_mapper: record type (additionalProperties)", () => {
  const schema: SchemaObject = {
    type: "object",
    additionalProperties: { type: "string" },
  };
  assertEquals(schemaToZod(schema), "z.record(z.string(), z.string())");
});

Deno.test("type_mapper: record with boolean additionalProperties", () => {
  const schema: SchemaObject = {
    type: "object",
    additionalProperties: true,
  };
  assertEquals(schemaToZod(schema), "z.record(z.string(), z.unknown())");
});

// ---------------------------------------------------------------------------
// Union types
// ---------------------------------------------------------------------------

Deno.test("type_mapper: oneOf with two schemas", () => {
  const schema: SchemaObject = {
    oneOf: [{ type: "string" }, { type: "number" }],
  };
  assertEquals(schemaToZod(schema), "z.union([z.string(), z.number()])");
});

Deno.test("type_mapper: oneOf with single schema unwraps", () => {
  const schema: SchemaObject = {
    oneOf: [{ type: "string" }],
  };
  assertEquals(schemaToZod(schema), "z.string()");
});

// ---------------------------------------------------------------------------
// Depth limit
// ---------------------------------------------------------------------------

Deno.test("type_mapper: respects maxDepth", () => {
  const deepSchema: SchemaObject = {
    type: "object",
    properties: {
      nested: {
        type: "object",
        properties: {
          deep: { type: "string" },
        },
      },
    },
  };
  const result = schemaToZod(deepSchema, { maxDepth: 1 });
  assertEquals(result.includes("z.unknown()"), true);
});

// ---------------------------------------------------------------------------
// schemaVarName helper
// ---------------------------------------------------------------------------

Deno.test("type_mapper: schemaVarName converts to PascalCase", () => {
  assertEquals(schemaVarName("list_buckets"), "ListBucketsSchema");
  assertEquals(schemaVarName("get-namespace"), "GetNamespaceSchema");
  assertEquals(schemaVarName("create_database"), "CreateDatabaseSchema");
});

// ---------------------------------------------------------------------------
// Sensitive fields
// ---------------------------------------------------------------------------

Deno.test("type_mapper: isSensitive marks a field with .meta({ sensitive: true }) and the hint", () => {
  const schema: SchemaObject = {
    type: "object",
    properties: {
      name: { type: "string", description: "Tunnel name" },
      tunnel_secret: { type: "string", description: "Tunnel secret" },
    },
  };
  const out = schemaToZod(schema, {
    isSensitive: (name) => name === "tunnel_secret",
    sensitiveHint: "Use a vault.",
  });
  assertEquals(
    out.includes(
      'tunnel_secret: z.string().optional().describe("Tunnel secret Use a vault.").meta({ sensitive: true })',
    ),
    true,
  );
  assertEquals(
    out.includes('name: z.string().optional().describe("Tunnel name"),'),
    true,
  );
});

Deno.test("type_mapper: without isSensitive nothing is marked", () => {
  const out = schemaToZod({
    type: "object",
    properties: { secret: { type: "string" } },
  });
  assertEquals(out.includes("sensitive"), false);
});

Deno.test("type_mapper: a nested secret below the describe depth still gets the hint", () => {
  const out = schemaToZod(
    {
      type: "object",
      properties: {
        source: {
          type: "object",
          properties: { secretAccessKey: { type: "string" } },
        },
      },
    },
    {
      isSensitive: (name) => name === "secretAccessKey",
      sensitiveHint: "Use a vault.",
    },
    2,
  );
  assertEquals(
    out.includes(
      'secretAccessKey: z.string().optional().describe("Use a vault.").meta({ sensitive: true })',
    ),
    true,
  );
});

Deno.test("type_mapper: x-swamp-loose objects keep unknown keys", () => {
  const out = schemaToZod({
    type: "object",
    properties: {
      rtmps: {
        type: "object",
        "x-swamp-loose": true,
        nullable: true,
        properties: { streamKey: { type: "string" } },
      },
    },
  });
  assertEquals(out.includes("}).passthrough().nullable().optional()"), true);
});

Deno.test("type_mapper: keepAcceptedKeys keeps the keys of a free-form object", () => {
  const free: SchemaObject = { type: "object" };
  assertEquals(schemaToZod(free), "z.object({})");
  assertEquals(
    schemaToZod(free, { keepAcceptedKeys: true }),
    "z.object({}).passthrough()",
  );
});

Deno.test("type_mapper: an overlapping argument union keeps every key and adds no defaults", () => {
  const union: SchemaObject = {
    oneOf: [
      {
        type: "object",
        properties: {
          prompt: { type: "string" },
          steps: { type: "integer", default: 20 },
        },
        required: ["prompt"],
      },
      {
        type: "object",
        properties: {
          prompt: { type: "string" },
          max_tokens: { type: "integer" },
          nested: { type: "object", properties: { a: { type: "string" } } },
        },
        required: ["prompt"],
      },
    ],
  };
  const out = schemaToZod(union, { keepAcceptedKeys: true });
  assertEquals(out.includes(".default("), false);
  // Both variants and the nested object keep unknown keys.
  assertEquals(out.split(".passthrough()").length - 1, 3);
  // Outside argument mode the union is emitted as before.
  assertEquals(schemaToZod(union).includes(".default(20)"), true);
  assertEquals(schemaToZod(union).includes(".passthrough()"), false);
});

Deno.test("type_mapper: keepAcceptedKeys keeps the extra keys of an object that accepts them", () => {
  const message: SchemaObject = {
    type: "object",
    properties: { role: { type: "string" } },
    additionalProperties: true,
  };
  assertEquals(
    schemaToZod(message, { keepAcceptedKeys: true }).endsWith(
      "}).passthrough()",
    ),
    true,
  );
  assertEquals(schemaToZod(message).includes("passthrough"), false);
});
