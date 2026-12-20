import { expect, test } from "bun:test";
import type { ConfigRecord } from "@windline/sdk";
import { readFileSync } from "node:fs";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaults, filesConfig, validateConfig, workspaceIsolationFallback } from "../src/config";

test("only the default read length accepts contextual overrides", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../windline.json"), "utf8")) as {
    config: { properties: Record<string, { "x-windline"?: Record<string, unknown> }> };
  };
  const contextual = Object.entries(manifest.config.properties)
    .filter(([, field]) => field["x-windline"]?.contextual === true)
    .map(([key]) => key);
  expect(contextual).toEqual(["defaultReadLines"]);
  for (const key of ["workspaceIsolation", "ignorePatterns", "maxFileBytes", "maxAttachmentBytes", "maxOutputBytes"]) {
    expect(manifest.config.properties[key]?.["x-windline"]?.contextual).toBeUndefined();
  }
});

test("config defaults preserve the workspace isolation install fallback", async () => {
  await using temp = await mkdtempDisposable(join(import.meta.dir, "config-defaults-"));

  expect(await workspaceIsolationFallback(temp.path)).toBe(true);
  await writeFile(join(temp.path, ".windline-created"), "");
  expect(await workspaceIsolationFallback(temp.path)).toBe(false);

  expect(filesConfig({}, true)).toEqual({ ...defaults, workspaceIsolation: true });
  expect(filesConfig({}, false)).toEqual(defaults);
  expect(filesConfig({ workspaceIsolation: false, maxOutputBytes: 256 }, true)).toMatchObject({
    workspaceIsolation: false,
    maxOutputBytes: 256,
  });
});

test("config validation rejects unsafe or ambiguous ignore patterns", () => {
  for (const patterns of [
    null,
    "src/**",
    [""],
    ["   "],
    ["src", "src"],
    ["../outside"],
    ["/absolute/path"],
    ["C:/absolute/path"],
    ["src\\nested"],
    ["x".repeat(1025)],
  ]) {
    expect(() => validateConfig({ ignorePatterns: patterns } as ConfigRecord)).toThrow(
      "Enter unique, nonempty relative globs without parent directory segments.",
    );
  }

  expect(() => validateConfig({ ignorePatterns: ["node_modules", "src/generated/**", "*.tmp"] }))
    .not.toThrow();
  expect(() => validateConfig({})).not.toThrow();
});
