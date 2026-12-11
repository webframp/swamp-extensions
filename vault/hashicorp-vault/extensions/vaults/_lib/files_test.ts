// SPDX-License-Identifier: Apache-2.0

import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { readBoundedTextFileSync } from "./files.ts";

/** A temp dir under the one path the test task may read and write. */
async function makeTestDir(): Promise<string> {
  await Deno.mkdir(".test-tmp", { recursive: true });
  return await Deno.makeTempDir({ dir: ".test-tmp" });
}

Deno.test("readBoundedTextFileSync: reads a regular file up to the limit", async () => {
  const dir = await makeTestDir();
  try {
    await Deno.writeTextFile(`${dir}/ok`, "12345");
    assertEquals(readBoundedTextFileSync(`${dir}/ok`, 5), "12345");
    assertEquals(readBoundedTextFileSync(`${dir}/ok`, 64), "12345");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("readBoundedTextFileSync: refuses a file over the limit, a directory, or a missing path", async () => {
  const dir = await makeTestDir();
  try {
    await Deno.writeTextFile(`${dir}/big`, "123456");
    assertThrows(
      () => readBoundedTextFileSync(`${dir}/big`, 5),
      Error,
      "larger than 5 bytes",
    );
    assertThrows(
      () => readBoundedTextFileSync(dir, 5),
      Error,
      "not a regular file",
    );
    assertThrows(() => readBoundedTextFileSync(`${dir}/missing`, 5));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
