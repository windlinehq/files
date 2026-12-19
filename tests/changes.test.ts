import { defaults } from "../src/settings";
import { expect, test } from "bun:test";
import { chmod, link, mkdir, mkdtempDisposable, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { changeFiles, edit } from "../src/changes";

function context(root: string) {
  return { root, ...defaults, maxFileBytes: 1024, maxOutputBytes: 1024, signal: new AbortController().signal };
}

test("write requires explicit overwrite and edit is unique, literal and mode preserving", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, "changes-"));
  const ctx = context(dir.path);
  const path = "sub/file";
  const target = join(dir.path, path);
  const write = { kind: "write", path, content: "abc\n" } as const;
  expect(await changeFiles(write, ctx)).toContain("+abc");
  await expect(changeFiles(write, ctx)).rejects.toThrow("overwrite");
  await chmod(target, 0o755);
  const diff = await changeFiles(edit(path, "bc", "$&"), ctx);
  expect(diff).toContain("-abc");
  expect(diff).toContain("+a$&");
  expect((await stat(target)).mode & 0o777).toBe(0o755);
  await changeFiles({ ...write, content: "aaa", overwrite: true }, ctx);
  await expect(changeFiles(edit(path, "aa", "x"), ctx)).rejects.toThrow("Ambiguous");
  await expect(changeFiles(edit(path, "missing", "x"), ctx)).rejects.toThrow("not found");
  await expect(changeFiles(edit(path, "aaa", "x".repeat(1025)), ctx)).rejects.toThrow("exceeds");
  expect(await readFile(target, "utf8")).toBe("aaa");
  expect(await readdir(join(dir.path, "sub"))).toEqual(["file"]);
});

test("patch validates all changes before publishing and rejects conflicting paths", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, "patch-"));
  const ctx = { ...context(dir.path), workspaceIsolation: true };
  const apply = (body: string) => changeFiles("*** Begin Patch\n" + body + "\n*** End Patch", ctx);
  await writeFile(join(dir.path, "a"), "old\n");
  for (const body of [
    "*** Add File: b\n+one\n*** Delete File: missing",
    "*** Add File: b\n+one\n*** Add File: ./b\n+two",
    "*** Delete File: a\n*** Add File: ../escape\n+two",
    "*** Add File: b\n+one\n*** Update File: a\n@@\n-stale\n+new",
    "*** Add File: a\n+one", "*** Add File: .git/config\n+text",
  ]) await expect(apply(body)).rejects.toThrow();
  expect(await readdir(dir.path)).toEqual(["a"]);
  const diff = await apply("*** Add File: b\n+one\n*** Update File: a\n@@\n-old\n+new");
  expect(diff).toContain("Added b");
  expect(diff).toContain("Updated a");
  expect(await readFile(join(dir.path, "a"), "utf8")).toBe("new\n");
  await apply("*** Delete File: a");
  expect(await readdir(dir.path)).toEqual(["b"]);
});

test("writes refuse links, leave other hard links intact, and reject binary targets", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, "links-"));
  const root = join(dir.path, "project");
  await mkdir(root);
  const ctx = { ...context(root), workspaceIsolation: true };
  const outside = join(dir.path, "outside");
  await writeFile(outside, "keep");
  await link(outside, join(root, "hard"));
  await symlink(dir.path, join(root, "escape"));
  await writeFile(join(root, "binary"), Buffer.of(0));
  const write = (path: string) => changeFiles({ kind: "write", path, overwrite: true, content: "edited" }, ctx);
  for (const path of [outside, "escape/outside", "binary"]) await expect(write(path)).rejects.toThrow();
  await write("hard");
  expect(await readFile(outside, "utf8")).toBe("keep");
});
