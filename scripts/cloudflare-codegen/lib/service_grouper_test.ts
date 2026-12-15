/**
 * Tests for the service grouper module.
 */

import { assertEquals } from "@std/assert";
import {
  anyOfBodyAsOneOf,
  type GroupedOperation,
  groupOperations,
  markFieldlessSecretBodies,
  pathHasPrefix,
  readOnlyIds,
  unwrapEnvelopeBody,
  withTemplatePlaceholders,
} from "./service_grouper.ts";
import type { OpenAPISpec } from "./schema_fetcher.ts";
import { type ServiceConfig, SERVICES } from "../config.ts";

function makeMinimalSpec(paths: Record<string, unknown>): OpenAPISpec {
  return {
    openapi: "3.0.3",
    info: { title: "Test", version: "1.0" },
    paths: paths as OpenAPISpec["paths"],
    components: { schemas: {} },
  };
}

const testService: ServiceConfig = {
  name: "r2",
  description: "R2 storage",
  pathPrefixes: ["/accounts/{account_id}/r2"],
  scope: "account",
  labels: ["cloudflare", "r2"],
};

// ---------------------------------------------------------------------------
// Path matching
// ---------------------------------------------------------------------------

Deno.test("service_grouper: groups operations by path prefix", () => {
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/r2/buckets": {
      get: {
        operationId: "r2-list-buckets",
        summary: "List buckets",
        tags: ["R2"],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    success: { type: "boolean" },
                    result: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: { name: { type: "string" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/accounts/{account_id}/r2/buckets/{bucket_name}": {
      get: {
        operationId: "r2-get-bucket",
        summary: "Get bucket",
        tags: ["R2"],
        parameters: [
          {
            name: "bucket_name",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    success: { type: "boolean" },
                    result: {
                      type: "object",
                      properties: { name: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [testService]);
  assertEquals(groups.length, 1);
  assertEquals(groups[0].config.name, "r2");
  assertEquals(groups[0].operations.length, 2);
});

Deno.test("service_grouper: excludes paths matching excludePaths", () => {
  const service: ServiceConfig = {
    name: "workers-scripts",
    description: "Workers",
    pathPrefixes: ["/accounts/{account_id}/workers/scripts"],
    excludePaths: ["/accounts/{account_id}/workers/scripts/excluded"],
    scope: "account",
    labels: ["workers"],
  };

  const spec = makeMinimalSpec({
    "/accounts/{account_id}/workers/scripts": {
      get: {
        operationId: "list-scripts",
        summary: "List",
        tags: ["Workers"],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    result: { type: "array", items: { type: "object" } },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/accounts/{account_id}/workers/scripts/excluded": {
      get: {
        operationId: "excluded-op",
        summary: "Excluded",
        tags: ["Workers"],
        responses: {
          "200": {
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [service]);
  assertEquals(groups.length, 1);
  assertEquals(groups[0].operations.length, 1);
  assertEquals(groups[0].operations[0].operationId, "list-scripts");
});

Deno.test("pathHasPrefix: matches whole path segments only", () => {
  const prefix = "/accounts/{account_id}/registrar";
  assertEquals(pathHasPrefix("/accounts/{account_id}/registrar", prefix), true);
  assertEquals(
    pathHasPrefix("/accounts/{account_id}/registrar/registrations", prefix),
    true,
  );
  assertEquals(
    pathHasPrefix("/accounts/{account_id}/registrar-sandbox/x", prefix),
    false,
  );
  assertEquals(
    pathHasPrefix("/accounts/{account_id}/registrar/x", `${prefix}/`),
    true,
  );
  // A trailing slash on the prefix still matches the bare path.
  assertEquals(
    pathHasPrefix("/accounts/{account_id}/registrar", `${prefix}/`),
    true,
  );
});

Deno.test("service_grouper: excludePaths match whole path segments only", () => {
  const service: ServiceConfig = {
    name: "workers-scripts",
    description: "Workers",
    pathPrefixes: ["/accounts/{account_id}/workers"],
    excludePaths: ["/accounts/{account_id}/workers/durable_objects"],
    scope: "account",
    labels: ["workers"],
  };
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/workers/durable_objects/namespaces": getOp("do"),
    "/accounts/{account_id}/workers/durable_objects_x": getOp("sibling"),
  });

  const groups = groupOperations(spec, [service]);
  assertEquals(groups[0].operations.map((o) => o.operationId), ["sibling"]);
});

Deno.test("unwrapEnvelopeBody: a response envelope used as a body becomes its result", () => {
  const spec = makeMinimalSpec({});
  const result = {
    type: "object",
    properties: { logpush: { type: "boolean" } },
  };
  const envelope = {
    type: "object",
    properties: {
      errors: { type: "array" },
      messages: { type: "array" },
      success: { type: "boolean" },
      result,
    },
  };
  assertEquals(unwrapEnvelopeBody(spec, envelope), result);
});

Deno.test("unwrapEnvelopeBody: a body with some envelope-named fields is kept", () => {
  const spec = makeMinimalSpec({});
  const body = {
    type: "object",
    properties: { result: { type: "string" }, success: { type: "boolean" } },
  };
  assertEquals(unwrapEnvelopeBody(spec, body), body);
});

function getOp(operationId: string) {
  return {
    get: {
      operationId,
      summary: operationId,
      tags: ["Registrar"],
      responses: {
        "200": {
          content: { "application/json": { schema: { type: "object" } } },
        },
      },
    },
  };
}

Deno.test("service_grouper: a prefix does not claim a sibling segment", () => {
  const service: ServiceConfig = {
    name: "registrar",
    description: "Registrar",
    pathPrefixes: ["/accounts/{account_id}/registrar"],
    scope: "account",
    labels: ["registrar"],
  };
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/registrar-sandbox/extensions": getOp("sandbox"),
    "/accounts/{account_id}/registrar/extensions": getOp("live"),
  });

  const groups = groupOperations(spec, [service]);
  assertEquals(groups[0].operations.map((o) => o.operationId), ["live"]);
});

Deno.test("service_grouper: variantPathPrefixes join the service", () => {
  const service: ServiceConfig = {
    name: "registrar",
    description: "Registrar",
    pathPrefixes: ["/accounts/{account_id}/registrar"],
    variantPathPrefixes: ["/accounts/{account_id}/registrar-sandbox"],
    scope: "account",
    labels: ["registrar"],
  };
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/registrar-sandbox/extensions": getOp("sandbox"),
    "/accounts/{account_id}/registrar/extensions": getOp("live"),
  });

  const groups = groupOperations(spec, [service]);
  assertEquals(groups[0].operations.map((o) => o.operationId), [
    "sandbox",
    "live",
  ]);
});

Deno.test("service_grouper: skips deprecated operations", () => {
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/r2/buckets": {
      get: {
        operationId: "r2-list-buckets",
        summary: "List buckets",
        deprecated: true,
        tags: ["R2"],
        responses: {
          "200": {
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [testService]);
  assertEquals(groups.length, 0); // No operations → filtered out
});

Deno.test("service_grouper: returns empty for unmatched paths", () => {
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/other/thing": {
      get: {
        operationId: "other-list",
        summary: "Other",
        tags: ["Other"],
        responses: {
          "200": {
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [testService]);
  assertEquals(groups.length, 0);
});

// ---------------------------------------------------------------------------
// Response schema extraction
// ---------------------------------------------------------------------------

Deno.test("service_grouper: detects collection responses", () => {
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/r2/buckets": {
      get: {
        operationId: "r2-list-buckets",
        summary: "List",
        tags: ["R2"],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    success: { type: "boolean" },
                    result: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          name: { type: "string" },
                          created: { type: "string" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [testService]);
  assertEquals(groups[0].operations[0].isCollection, true);
});

Deno.test("service_grouper: detects single item responses", () => {
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/r2/buckets/{name}": {
      get: {
        operationId: "r2-get-bucket",
        summary: "Get",
        tags: ["R2"],
        parameters: [{
          name: "name",
          in: "path",
          required: true,
          schema: { type: "string" },
        }],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    success: { type: "boolean" },
                    result: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        created: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [testService]);
  assertEquals(groups[0].operations[0].isCollection, false);
});

// ---------------------------------------------------------------------------
// Parameter handling
// ---------------------------------------------------------------------------

Deno.test("service_grouper: separates scope params from method params", () => {
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/r2/buckets/{bucket_name}": {
      parameters: [
        {
          name: "account_id",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      ],
      get: {
        operationId: "r2-get-bucket",
        summary: "Get",
        tags: ["R2"],
        parameters: [
          {
            name: "bucket_name",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { result: { type: "object" } },
                },
              },
            },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [testService]);
  const op = groups[0].operations[0];
  // account_id should be excluded (it's a scope param)
  assertEquals(op.pathParams.length, 1);
  assertEquals(op.pathParams[0].name, "bucket_name");
});

// ---------------------------------------------------------------------------
// withTemplatePlaceholders
//
// The Cloudflare spec does not always declare every {placeholder} present in a
// path template. Code generation reads the template, so an undeclared
// placeholder still becomes an `args.<name>` reference in the generated body,
// while the arguments schema and the args/_args signature decision are derived
// from the declared parameter list. When the two disagree the generated method
// does not compile.
//
// Real case: `get_managed_label` in cloudflare/api-shield, path
// /zones/{zone_id}/api_gateway/labels/managed/{name}, where the spec declares
// no parameter for {name}. It generated `arguments: z.object({})` and
// `execute: async (_args, ...)` with a body referencing `args.name`.
// ---------------------------------------------------------------------------

Deno.test("withTemplatePlaceholders: synthesizes an undeclared placeholder", () => {
  const result = withTemplatePlaceholders(
    "/zones/{zone_id}/api_gateway/labels/managed/{name}",
    [],
    "zone_id",
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "name");
  assertEquals(result[0].in, "path");
  assertEquals(result[0].required, true);
  assertEquals(result[0].schema?.type, "string");
});

Deno.test("withTemplatePlaceholders: never synthesizes the primary scope param", () => {
  // zone_id comes from globalArgs, so it must not become a method argument.
  const result = withTemplatePlaceholders(
    "/zones/{zone_id}/api_gateway/operations",
    [],
    "zone_id",
  );
  assertEquals(result.length, 0);
});

Deno.test("withTemplatePlaceholders: keeps a secondary scope param", () => {
  // An account-scoped service referencing {zone_id} does need it as an argument.
  const result = withTemplatePlaceholders(
    "/accounts/{account_id}/zones/{zone_id}/settings",
    [],
    "account_id",
  );
  assertEquals(result.map((p) => p.name), ["zone_id"]);
});

Deno.test("withTemplatePlaceholders: declared parameters win over synthesized", () => {
  const declared = [{
    name: "name",
    in: "path",
    required: true,
    description: "The label name",
    schema: { type: "string" },
    // deno-lint-ignore no-explicit-any
  }] as any;
  const result = withTemplatePlaceholders(
    "/zones/{zone_id}/api_gateway/labels/managed/{name}",
    declared,
    "zone_id",
  );
  // Not duplicated, and the declared description survives.
  assertEquals(result.length, 1);
  assertEquals(result[0].description, "The label name");
});

Deno.test("withTemplatePlaceholders: handles multiple undeclared placeholders in order", () => {
  const result = withTemplatePlaceholders(
    "/accounts/{account_id}/storage/kv/namespaces/{namespace_id}/values/{key_name}",
    [],
    "account_id",
  );
  assertEquals(result.map((p) => p.name), ["namespace_id", "key_name"]);
});

Deno.test("withTemplatePlaceholders: a path with no placeholders adds nothing", () => {
  const result = withTemplatePlaceholders(
    "/accounts/x/r2/buckets",
    [],
    "account_id",
  );
  assertEquals(result.length, 0);
});

Deno.test("withTemplatePlaceholders: preserves declared params absent from the template", () => {
  // A declared path param that the template does not mention is still returned
  // rather than silently dropped.
  const declared = [{
    name: "legacy_id",
    in: "path",
    required: true,
    schema: { type: "string" },
    // deno-lint-ignore no-explicit-any
  }] as any;
  const result = withTemplatePlaceholders(
    "/zones/{zone_id}/api_gateway/operations",
    declared,
    "zone_id",
  );
  assertEquals(result.map((p) => p.name), ["legacy_id"]);
});

// ---------------------------------------------------------------------------
// Integration: the placeholder union must be wired into extractOperation.
//
// The unit tests above exercise withTemplatePlaceholders directly, so they pass
// even if extractOperation stops calling it. This test goes through
// groupOperations so removing the call site is caught.
// ---------------------------------------------------------------------------

Deno.test("service_grouper: an undeclared template placeholder reaches pathParams", () => {
  const spec = makeMinimalSpec({
    // {bucket_name} appears in the template but is declared nowhere — the shape
    // that produced uncompilable methods in cloudflare/api-shield.
    "/accounts/{account_id}/r2/buckets/{bucket_name}": {
      get: {
        operationId: "r2-get-bucket",
        summary: "Get bucket",
        tags: ["R2"],
        parameters: [
          { name: "account_id", in: "path", required: true },
        ],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { result: { type: "object" } },
                },
              },
            },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [testService]);
  assertEquals(groups.length, 1);
  const op = groups[0].operations[0];

  // account_id is the primary scope param and must stay out of method args.
  assertEquals(op.pathParams.map((p) => p.name), ["bucket_name"]);
});

Deno.test("service_grouper: a declared placeholder is not duplicated end to end", () => {
  const spec = makeMinimalSpec({
    "/accounts/{account_id}/r2/buckets/{bucket_name}": {
      get: {
        operationId: "r2-get-bucket",
        summary: "Get bucket",
        tags: ["R2"],
        parameters: [
          { name: "account_id", in: "path", required: true },
          {
            name: "bucket_name",
            in: "path",
            required: true,
            description: "Bucket name",
          },
        ],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { result: { type: "object" } },
                },
              },
            },
          },
        },
      },
    },
  });

  const groups = groupOperations(spec, [testService]);
  const op = groups[0].operations[0];

  assertEquals(op.pathParams.length, 1);
  assertEquals(op.pathParams[0].description, "Bucket name");
});

// ---------------------------------------------------------------------------
// requestBody $ref resolution
//
// The Cloudflare spec uses $ref at the requestBody level for several endpoints
// (Workers script uploads, dispatch namespace scripts, zone snippets). These
// point to #/components/requestBodies/... objects whose content is exclusively
// multipart/form-data. Without resolving the $ref, hasNonJsonRequestBody sees
// no `content` property and lets the endpoint through — producing methods with
// empty request bodies that cfApi sends as `{}`.
// ---------------------------------------------------------------------------

Deno.test("service_grouper: skips endpoint with $ref requestBody pointing to multipart-only content", () => {
  const spec: OpenAPISpec = {
    openapi: "3.0.3",
    info: { title: "Test", version: "1.0" },
    paths: {
      "/accounts/{account_id}/r2/upload/{name}": {
        put: {
          operationId: "r2-upload-object",
          summary: "Upload object",
          tags: ["R2"],
          parameters: [
            {
              name: "name",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          // $ref at the requestBody level — the key pattern this test exercises
          requestBody: {
            $ref: "#/components/requestBodies/r2_upload",
          } as unknown as import("./schema_fetcher.ts").RequestBodyObject,
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { result: { type: "object" } },
                  },
                },
              },
            },
          },
        },
      },
    } as unknown as OpenAPISpec["paths"],
    components: {
      schemas: {},
      // The requestBodies component that the $ref points to
      requestBodies: {
        r2_upload: {
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: {
                  file: { type: "string", format: "binary" },
                },
              },
            },
          },
        },
      },
    } as unknown as OpenAPISpec["components"],
  };

  const groups = groupOperations(spec, [testService]);
  // The multipart-only endpoint should be excluded entirely
  assertEquals(groups.length, 0);
});

Deno.test("service_grouper: keeps endpoint with $ref requestBody pointing to JSON content", () => {
  const spec: OpenAPISpec = {
    openapi: "3.0.3",
    info: { title: "Test", version: "1.0" },
    paths: {
      "/accounts/{account_id}/r2/settings": {
        put: {
          operationId: "r2-update-settings",
          summary: "Update settings",
          tags: ["R2"],
          // $ref pointing to a JSON requestBody — should be kept
          requestBody: {
            $ref: "#/components/requestBodies/r2_settings",
          } as unknown as import("./schema_fetcher.ts").RequestBodyObject,
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      result: {
                        type: "object",
                        properties: { enabled: { type: "boolean" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    } as unknown as OpenAPISpec["paths"],
    components: {
      schemas: {},
      requestBodies: {
        r2_settings: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  enabled: { type: "boolean" },
                  cors: { type: "string" },
                },
                required: ["enabled"],
              },
            },
          },
        },
      },
    } as unknown as OpenAPISpec["components"],
  };

  const groups = groupOperations(spec, [testService]);
  assertEquals(groups.length, 1);
  const op = groups[0].operations[0];
  assertEquals(op.operationId, "r2-update-settings");
  // The resolved requestBody schema should have been extracted
  assertEquals(op.requestBody?.properties?.enabled?.type, "boolean");
  assertEquals(op.requestBody?.properties?.cors?.type, "string");
});

Deno.test("anyOfBodyAsOneOf: an anyOf-only body becomes a oneOf union", () => {
  const a = { type: "object", properties: { x: { type: "string" } } };
  const b = { type: "object", properties: { y: { type: "string" } } };
  assertEquals(anyOfBodyAsOneOf({ anyOf: [a, b] }), { oneOf: [a, b] });
  // A body with its own properties is left alone.
  const withProps = { anyOf: [a], properties: { z: { type: "string" } } };
  assertEquals(anyOfBodyAsOneOf(withProps), withProps);
});

Deno.test("markFieldlessSecretBodies: a field-less body beside a secret-taking sibling is marked whole", () => {
  const op = (
    httpMethod: string,
    path: string,
    extra: Partial<GroupedOperation>,
  ): GroupedOperation => ({
    httpMethod,
    path,
    operationId: `${httpMethod}${path}`,
    summary: "",
    description: "",
    pathParams: [],
    queryParams: [],
    isCollection: false,
    usesCursorPagination: false,
    deprecated: false,
    tags: [],
    hasSuccessResponseBody: true,
    ...extra,
  });
  const base = "/accounts/{account_id}/magic/ipsec_tunnels";
  const many = op("put", base, { requestBody: { type: "object" } });
  const other = op("put", "/accounts/{account_id}/magic/gre_tunnels", {
    requestBody: { type: "object" },
  });
  const group = {
    config: SERVICES[0],
    operations: [
      op("post", base, {
        inputSecrets: ["psk"],
        requestBody: { type: "object", properties: { psk: {} } },
      }),
      op("put", `${base}/{ipsec_tunnel_id}`, {
        inputSecrets: ["psk"],
        requestBody: { type: "object", properties: { psk: {} } },
      }),
      // A query-parameter secret on a bodiless sibling says nothing about it.
      op("get", "/accounts/{account_id}/magic/gre_tunnels", {
        inputSecrets: ["token"],
        queryParams: [{ name: "token", in: "query" }],
      }),
      many,
      other,
    ],
  };
  markFieldlessSecretBodies(group);
  assertEquals(many.requestBody!["x-swamp-sensitive"], true);
  assertEquals(many.inputSecrets, ["psk"]);
  assertEquals(many.inputSecretArgs, { body: ["psk"] });
  // No sibling of the GRE path takes a secret.
  assertEquals(other.requestBody!["x-swamp-sensitive"], undefined);
});

Deno.test("readOnlyIds: a read-only id behind $ref or allOf is marked; a chosen one is not", () => {
  const spec = makeMinimalSpec({});
  spec.components = {
    schemas: {
      ident: { type: "string", readOnly: true },
      name: { type: "string" },
    },
  };
  const viaRef = readOnlyIds(spec, {
    type: "object",
    properties: { id: { $ref: "#/components/schemas/ident" } },
  });
  assertEquals(viaRef.properties!.id.readOnly, true);
  const viaAllOf = readOnlyIds(spec, {
    type: "object",
    properties: {
      id: {
        allOf: [{ $ref: "#/components/schemas/name" }, {
          readOnly: true,
          type: "string",
        }],
      },
    },
  });
  assertEquals(viaAllOf.properties!.id.readOnly, true);
  const chosen = readOnlyIds(spec, {
    type: "object",
    properties: { id: { $ref: "#/components/schemas/name" } },
  });
  assertEquals(chosen.properties!.id.readOnly, undefined);
});
