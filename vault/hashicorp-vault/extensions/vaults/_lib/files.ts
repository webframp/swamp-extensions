/**
 * Bounded, regular-file-only reads for the small files the provider trusts: a
 * token file, a service-account JWT, a CA bundle, resolv.conf.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

/**
 * Reads `path` as text, refusing anything but a regular file of at most
 * `maxBytes`.
 *
 * The path is checked before it is opened, because opening a FIFO blocks, and
 * the open handle is checked again, so a directory or device swapped in
 * between the two is refused. A FIFO swapped in after the check still blocks
 * the open: Deno has no non-blocking open, and the swap needs write access to
 * the directory, which already lets an attacker replace the file itself. Only
 * `maxBytes + 1` bytes are ever read, so a file that grows after the check,
 * or a device such as /dev/zero, cannot exhaust memory.
 * Throws an Error whose message is the reason alone, for the caller to wrap.
 */
export function readBoundedTextFileSync(
  path: string,
  maxBytes: number,
): string {
  if (!Deno.statSync(path).isFile) throw new Error("not a regular file");
  const file = Deno.openSync(path, { read: true });
  try {
    if (!file.statSync().isFile) throw new Error("not a regular file");
    const buffer = new Uint8Array(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = file.readSync(buffer.subarray(length));
      if (n === null) break;
      length += n;
    }
    if (length > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
    return new TextDecoder().decode(buffer.subarray(0, length));
  } finally {
    file.close();
  }
}
