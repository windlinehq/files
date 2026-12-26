import { expect, test } from "bun:test";
import type { CliPrompts } from "@windline/sdk";
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../../core/src/cli";

test("Files setup preserves isolation fallbacks and requires confirmation to widen access", async () => {
  for (const legacy of [false, true]) {
    await using temp = await mkdtempDisposable(join(tmpdir(), "files-setup-"));
    const home = temp.path;
    const plugins = join(home, "plugins");
    const path = join(home, "config.toml");
    const original = '[windline-files]\nmaxFileBytes = 65536\nignorePatterns = ["private-ignore-pattern"]\n';
    await mkdir(plugins);
    await symlink(resolve(import.meta.dir, ".."), join(plugins, "windline-files"), "dir");
    if (legacy) await mkdir(join(home, "data", "windline-files"), { recursive: true });
    await writeFile(path, original);

    const output: string[] = [];
    const record = (line: string) => output.push(line);
    let choice = "keep";
    let save = false;
    let allowPrompts = false;
    const prompts: CliPrompts = {
      async select(_, choices) {
        expect(allowPrompts).toBe(true);
        const mode = legacy ? "Workspace only" : "Allow paths outside the workspace";
        expect(choices[0].label).toBe(`Keep current (${mode})`);
        return choices.find(option => option.value === choice)!.value;
      },
      async text(message, options) {
        expect(allowPrompts).toBe(true);
        expect(options?.validate?.("0")).toBeDefined();
        expect(options?.validate?.("1.5")).toBeDefined();
        expect(options?.validate?.("100000001")).toBeDefined();
        return message.includes("line") ? "42" : "512";
      },
      async confirm(question, initialValue) {
        expect(allowPrompts).toBe(true);
        expect(initialValue).toBe(false);
        if (choice === "outside" && legacy) {
          expect(question).toContain("read and write outside");
          expect(output.join("\n")).toContain("Workspace only -> Allow paths outside the workspace");
        }
        return save;
      },
      async multiselect() { throw new Error("Unexpected multiselect"); },
      async password() { throw new Error("Unexpected password"); },
    };
    const run = (args: string[], interactive = true) =>
      runCli(["plugin", "files", ...args], { out: record, err: record }, { home, interactive, pluginPrompts: prompts });

    expect(await run(["setup", "--help"])).toBe(0);
    expect(output.join("\n")).toContain("workspace isolation");
    expect(await run(["setup"], false)).toBe(2);
    expect(await run(["setup", "--json"])).toBe(2);

    allowPrompts = true;
    choice = "outside";
    expect(await run(["setup"])).toBe(0);
    expect(await readFile(path, "utf8")).toBe(original);

    choice = "keep";
    save = true;
    expect(await run(["setup"])).toBe(0);
    const saved = {
      defaultReadLines: 42, maxOutputBytes: 512, maxFileBytes: 65536, ignorePatterns: ["private-ignore-pattern"],
    };
    expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({ "windline-files": saved });
    expect(output.join("\n")).toContain("2000 -> 42");

    choice = legacy ? "outside" : "workspace";
    expect(await run(["setup"])).toBe(0);
    expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({
      "windline-files": { ...saved, workspaceIsolation: !legacy },
    });
    expect(output.join("\n")).not.toContain("private-ignore-pattern");
  }
});
