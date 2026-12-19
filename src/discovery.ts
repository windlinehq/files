import { lstat, readdir } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { decodeText, readBytes, resolvePath, type FileContext } from "./workspace";

const MAX_MATCH_LINE_CHARS = 500;

type DiscoveryInput = {
  path?: string;
  pattern?: string;
  glob?: string;
  caseSensitive?: boolean;
};

export function ignoreGlobs(patterns: string[]): Bun.Glob[] {
  return patterns.map(pattern => {
    const name = pattern.replace(/\/$/, "");
    if (!name.trim() || name.includes("\0") || name.includes("\\")) throw new Error("Use relative patterns with forward slashes.");
    return makeGlob(name.includes("/") ? name : "**/" + name);
  });
}

export async function discover(
  name: "list" | "glob" | "search",
  input: DiscoveryInput,
  ctx: FileContext,
): Promise<string> {
  ctx.signal.throwIfAborted();
  const start = await resolvePath(ctx, input.path || ".");
  if (!(await lstat(start)).isDirectory()) throw new Error("Discovery path must be a directory.");

  const pattern = input.pattern ?? "";
  if (name !== "list" && !pattern) throw new Error(name + " requires a pattern.");
  const fileGlob = name === "glob" ? makeGlob(pattern) : input.glob ? makeGlob(input.glob) : undefined;
  const needle = input.caseSensitive === false ? pattern.toLowerCase() : pattern;
  const lines: string[] = [];
  let skippedFiles = 0;
  let size = 0;
  // Retain whole JSON records and stop walking once the response is full.
  function append(record: object): boolean {
    const line = JSON.stringify(record);
    size += Buffer.byteLength(line) + (lines.length ? 1 : 0);
    if (size <= ctx.maxOutputBytes) {
      lines.push(line);
      return true;
    }
    const note = JSON.stringify({ truncated: true, reason: "maxOutputBytes" });
    size -= Buffer.byteLength(line);
    while (lines.length && size + note.length > ctx.maxOutputBytes) {
      size -= Buffer.byteLength(lines.pop()!) + 1;
    }
    lines.push(note);
    return false;
  }

  for await (const file of scan(start, name !== "list", ctx)) {
    const { path, absolutePath, sizeBytes } = file;
    if (name === "list") {
      if (!append({ path, type: sizeBytes === undefined ? "directory" : "file", sizeBytes })) return lines.join("\n");
      continue;
    }
    if (fileGlob && !fileGlob.match(relative(start, absolutePath).split(sep).join("/"))) continue;
    if (name === "glob") {
      if (!append({ path, sizeBytes })) return lines.join("\n");
      continue;
    }

    let text: string;
    try {
      text = decodeText((await readBytes(absolutePath, ctx)).bytes);
    } catch {
      ctx.signal.throwIfAborted();
      skippedFiles++;
      continue;
    }
    let lineStart = 0;
    let lineNumber = 1;
    while (lineStart <= text.length) {
      ctx.signal.throwIfAborted();
      const newline = text.indexOf("\n", lineStart);
      const end = newline < 0 ? text.length : newline;
      let line = text.slice(lineStart, end);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const comparable = input.caseSensitive === false ? line.toLowerCase() : line;
      const match = comparable.indexOf(needle);
      if (match >= 0 && !append({ path, line: lineNumber, text: excerpt(line, match) })) return lines.join("\n");
      if (newline < 0) break;
      lineStart = newline + 1;
      lineNumber++;
    }
  }

  if (skippedFiles) append({ skippedFiles });
  return lines.length ? lines.join("\n") : "No results found.";
}

async function* scan(start: string, recursive: boolean, ctx: FileContext) {
  const ignored = ignoreGlobs(ctx.ignorePatterns);
  const stack = [start];
  while (stack.length) {
    ctx.signal.throwIfAborted();
    const directory = stack.pop()!;
    let children;
    try {
      const safe = await resolvePath(ctx, directory);
      children = await readdir(safe, { withFileTypes: true });
    } catch (error) {
      if (directory !== start && isSkippableFilesystemError(error)) continue;
      throw error;
    }
    children.sort((a, b) => compareText(a.name, b.name));
    const directories: string[] = [];
    for (const child of children) {
      ctx.signal.throwIfAborted();
      if (child.isSymbolicLink()) continue;
      const path = relative(ctx.root, resolve(directory, child.name)).split(sep).join("/");
      if (ignored.some(glob => glob.match(path) || (child.isDirectory() && glob.match(path + "/")))) continue;
      let absolutePath;
      try {
        absolutePath = await resolvePath(ctx, path);
      } catch {
        continue;
      }
      let metadata;
      try {
        metadata = await lstat(absolutePath);
      } catch (error) {
        if (isSkippableFilesystemError(error)) continue;
        throw error;
      }
      if (metadata.isDirectory()) {
        if (recursive) directories.push(absolutePath);
        else yield { absolutePath, path, sizeBytes: undefined };
      } else if (metadata.isFile()) {
        yield { absolutePath, path, sizeBytes: metadata.size };
      }
    }
    for (let i = directories.length - 1; i >= 0; i--) stack.push(directories[i]!);
  }
}

function makeGlob(pattern: string): Bun.Glob {
  if (pattern.length === 0 || pattern.startsWith("/") || pattern.startsWith("\\") || /^[A-Za-z]:/.test(pattern)) {
    throw new Error("Glob patterns must be non-empty and relative to path.");
  }
  if (pattern.split(/[\\/]/).includes("..")) {
    throw new Error("Glob patterns cannot contain parent-directory segments.");
  }
  return new Bun.Glob(pattern);
}

function excerpt(line: string, match: number): string {
  if (line.length <= MAX_MATCH_LINE_CHARS) return line;
  const start = Math.max(0, Math.min(match - 80, line.length - MAX_MATCH_LINE_CHARS));
  const end = start + MAX_MATCH_LINE_CHARS;
  return (start ? "…" : "") + line.slice(start, end) + (end < line.length ? "…" : "");
}

function isSkippableFilesystemError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return ["EACCES", "ELOOP", "ENOENT", "ENOTDIR", "EPERM"].includes(String(error.code));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
