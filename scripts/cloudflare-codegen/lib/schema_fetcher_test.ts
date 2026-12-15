/**
 * Tests for schema resolution.
 */

import { assertEquals } from "@std/assert";
import { type OpenAPISpec, resolveSchema } from "./schema_fetcher.ts";

Deno.test("resolveSchema: keeps a schema's own properties beside its allOf", () => {
  const spec: OpenAPISpec = {
    openapi: "3.0.3",
    info: { title: "Test", version: "1.0" },
    paths: {},
    components: {
      schemas: {
        base: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
        },
      },
    },
  };
  const out = resolveSchema(spec, {
    allOf: [{ $ref: "#/components/schemas/base" }],
    properties: { approval_groups: { type: "array" } },
    required: ["approval_groups"],
  });
  assertEquals(Object.keys(out.properties!).sort(), [
    "approval_groups",
    "name",
  ]);
  assertEquals(out.required!.sort(), ["approval_groups", "name"]);
});

Deno.test("resolveSchema: keeps a composed part's additionalProperties", () => {
  const spec: OpenAPISpec = {
    openapi: "3.0.3",
    info: { title: "Test", version: "1.0" },
    paths: {},
    components: {
      schemas: {
        map: { type: "object", additionalProperties: { type: "string" } },
      },
    },
  };
  const out = resolveSchema(spec, {
    allOf: [{ $ref: "#/components/schemas/map" }],
  });
  assertEquals(out.additionalProperties, { type: "string" });
});
