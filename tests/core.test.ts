import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import type { ConfigDescription, ConfigPatch, PluginContext, PluginDefinition, ToolResult, ToolSpec } from "@windline/sdk";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

test("Core routes all eight tools and persists live config in a disposable Windline home", async () => {
  await using temp = await mkdtempDisposable(join(import.meta.dir, "core-"));
  const home = temp.path;
  const workspaceDir = join(home, "project");
  const name = "windline-files";
  const fixture = join(home, "plugins", "test-client");
  await mkdir(workspaceDir);
  await mkdir(fixture, { recursive: true });
  await symlink(resolve(import.meta.dir, ".."), join(home, "plugins", name), "dir");
  await writeFile(join(home, "config.toml"), "[windline-files]\nworkspaceIsolation = true\nmaxOutputBytes = 1024\nmaxAttachmentBytes = 1024\n");
  await writeFile(join(fixture, "windline.json"), JSON.stringify({
    name: "test-client", entry: "index.js", require: ["tools@1"],
  }));
  let ctx!: PluginContext;
  const entry = join(fixture, "index.js");
  await writeFile(entry, "export default {};");
  Object.assign((await import(entry)).default, {
    init(context) { ctx = context; },
  } satisfies PluginDefinition);

  for (const restart of [false, true]) {
    const core = await startCore({ home, log() {} });
    try {
      expect(core.rejected).toEqual([]);
      const call = (method: string, ...args: unknown[]) => ctx.scopes.call("tools@1", name, method, ...args);
      const invoke = async (name: string, input: unknown) => {
        const result = await call("invokeTool", { callId: crypto.randomUUID(), workspaceDir, name, input }) as ToolResult;
        const first = result.content[0];
        if (first?.type !== "text" || result.isError) throw new Error(JSON.stringify(result));
        return first.text;
      };
      const userId = "tester";
      if (!restart) {
        core.permissions.createUser(userId);
        core.permissions.attachPrincipal("plugin:test-client", userId);
        for (const permission of ["read", "write", "override"]) {
          core.permissions.grantUserPermission(userId, "config.plugins." + name + "." + permission);
        }
      }
      const { token } = core.tokens.mint({ userId });
      let config: ConfigDescription = await ctx.config.describe(token, name);
      const patchConfig = async (patch: ConfigPatch) => {
        config = await ctx.config.patch(token, name, config.revision, patch);
        return config;
      };
      if (restart) {
        expect(config.values).toMatchObject({
          workspaceIsolation: false,
          maxOutputBytes: 256,
          maxAttachmentBytes: 1025,
          defaultReadLines: 1,
          ignorePatterns: [".local"],
        });
      } else {
        expect(config.values).toMatchObject({ workspaceIsolation: true, maxOutputBytes: 1024, maxAttachmentBytes: 1024 });
      }
      const external = "../shared";
      const file = join(home, "shared", "file.txt");
      const paths = ["sample.bin"];
      if (restart) {
        expect(await invoke("attach", { paths })).toContain("sample.bin");
        expect(await invoke("read", { path: ".local" })).toBe("1\tfirst\n[more lines available from line 2]");
        expect(await invoke("read", { path: ".local", endLine: 2 })).toBe("1\tfirst\n2\tsecond");
        expect(await invoke("list", {})).not.toContain(".local");
        expect(await invoke("read", { path: file })).toBe("1\tpatched");
        await patchConfig({ workspaceIsolation: null });
        expect(config.values).not.toHaveProperty("workspaceIsolation");
        expect(await invoke("read", { path: file })).toBe("1\tpatched");

        expect(await invoke("read", { path: "a.txt" })).toContain("truncated");
        continue;
      }
      const specs = await call("listTools") as ToolSpec[];
      expect(specs.map(t => t.name)).toEqual(["read", "list", "glob", "search", "write", "edit", "apply_patch", "attach"]);
      expect(specs.every(t => t.provider === name && t.tags?.includes("files"))).toBe(true);
      expect(specs.filter(t => !t.deferred).map(t => t.name)).toEqual(["read", "search", "edit", "attach"]);
      expect(await call("listTools", { tags: ["patch"] })).toEqual([specs[6]]);
      expect(await call("getTool", "read")).toEqual(specs[0]);

      const scopedFile = "scoped-config.txt";
      await writeFile(join(workspaceDir, scopedFile), "one\ntwo\nthree");
      const shortRead = await ctx.config.createContext({ id: "files-short-read" });
      await shortRead.patch(name, { defaultReadLines: 1 });
      const mediumRead = await ctx.config.createContext({ id: "files-medium-read" });
      await mediumRead.patch(name, { defaultReadLines: 2 });
      const readScoped = () => invoke("read", { path: scopedFile });
      const [shortResult, mediumResult] = await Promise.all([
        ctx.config.run([shortRead], readScoped),
        ctx.config.run([mediumRead], readScoped),
      ]);
      expect(shortResult).toBe("1\tone\n[more lines available from line 2]");
      expect(mediumResult).toBe("1\tone\n2\ttwo\n[more lines available from line 3]");
      expect(await ctx.config.run([shortRead], readScoped)).toBe(shortResult);
      expect(await readScoped()).toBe("1\tone\n2\ttwo\n3\tthree");
      const isolation = await ctx.config.createContext({ id: "files-isolation" });
      await expect(isolation.patch(name, { workspaceIsolation: false }))
        .rejects.toThrow("does not allow contextual overrides");

      const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      await writeFile(join(workspaceDir, "image.png"), Buffer.from(data, "base64"));
      expect(await call("invokeTool", {
        name: "read", callId: "image", workspaceDir, input: { path: "image.png" },
      })).toEqual({ content: [{ type: "image", mimeType: "image/png", data }] });
      const path = "a.txt";
      expect(await invoke("write", { path, content: "hello\n" })).toContain("Added");
      expect(await invoke("edit", { path, oldText: "hello", newText: "world" })).toContain("+world");
      expect(await invoke("read", { path })).toBe("1\tworld");
      expect(await call("invokeTool", {
        name: "attach", callId: "send", workspaceDir, input: { paths: ["image.png", path] },
      })).toEqual({
        content: [{ type: "text", text: 'Attached "image.png", "a.txt"' }],
        attachments: [
          { name: "image.png", mimeType: "image/png", data },
          { name: path, mimeType: "text/plain", data: Buffer.from("world\n").toString("base64") },
        ],
      });
      for (const paths of [[], [path, path], [path, file], ["."], ["missing"]]) {
        const result = await call("invokeTool", { name: "attach", callId: crypto.randomUUID(), workspaceDir, input: { paths } });
        expect(result).toMatchObject({ isError: true });
        expect(result).not.toHaveProperty("attachments");
      }
      expect(await invoke("list", {})).toContain(path);
      expect(await invoke("glob", { pattern: "**/*.txt" })).toContain(path);
      expect(await invoke("search", { pattern: "world" })).toContain(path);
      expect(await invoke("apply_patch", {
        patch: "*** Begin Patch\n*** Update File: a.txt\n@@\n-world\n+" + "x".repeat(500) + "\n*** End Patch",
      })).toContain("-world");
      expect(await invoke("read", { path })).not.toContain("truncated");

      await expect(invoke("write", { path: file, content: "blocked" })).rejects.toThrow("outside");
      await expect(invoke("list", { path: ".." })).rejects.toThrow("outside");
      await writeFile(join(workspaceDir, paths[0]), Buffer.alloc(1025, 65));
      await expect(invoke("attach", { paths })).rejects.toThrow("1024 bytes");
      expect(await invoke("read", { path: paths[0] })).toContain("AAA");
      await patchConfig({ maxAttachmentBytes: 1025 });
      expect(await invoke("attach", { paths })).toContain("sample.bin");
      await patchConfig({ workspaceIsolation: false });
      expect(await invoke("write", { path: file, content: "hello" })).toContain("Added");
      expect(await invoke("edit", { path: external + "/file.txt", oldText: "hello", newText: "edited" })).toContain("+edited");
      expect(await invoke("apply_patch", {
        patch: "*** Begin Patch\n*** Update File: ../shared/file.txt\n@@\n-edited\n+patched\n*** End Patch",
      })).toContain("+patched");
      for (const [tool, args] of [
        ["list", {}], ["glob", { pattern: "*.txt" }], ["search", { pattern: "patched" }],
      ] as const) {
        expect(await invoke(tool, { path: external, ...args })).toContain("../shared/file.txt");
      }
      await symlink("shared", join(home, "alias"));
      await expect(invoke("read", { path: "../alias/file.txt" })).rejects.toThrow("Symbolic links");
      await expect(invoke("write", { path: "../shared/.git/config", content: "" })).rejects.toThrow("Git metadata");

      await patchConfig({ maxOutputBytes: 256 });
      await writeFile(join(workspaceDir, ".local"), "first\nsecond");
      expect(await invoke("list", {})).toContain(".local");
      await patchConfig({ defaultReadLines: 1 });
      await patchConfig({ ignorePatterns: [".local"] });
      expect(await invoke("search", { pattern: "second" })).not.toContain(".local");
      expect(await invoke("read", { path })).toContain("truncated");
    } finally {
      await core.stop();
      expect(core.unloadErrors).toEqual([]);
    }
  }
}, 15000);

