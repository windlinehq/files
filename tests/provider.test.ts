import { expect, test } from "bun:test";
import type { ConfigRecord, PluginContext, ToolInvocationRequest } from "@windline/sdk";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tools } from "../src/provider";

const owner = { caller: "plugin:caller" };
const other = { caller: "plugin:other" };
const admin = { caller: "plugin:admin" };
function provider(workspaceIsolation = true) {
  let values: ConfigRecord = {};
  const context = {
    name: "windline-files",
    config: { get: () => values },
    permissions: { check: ({ principal }: { principal: string }) => ({ allowed: principal === admin.caller }) },
    tokens: { verifyDelegation: () => ({ userId: "verified" }) },
  } as unknown as PluginContext;
  return {
    ...tools(context, workspaceIsolation),
    setConfig(next: ConfigRecord) { values = next; },
  };
}

test("schemas reject unexpected fields, invalid ranges, missing workspace and bad delegation", async () => {
  const { scope } = provider();
  const request = { name: "read", callId: "invalid", workspaceDir: import.meta.dir, input: { path: "a" } };
  const invalid: Partial<ToolInvocationRequest>[] = [
    { input: { path: "a", startLine: 3, endLine: 2 } },
    { input: { path: "a", startLine: 0 } },
    { input: { path: "a", workspaceDir: "/" } },
    { workspaceDir: undefined }, { workspaceDir: "." }, { timeoutMs: -1 },
    { name: "write", input: { path: "a", content: "a", overwrite: "true" } },
    { name: "edit", input: { path: "a", oldText: "", newText: "b" } },
    { name: "glob", input: {} }, { name: "list", input: { limit: 1 } }, { name: "search", input: { pattern: "x", hidden: false } },
    { name: "search", input: { pattern: "x\ny" } },
    { name: "apply_patch", input: { patch: "" } },
  ];
  for (const override of invalid) {
    expect((await scope.invokeTool(owner, { ...request, ...override })).errorCode).toBe("TOOL_INVALID_INPUT");
  }
  expect((await scope.invokeTool(owner, { ...request, name: "missing" })).errorCode).toBe("TOOL_NOT_FOUND");
  expect((await scope.invokeTool(owner, {
    ...request, delegation: "proof", ownerUserId: "other",
  })).errorCode).toBe("TOOL_PERMISSION_DENIED");
  expect(await scope.listToolRuns(owner)).toEqual([]);
});

test("cancel, delegation, history access and unload respect caller identity", async () => {
  const { scope, close } = provider();
  const request = {
    name: "write", callId: "pending", workspaceDir: import.meta.dir, delegation: "proof",
    input: { path: "unused", content: "sensitive" },
  };
  const pending = scope.invokeTool(owner, request);
  const denied = scope.cancelToolRun(other, request.callId);
  const cancelled = scope.cancelToolRun(admin, request.callId);
  expect(await denied).toBe(false);
  expect(await cancelled).toBe(true);
  expect(await pending).toMatchObject({ cancelled: true, errorCode: "TOOL_ABORTED" });
  expect(await scope.getToolRun(other, request.callId)).toBeNull();
  const record = await scope.getToolRun(admin, request.callId);
  expect(record).toMatchObject({ status: "aborted", ownerUserId: "verified" });
  expect(JSON.stringify(record)).not.toContain("sensitive");
  expect(await scope.listToolRuns(owner, { status: "aborted" })).toEqual([record!]);
  expect((await scope.invokeTool(owner, request)).errorCode).toBe("TOOL_INVALID_INPUT");
  const unloading = scope.invokeTool(owner, { ...request, callId: "second" });
  await close();
  expect((await unloading).errorCode).toBe("TOOL_PROVIDER_UNLOADED");
  expect(await scope.listToolRuns(owner)).toEqual([]);
});

test("concurrent edits serialize so a stale second edit fails", async () => {
  await using temp = await mkdtempDisposable(join(import.meta.dir, "queue-"));
  const { scope } = provider();
  const workspaceDir = temp.path;
  const path = "sample";
  const invoke = (name: string, input: unknown) =>
    scope.invokeTool(owner, { name, input, workspaceDir, callId: crypto.randomUUID() });
  const [write, first, second] = await Promise.all([
    invoke("write", { path, content: "initial" }),
    invoke("edit", { path, oldText: "initial", newText: "first" }),
    invoke("edit", { path, oldText: "initial", newText: "second" }),
  ]);
  expect(write.isError).toBeFalsy();
  expect(first.isError).toBeFalsy();
  expect(second.isError).toBe(true);
  expect(await readFile(join(workspaceDir, path), "utf8")).toBe("first");
});

test("with isolation off, calls without a project resolve paths from the working directory", async () => {
  await using temp = await mkdtempDisposable(join(import.meta.dir, "no-project-"));
  const { scope, close } = provider(false);
  const file = join(temp.path, "test.txt");
  try {
    const write = await scope.invokeTool(owner, {
      name: "write", callId: "write", input: { path: relative(process.cwd(), file), content: "hello" },
    });
    expect(write.isError).toBeFalsy();
    const read = await scope.invokeTool(owner, { name: "read", callId: "read", input: { path: file } });
    expect(read.content).toEqual([{ type: "text", text: "1\thello" }]);
  } finally {
    await close();
  }
});

test("each call uses a fresh committed config snapshot", async () => {
  await using temp = await mkdtempDisposable(join(import.meta.dir, "config-snapshot-"));
  const { scope, setConfig, close } = provider();
  const file = join(temp.path, "snapshot.txt");
  try {
    setConfig({ workspaceIsolation: false });
    const write = await scope.invokeTool(owner, {
      name: "write", callId: "snapshot-write", input: { path: relative(process.cwd(), file), content: "live" },
    });
    expect(write.isError).toBeFalsy();

    setConfig({ workspaceIsolation: true });
    const read = await scope.invokeTool(owner, {
      name: "read", callId: "snapshot-read", input: { path: file },
    });
    expect(read.errorCode).toBe("TOOL_INVALID_INPUT");
  } finally {
    await close();
  }
});
