import { lstat, opendir } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { decodeText, readBytes, resolvePath, type FileContext } from "./workspace";

const MAX_LIMIT = 1_000;
const MAX_SCAN_ENTRIES = 20_000;
const MAX_SCAN_DIRECTORIES = 2_000;
const MAX_SEARCH_BYTES = 32 * 1024 * 1024;
const MAX_MATCH_LINE_CHARS = 500;
const GENERATED_DIRECTORIES = new Set([
  ".cache",
  ".git",
  ".gradle",
  ".hg",
  ".mypy_cache",
  ".next",
  ".nuxt",
  ".pnpm-store",
  ".pytest_cache",
  ".svn",
  ".terraform",
  ".turbo",
  ".venv",
  "__pycache__",
  "bower_components",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "vendor",
  "venv",
]);

type DiscoveryInput = {
  path?: string;
  pattern?: string;
  glob?: string;
  caseSensitive?: boolean;
  hidden?: boolean;
  limit?: number;
};

type ScanFile = { absolutePath: string; relativePath: string; sizeBytes: number };

export async function discover(
  name: "list" | "glob" | "search",
  input: DiscoveryInput,
  ctx: FileContext,
): Promise<string> {
  ctx.signal.throwIfAborted();
  const start = await resolvePath(ctx.root, input.path || ".");
  const startStat = await lstat(start);
  if (!startStat.isDirectory()) throw new Error("Discovery path must be a directory.");

  const limit = normalizeLimit(input.limit);
  if (name === "list") return listDirectory(start, input.hidden ?? false, limit, ctx);

  const pattern = input.pattern;
  if (!pattern) throw new Error(name === "glob" ? "glob requires a pattern." : "search requires a pattern.");

  const fileGlob = name === "glob" ? makeGlob(pattern) : input.glob ? makeGlob(input.glob) : undefined;
  const needle = input.caseSensitive === false ? pattern.toLowerCase() : pattern;
  const records: Array<Record<string, string | number>> = [];
  let bytesRead = 0;
  let skippedFiles = 0;
  const scan = await scanFiles(start, input.hidden ?? false, ctx, async (file) => {
    const matchPath = relative(start, file.absolutePath).split(sep).join("/");
    if (fileGlob && !fileGlob.match(matchPath)) return false;

    if (name === "glob") {
      records.push({ path: file.relativePath, sizeBytes: file.sizeBytes });
      return records.length > limit;
    }

    const remainingBytes = MAX_SEARCH_BYTES - bytesRead;
    if (file.sizeBytes > ctx.maxFileBytes || remainingBytes <= 0 || file.sizeBytes > remainingBytes) {
      skippedFiles++;
      return false;
    }

    let text: string;
    try {
      const read = await readBytes(file.absolutePath, {
        ...ctx,
        maxFileBytes: Math.min(ctx.maxFileBytes, remainingBytes),
      });
      bytesRead += read.bytes.byteLength;
      text = decodeText(read.bytes);
    } catch {
      ctx.signal.throwIfAborted();
      skippedFiles++;
      return false;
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
      if (match >= 0) {
        records.push({ path: file.relativePath, line: lineNumber, text: excerpt(line, match) });
        if (records.length > limit) return true;
      }
      if (newline < 0) break;
      lineStart = newline + 1;
      lineNumber++;
    }
    return false;
  });

  const note: Record<string, number | string | boolean> = {};
  if (skippedFiles) note.skippedFiles = skippedFiles;
  if (scan.truncated || records.length > limit) {
    note.truncated = true;
    note.reason = scan.truncated ? "scan_limit" : "limit";
  }
  return formatRecords(records.slice(0, limit), Object.keys(note).length ? note : undefined);
}