test("fresh Files installs start unrestricted and existing empty data directories retain isolation", async () => {
  for (const legacy of [false, true]) {
    await using temp = await mkdtempDisposable(join(import.meta.dir, "defaults-"));
    const home = temp.path;
    const name = "windline-files";
    const fixture = join(home, "plugins", "client");
    await mkdir(fixture, { recursive: true });
    await symlink(resolve(import.meta.dir, ".."), join(home, "plugins", name), "dir");
    if (legacy) await mkdir(join(home, "data", name), { recursive: true });
    await writeFile(join(fixture, "windline.json"), JSON.stringify({ name: "client", entry: "index.js", require: ["tools@1"] }));
    const entry = join(fixture, "index.js");
    await writeFile(entry, "export default {};");
    let ctx!: PluginContext;
    Object.assign((await import(entry)).default, { init(context: PluginContext) { ctx = context; } });
    for (let i = 0; i < 2; i++) {
      const core = await startCore({ home, log() {} });
      try {
        expect(core.rejected).toEqual([]);
        const userId = "tester";
        if (i === 0) {
          core.permissions.createUser(userId);
          core.permissions.grantUserPermission(userId, "config.plugins." + name + ".read");
        }
        const { token } = core.tokens.mint({ userId });
        const config: ConfigDescription = await ctx.config.describe(token, name);
        expect(config.values).toEqual({});
        expect(config.displays).toContainEqual({
          title: "Workspace isolation fallback",
          text: legacy
            ? "Enabled for older installations without a creation marker."
            : "Disabled for new installations with a creation marker.",
          group: "Workspace",
        });
        const result = await ctx.scopes.call("tools@1", name, "invokeTool", {
          callId: crypto.randomUUID(), workspaceDir: fixture, name: "read", input: { path: "../../config.toml" },
        }) as ToolResult;
        expect(Boolean(result.isError)).toBe(legacy);
      } finally {
        await core.stop();
      }
    }
  }
});
