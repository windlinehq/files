import Ajv2020 from "ajv/dist/2020.js";
import type { JsonSchema, ToolResult, ToolResultPart, ToolSpec } from "@windline/sdk";
import { changeFiles, edit } from "./changes";
import { discover } from "./discovery";
import { attach, read } from "./read";
import type { FileContext } from "./workspace";

const ajv = new Ajv2020({ ownProperties: true });
const path = { type: "string", minLength: 1, maxLength: 4096, pattern: "^[^\\u0000]+$",
  description: "Absolute or relative path. Relative paths start at the project root, or the working directory without a project. Workspace isolation restricts access to the project when enabled." };
const line = { type: "integer", minimum: 1, maximum: 100000000 };
const text = { type: "string", maxLength: 8388608, pattern: "^[^\\u0000]*$" };
const glob = { type: "string", minLength: 1, maxLength: 1024, description: "Glob relative to the search directory, e.g. **/*.ts." };
export const catalog = new Map<string, {
  spec: ToolSpec;
  validate: (input: unknown) => input is Record<string, unknown>;
  execute: (input: unknown, ctx: FileContext) => Promise<string | ToolResultPart | ToolResult>;
}>();

function tool<T>(
  name: string, description: string, tags: string[], required: string[], properties: JsonSchema,
  execute: (input: T, ctx: FileContext) => Promise<string | ToolResultPart | ToolResult>,
) {
  const inputSchema = { type: "object", additionalProperties: false, properties, required };
  const spec: ToolSpec = {
    provider: "windline-files", name, description, tags: ["files", ...tags], inputSchema,
    deferred: !["read", "search", "edit", "attach"].includes(name),
    idempotency: tags.includes("write") ? "non_idempotent" : "read_only",
  };
  catalog.set(name, { spec, validate: ajv.compile<Record<string, unknown>>(inputSchema), execute: (input, ctx) => execute(input as T, ctx) });
}

tool("read", "Read numbered UTF-8 lines (1-based, inclusive, configurable default length) or a PNG, JPEG, GIF or WebP image.",
  ["read", "image"], ["path"], { path, startLine: line, endLine: line }, read);

type DiscoveryInput = Parameters<typeof discover>[1];
tool<DiscoveryInput>("list", "List immediate directory entries. Defaults to the project root.",
  ["read", "directory"], [], { path }, (input, ctx) => discover("list", input, ctx));
tool<DiscoveryInput>("glob", "Find files by glob pattern, recursively from path or the project root.",
  ["read", "find"], ["pattern"], { path, pattern: glob }, (input, ctx) => discover("glob", input, ctx));
tool<DiscoveryInput>("search", "Find literal text in files. Returns paths, line numbers and matching lines.",
  ["read", "grep", "search"], ["pattern"], { path, glob,
    pattern: { type: "string", minLength: 1, maxLength: 4096, pattern: "^[^\\r\\n\\u0000]+$" },
    caseSensitive: { type: "boolean", description: "Match case exactly (default true)." },
  }, (input, ctx) => discover("search", input, ctx));

tool<{ path: string; content: string; overwrite?: boolean }>("write",
  "Create a UTF-8 file and missing parent directories. Set overwrite to true only to replace an entire existing file.",
  ["write", "create"], ["path", "content"], { path, content: text, overwrite: { type: "boolean" } },
  (input, ctx) => changeFiles({ ...input, kind: "write" }, ctx));
tool<{ path: string; oldText: string; newText: string }>("edit",
  "Replace exactly one literal occurrence of oldText with newText. Include enough surrounding text for a unique match.",
  ["write", "edit"], ["path", "oldText", "newText"], { path, oldText: { ...text, minLength: 1 }, newText: text },
  ({ path, oldText, newText }, ctx) => changeFiles(edit(path, oldText, newText), ctx));
tool<{ patch: string }>("apply_patch",
  "Apply exact file changes between *** Begin Patch and *** End Patch. Use *** Add File: path with +lines, *** Delete File: path, or *** Update File: path with @@ hunks and space, - or + line prefixes. No renames.",
  ["write", "edit", "patch"], ["patch"], { patch: { ...text, minLength: 1 } },
  ({ patch }, ctx) => changeFiles(patch, ctx));

tool("attach", "Send finished files to the user as downloadable copies in this conversation. Use this for deliverables, including images. Writing a file or mentioning its path does not send it.",
  ["read", "attachment"], ["paths"], {
    paths: { type: "array", items: path, minItems: 1, maxItems: 10, uniqueItems: true },
  }, attach);
