/**
 * End-to-end tests of main.ts's endpoint guard: the generator runs as a
 * subprocess against a small fixture spec in a temporary output directory,
 * so nothing is fetched and no real extension is touched.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";

const MAIN = new URL("./main.ts", import.meta.url).pathname;

function listOp(operationId: string) {
  return {
    get: {
      operationId,
      summary: operationId,
      tags: ["Registrar"],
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
  };
}

/** Writes a spec whose registrar `list` is the given path, fresh in the cache. */
async function writeSpec(dir: string, path: string, operationId: string) {
  await Deno.mkdir(join(dir, ".cache"), { recursive: true });
  await Deno.writeTextFile(
    join(dir, ".cache", "openapi.json"),
    JSON.stringify({
      openapi: "3.0.3",
      info: { title: "fixture", version: "1" },
      paths: { [path]: listOp(operationId) },
      components: { schemas: {} },
    }),
  );
}

async function generate(dir: string, ...args: string[]) {
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-all",
      MAIN,
      "--service",
      "registrar",
      "--output",
      dir,
      ...args,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    stderr: new TextDecoder().decode(out.stderr),
  };
}

const MODEL = join(
  "registrar",
  "extensions",
  "models",
  "cloudflare",
  "registrar.ts",
);

Deno.test("main: the endpoint guard refuses a moved name before writing anything", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeSpec(
      dir,
      "/accounts/{account_id}/registrar/extensions",
      "registrar-extension-list",
    );
    assertEquals((await generate(dir)).code, 0);
    const before = await Deno.readTextFile(join(dir, MODEL));

    // The next spec hands `list` to another endpoint.
    await writeSpec(
      dir,
      "/accounts/{account_id}/registrar/registrations",
      "registrar-domain-registration-list",
    );
    for (const extra of [[], ["--dry-run"]]) {
      const run = await generate(dir, "--notes", "x", ...extra);
      assertEquals(run.code, 1, extra.join(" "));
      assertStringIncludes(run.stderr, "registrar.list: GET");
      assertEquals(await Deno.readTextFile(join(dir, MODEL)), before);
    }

    // A misspelled service is refused, not ignored.
    const typo = await generate(dir, "--allow-moved", "registar.list");
    assertEquals(typo.code, 1);
    assertStringIncludes(typo.stderr, "registar.list: no such service");

    // Naming the move lets it through.
    const allowed = await generate(
      dir,
      "--notes",
      "x",
      "--allow-moved",
      "registrar.list",
    );
    assertEquals(allowed.code, 0, allowed.stderr);
    assertStringIncludes(
      await Deno.readTextFile(join(dir, MODEL)),
      "/registrar/registrations",
    );

    // The same allowance on the next run matches no move and is refused.
    const stale = await generate(dir, "--allow-moved", "registrar.list");
    assertEquals(stale.code, 1);
    assertStringIncludes(stale.stderr, "registrar.list: it does not move");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
