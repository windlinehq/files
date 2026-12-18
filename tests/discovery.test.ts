import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FileContext } from "../src/workspace.js";
import { discover } from "../src/discovery.js";

describe("discover", () => {
  let tempDirectory: string;
  let root: string;
  let ctx: FileContext;

  beforeEach(async () => {
    tempDirectory = await mkdtemp(join(import.meta.dir, ".discovery-test-"));
    root = await realpath(tempDirectory);
    ctx = {
      root,
      workspaceIsolation: true,
      maxOutputBytes: 16_384,
      maxFileBytes: 4_096,
      signal: new AbortController().signal,
    };
  });

  afterEach(async () => {
    await rm(tempDirectory, { recursive: true, force: true });
  });

  it("lists immediate entries, sorts them, and omits hidden entries and symlinks by default", async () => {
    await writeFile(join(root, "z.txt"), "z");
    await writeFile(join(root, "a.txt"), "abc");
    await writeFile(join(root, ".secret"), "hidden");
    await mkdir(join(root, "folder"));
    await symlink(join(root, "a.txt"), join(root, "linked.txt"));

    const entries = parseRecords(await discover("list", {}, ctx));
    expect(entries).toEqual([
      { path: "a.txt", type: "file", sizeBytes: 3 },
      { path: "folder", type: "directory" },
      { path: "z.txt", type: "file", sizeBytes: 1 },
    ]);

    const withHidden = parseRecords(await discover("list", { hidden: true }, ctx));
    expect(withHidden.map((entry) => entry.path)).toContain(".secret");
    expect(withHidden.map((entry) => entry.path)).not.toContain("linked.txt");
  });

  it("matches glob patterns under path and skips hidden and generated directories by default", async () => {
    await mkdir(join(root, "src", "nested"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(root, ".hidden"), { recursive: true });
    await writeFile(join(root, "src", "main.ts"), "main");
    await writeFile(join(root, "src", "nested", "util.ts"), "util");
    await writeFile(join(root, "src", "note.txt"), "note");
    await writeFile(join(root, "node_modules", "pkg", "generated.ts"), "generated");
    await writeFile(join(root, ".hidden", "secret.ts"), "secret");

    const entries = parseRecords(await discover("glob", { pattern: "**/*.ts" }, ctx));
    expect(entries.map((entry) => entry.path)).toEqual(["src/main.ts", "src/nested/util.ts"]);

    const scoped = parseRecords(await discover("glob", { path: "src", pattern: "**/*.ts" }, ctx));
    expect(scoped.map((entry) => entry.path)).toEqual(["src/main.ts", "src/nested/util.ts"]);
    await expect(discover("glob", { pattern: "../**/*.ts" }, ctx)).rejects.toThrow("parent-directory");
  });

  it("searches literal text by line, supports case folding and a glob filter", async () => {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "a.txt"), "first\nNeedle here\nlast Needle\n");
    await writeFile(join(root, "src", "b.md"), "Needle in markdown\n");

    const entries = parseRecords(await discover("search", {
      path: "src",
      pattern: "needle",
      caseSensitive: false,
      glob: "*.txt",
    }, ctx));
    expect(entries).toEqual([
      { path: "src/a.txt", line: 2, text: "Needle here" },
      { path: "src/a.txt", line: 3, text: "last Needle" },
    ]);

    expect(await discover("search", { path: "src", pattern: "needle", glob: "*.txt" }, ctx))
      .toBe("No results found.");
  });

  it("caps search results at the requested limit", async () => {
    await writeFile(join(root, "a.txt"), "hit\nhit\n");

    const entries = parseRecords(await discover("search", { pattern: "hit", limit: 1 }, ctx));
    expect(entries).toEqual([{ path: "a.txt", line: 1, text: "hit" }, { truncated: true, reason: "limit" }]);
  });

  it("keeps the match visible in long lines and marks incomplete globs", async () => {
    await writeFile(join(root, "a.txt"), "x".repeat(900) + "needle");
    await writeFile(join(root, "b.txt"), "ordinary text");
    const entries = parseRecords(await discover("search", { pattern: "needle" }, ctx));
    expect(entries[0].text).toContain("needle");
    const glob = parseRecords(await discover("glob", { pattern: "*.txt", limit: 1 }, ctx));
    expect(glob[1]).toEqual({ truncated: true, reason: "limit" });
  });

  it("skips files larger than maxFileBytes", async () => {
    await writeFile(join(root, "small.txt"), "nothing here\n");
    await writeFile(join(root, "large.txt"), "hit".repeat(2_000));

    const entries = parseRecords(await discover("search", { pattern: "hit" }, ctx));
    expect(entries).toEqual([{ skippedFiles: 1 }]);
  });

  it("validates required patterns and rejects cancellation", async () => {
    await expect(discover("glob", {}, ctx)).rejects.toThrow("glob requires a pattern");
    await expect(discover("search", {}, ctx)).rejects.toThrow("search requires a pattern");

    const controller = new AbortController();
    controller.abort();
    await expect(discover("list", {}, { ...ctx, signal: controller.signal })).rejects.toThrow();
  });
});

function parseRecords(result: string): Array<Record<string, string | number | boolean>> {
  return result.split("\n").map((line) => JSON.parse(line) as Record<string, string | number | boolean>);
}
