/**
 * Tests for the endpoint guard.
 */

import { assertEquals } from "@std/assert";
import { methodEndpoints, movedEndpoints } from "./endpoint_guard.ts";

// Shaped like generated model source after deno fmt, including a long key
// whose brace moved to the next line.
const SOURCE = `
export const model = {
  resources: {
    "list": {
      description: "List Extensions",
    },
  },

  methods: {
    list: {
      execute: async () => {
        const { results } = await cfApiPaginated<Record<string, unknown>>(
          apiToken,
          \`/accounts/\${accountId}/registrar/extensions\`,
        );
      },
    },
    create_a_method_whose_name_is_long_enough_for_deno_fmt_to_wrap_the_brace:
      {
        description: "Create (\`/not/a/path\` in a describe string)",
        execute: async () => {
          await cfApi<Record<string, unknown>>(
            apiToken,
            "POST",
            \`/accounts/\${accountId}/registrar/registrations\${qs}\`,
          );
        },
      },
  },
};
`;

Deno.test("methodEndpoints: reads each method's calls", () => {
  assertEquals(
    Object.fromEntries(methodEndpoints(SOURCE)),
    {
      list: "GET /accounts/${accountId}/registrar/extensions",
      create_a_method_whose_name_is_long_enough_for_deno_fmt_to_wrap_the_brace:
        "POST /accounts/${accountId}/registrar/registrations",
    },
  );
});

Deno.test("movedEndpoints: an unchanged source moves nothing", () => {
  assertEquals(movedEndpoints(SOURCE, SOURCE), []);
});

Deno.test("movedEndpoints: reports a name that calls a different endpoint", () => {
  const sandbox = SOURCE.replace(
    "/registrar/extensions",
    "/registrar-sandbox/extensions",
  );
  assertEquals(movedEndpoints(sandbox, SOURCE), [
    "list: GET /accounts/${accountId}/registrar-sandbox/extensions -> " +
    "GET /accounts/${accountId}/registrar/extensions",
  ]);
});

Deno.test("movedEndpoints: reports a removed name, and skips allowed ones", () => {
  const without = SOURCE.replace(/ {4}list: \{[\s\S]*? {4}\},\n/, "");
  assertEquals(movedEndpoints(SOURCE, without), [
    "list: GET /accounts/${accountId}/registrar/extensions -> removed",
  ]);
  assertEquals(movedEndpoints(SOURCE, without, new Set(["list"])), []);
});