async function listDirectory(
  directory: string,
  includeHidden: boolean,
  limit: number,
  ctx: FileContext,
): Promise<string> {
  const entries: Array<Record<string, string | number>> = [];
  let truncated = false;
  let visited = 0;
  const handle = await opendir(directory);
  for await (const entry of handle) {
    ctx.signal.throwIfAborted();
    visited++;
    if (visited > MAX_SCAN_ENTRIES) {
      truncated = true;
      break;
    }
    if (!includeHidden && entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink()) continue;

    const absolutePath = resolve(directory, entry.name);
    const path = relative(ctx.root, absolutePath).split(sep).join("/") || ".";
    let safePath: string;
    try {
      safePath = await resolvePath(ctx.root, path);
    } catch {
      continue;
    }
    let metadata;
    try {
      metadata = await lstat(safePath);
    } catch (error) {
      if (isSkippableFilesystemError(error)) continue;
      throw error;
    }
    if (metadata.isSymbolicLink()) continue;
    if (metadata.isDirectory()) entries.push({ path, type: "directory" });
    else if (metadata.isFile()) entries.push({ path, type: "file", sizeBytes: metadata.size });
  }

  entries.sort((a, b) => compareText(String(a.path), String(b.path)));
  const output = entries.slice(0, limit);
  const needsNote = truncated || entries.length > limit;
  return formatRecords(output, needsNote ? { truncated: true, reason: truncated ? "scan_limit" : "limit" } : undefined);
}

async function scanFiles(
  start: string,
  includeHidden: boolean,
  ctx: FileContext,
  visit: (file: ScanFile) => Promise<boolean>,
): Promise<{ truncated: boolean }> {
  const stack = [start];
  const visitedDirectories = new Set<string>();
  let entriesScanned = 0;
  let directoriesScanned = 0;

  while (stack.length > 0) {
    ctx.signal.throwIfAborted();
    const directory = stack.pop()!;
    const directoryRelative = relative(ctx.root, directory).split(sep).join("/") || ".";
    let safeDirectory: string;
    try {
      safeDirectory = await resolvePath(ctx.root, directoryRelative);
    } catch {
      continue;
    }
    if (visitedDirectories.has(safeDirectory)) continue;
    visitedDirectories.add(safeDirectory);
    directoriesScanned++;
    if (directoriesScanned > MAX_SCAN_DIRECTORIES) return { truncated: true };

    let handle;
    try {
      handle = await opendir(safeDirectory);
    } catch (error) {
      if (isSkippableFilesystemError(error)) continue;
      throw error;
    }

    let reachedLimit = false;
    const children: Array<{ name: string; absolutePath: string }> = [];
    for await (const entry of handle) {
      ctx.signal.throwIfAborted();
      entriesScanned++;
      if (entriesScanned > MAX_SCAN_ENTRIES) {
        reachedLimit = true;
        break;
      }
      if (!includeHidden && entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      children.push({ name: entry.name, absolutePath: resolve(safeDirectory, entry.name) });
    }
    children.sort((a, b) => compareText(a.name, b.name));

    const nextDirectories: string[] = [];
    for (const child of children) {
      ctx.signal.throwIfAborted();
      const childRelative = relative(ctx.root, child.absolutePath).split(sep).join("/");
      let safeChild: string;
      try {
        safeChild = await resolvePath(ctx.root, childRelative);
      } catch {
        continue;
      }
      let metadata;
      try {
        metadata = await lstat(safeChild);
      } catch (error) {
        if (isSkippableFilesystemError(error)) continue;
        throw error;
      }
      if (metadata.isSymbolicLink()) continue;
      if (metadata.isDirectory()) {
        if (!GENERATED_DIRECTORIES.has(child.name.toLowerCase())) nextDirectories.push(safeChild);
        continue;
      }
      if (!metadata.isFile()) continue;
      const file: ScanFile = {
        absolutePath: safeChild,
        relativePath: childRelative,
        sizeBytes: metadata.size,
      };
      if (await visit(file)) return { truncated: false };
    }
    if (reachedLimit) return { truncated: true };
    for (let index = nextDirectories.length - 1; index >= 0; index--) stack.push(nextDirectories[index]!);
  }
  return { truncated: false };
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

function normalizeLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 100;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(value)));
}

function excerpt(line: string, match: number): string {
  if (line.length <= MAX_MATCH_LINE_CHARS) return line;
  const start = Math.max(0, Math.min(match - 80, line.length - MAX_MATCH_LINE_CHARS));
  const end = start + MAX_MATCH_LINE_CHARS;
  return (start ? "…" : "") + line.slice(start, end) + (end < line.length ? "…" : "");
}

function formatRecords(
  entries: Array<Record<string, string | number>>,
  note?: Record<string, string | number | boolean>,
): string {
  const lines = entries.map((entry) => JSON.stringify(entry));
  if (note) lines.push(JSON.stringify(note));
  return lines.length > 0 ? lines.join("\n") : "No results found.";
}

function isSkippableFilesystemError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return ["EACCES", "ELOOP", "ENOENT", "ENOTDIR", "EPERM"].includes(String(error.code));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
