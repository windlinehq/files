import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import type { PluginContext, PluginDefinition, SettingsSnapshot, ToolResult, ToolSpec } from "@windline/sdk";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

test("Core routes all eight tools and persists live settings in a disposable Windline home", async () => {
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
    name: "test-client", entry: "index.js", require: ["tools@1", "settings@1"],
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
      expect(ctx.scopes.providers("settings@1")).toContain(name);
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
        for (const permission of ["read", "write"]) {
          core.permissions.grantUserPermission(userId, "settings.providers." + name + "." + permission);
        }
      }
      const { token } = core.tokens.mint({ userId });
      const { delegation } = core.tokens.signDelegation({ token, plugin: name });
      const settings = async (method: string, payload = {}) => {
        const result = await ctx.scopes.call("settings@1", name, method, { ...payload, delegation }) as
          { ok: boolean; snapshot: SettingsSnapshot };
        if (!result.ok) throw new Error(JSON.stringify(result));
        const { sessionId, revision } = result.snapshot;
        return { sessionId, revision };
      };
      const opened = await settings("open");
      const external = "../shared";
      const file = join(home, "shared", "file.txt");
      const paths = ["sample.bin"];
      if (restart) {
        expect(await invoke("attach", { paths })).toContain("sample.bin");
        expect(await invoke("read", { path: ".local" })).toBe("1\tfirst\n[more lines available from line 2]");
        expect(await invoke("read", { path: ".local", endLine: 2 })).toBe("1\tfirst\n2\tsecond");
        expect(await invoke("list", {})).not.toContain(".local");
        expect(await invoke("read", { path: file })).toBe("1\tpatched");
        const cleared = await settings("change", {
          ...opened, mode: "live", inputId: "workspaceIsolation", op: "clear",
        });
        await settings("save", cleared);
        await expect(invoke("read", { path: file })).rejects.toThrow("outside");

        expect(await invoke("read", { path: "a.txt" })).toContain("truncated");
        continue;
      }
      const specs = await call("listTools") as ToolSpec[];
      expect(specs.map(t => t.name)).toEqual(["read", "list", "glob", "search", "write", "edit", "apply_patch", "attach"]);
      expect(specs.every(t => t.provider === name && t.tags?.includes("files"))).toBe(true);
      expect(specs.filter(t => !t.deferred).map(t => t.name)).toEqual(["read", "search", "edit", "attach"]);
      expect(await call("listTools", { tags: ["patch"] })).toEqual([specs[6]]);
      expect(await call("getTool", "read")).toEqual(specs[0]);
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
      const raised = await settings("change", {
        ...opened, mode: "live", inputId: "maxAttachmentBytes", op: "set", value: 1025,
      });
      expect(await invoke("attach", { paths })).toContain("sample.bin");
      const unlocked = await settings("change", {
        ...raised, mode: "live", inputId: "workspaceIsolation", op: "set", value: false,
      });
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

      const changed = await settings("change", {
        ...unlocked, mode: "live", inputId: "maxOutputBytes", op: "set", value: 256,
      });
      await writeFile(join(workspaceDir, ".local"), "first\nsecond");
      expect(await invoke("list", {})).toContain(".local");
      const length = await settings("change", {
        ...changed, mode: "live", inputId: "defaultReadLines", op: "set", value: 1,
      });
      const patterns = await settings("change", {
        ...length, mode: "configured", inputId: "ignorePatterns", op: "set", value: [".local"],
      });
      expect(await invoke("search", { pattern: "second" })).toContain(".local");
      await settings("save", patterns);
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
