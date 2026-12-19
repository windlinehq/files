import { defaults } from "../src/settings";
import { expect, test } from "bun:test";
import { mkdtempDisposable, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attach, read } from "../src/read";
import { bounded, resolvePath } from "../src/workspace";

test("read numbers inclusive lines, caps UTF-8 text, and detects binary data and images", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, "read-"));
  const ctx = { root: dir.path, ...defaults, signal: new AbortController().signal, maxOutputBytes: 256, maxFileBytes: 1024 };
  const path = "file";
  const file = join(dir.path, path);
  await writeFile(file, "a\r\nb\r\nc\r\n");
  expect(await read({ path, startLine: 2, endLine: 2 }, ctx)).toEqual({
    type: "text", text: "2\tb\n[more lines available from line 3]",
  });
  expect(await read({ path: file, startLine: 3 }, ctx)).toEqual({ type: "text", text: "3\tc" });
  await expect(read({ path, startLine: 4 }, ctx)).rejects.toThrow("beyond");
  const capped = bounded("漢".repeat(100), 256);
  expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(256);
  expect(capped).not.toContain("�");
  await writeFile(file, Buffer.alloc(1025));
  await expect(read({ path }, ctx)).rejects.toThrow("exceeds");
  await writeFile(file, Buffer.of(0, 12));
  await expect(read({ path }, ctx)).rejects.toThrow("binary");
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await writeFile(file, Buffer.from(data, "base64"));
  expect(await read({ path }, ctx)).toEqual({ type: "image", mimeType: "image/png", data });
  await expect(read({ path, startLine: 1 }, ctx)).rejects.toThrow("text");
});

test("new and existing paths must stay below the root without crossing links", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, "paths-"));
  const ctx = { root: dir.path, workspaceIsolation: true };
  await symlink("..", join(dir.path, "parent"));
  await symlink("missing", join(dir.path, "dangling"));
  for (const path of ["../sibling", dir.path + "-suffix", "parent/child", "dangling", "bad-\ud800"]) {
    await expect(resolvePath(ctx, path)).rejects.toThrow();
  }
  expect(await resolvePath(ctx, "new/child")).toBe(join(dir.path, "new/child"));
});

test("attach defaults to 20 MiB independently of the regular file limit", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, "attach-"));
  const ctx = { root: dir.path, ...defaults, signal: new AbortController().signal };
  const path = "export.zip";
  const target = join(dir.path, path);
  const limit = 20 * 1024 * 1024;
  await writeFile(target, "");
  await truncate(target, limit);
  await expect(read({ path }, ctx)).rejects.toThrow("2097152 bytes");
  const result = await attach({ paths: [path] }, ctx);
  expect(Buffer.byteLength(result.attachments[0].data, "base64")).toBe(limit);
  await truncate(target, limit + 1);
  await expect(attach({ paths: [path] }, ctx)).rejects.toThrow("20971520 bytes");
});
