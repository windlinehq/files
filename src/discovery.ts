import type { Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { decodeText, readBytes, resolvePathWithStat, type FileContext } from "./workspace";

const MAX_MATCH_LINE_CHARS = 500;
const STAT_BATCH_SIZE = 24;
const SEARCH_READ_BATCH_SIZE = 12;

type DiscoveryInput = {
  path?: string;
  pattern?: string;
  glob?: string;
  caseSensitive?: boolean;
};

type ScannedEntry = {
  absolutePath: string;
  path: string;
  sizeBytes: number | undefined;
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
  const { path: start, stat: startStat } = await resolvePathWithStat(ctx, input.path || ".");
  const dirStat = startStat ?? await lstat(start);
  if (!dirStat.isDirectory()) throw new Error("Discovery path must be a directory.");

  const pattern = input.pattern ?? "";
  if (name !== "list" && !pattern) throw new Error(name + " requires a pattern.");
  const fileGlob = name === "glob" ? makeGlob(pattern) : input.glob ? makeGlob(input.glob) : undefined;
  const caseSensitive = input.caseSensitive !== false;
  const needle = caseSensitive ? pattern : pattern.toLowerCase();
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

  if (name !== "search") {
    for await (const file of scan(start, name !== "list", ctx, fileGlob, true)) {
      const { path, sizeBytes } = file;
      if (name === "list") {
        if (!append({ path, type: sizeBytes === undefined ? "directory" : "file", sizeBytes })) return lines.join("\n");
      } else {
        if (!append({ path, sizeBytes })) return lines.join("\n");
      }
    }
    return lines.length ? lines.join("\n") : "No results found.";
  }

  type ReadOutcome = { ok: true; bytes: Buffer } | { ok: false };
  const iterator = scan(start, true, ctx, fileGlob, false);
  try {
    while (true) {
      const batch: Array<{ path: string; read: Promise<ReadOutcome> }> = [];
      for (let i = 0; i < SEARCH_READ_BATCH_SIZE; i++) {
        const next = await iterator.next();
        if (next.done) break;
        const { path, absolutePath } = next.value;
        const read: Promise<ReadOutcome> = readBytes(absolutePath, ctx).then(
          ({ bytes }) => ({ ok: true, bytes }),
          () => ({ ok: false }),
        );
        batch.push({ path, read });
      }
      if (!batch.length) break;

      for (const item of batch) {
        ctx.signal.throwIfAborted();
        const outcome = await item.read;
        let text: string;
        if (!outcome.ok) {
          ctx.signal.throwIfAborted();
          skippedFiles++;
          continue;
        }
        try {
          text = decodeText(outcome.bytes);
        } catch {
          ctx.signal.throwIfAborted();
          skippedFiles++;
          continue;
        }

        if (caseSensitive) {
          let hit = text.indexOf(needle);
          if (hit < 0) continue;
          let lineStart = 0;
          let lineNumber = 1;
          while (hit >= 0) {
            ctx.signal.throwIfAborted();
            let nl = text.indexOf("\n", lineStart);
            while (nl >= 0 && nl < hit) {
              lineNumber++;
              lineStart = nl + 1;
              nl = text.indexOf("\n", lineStart);
            }
            const rawEnd = nl < 0 ? text.length : nl;
            const lineEnd = rawEnd > lineStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
            if (hit + needle.length <= lineEnd) {
              const line = text.slice(lineStart, lineEnd);
              if (!append({ path: item.path, line: lineNumber, text: excerpt(line, hit - lineStart) })) {
                return lines.join("\n");
              }
            }
            if (nl < 0) break;
            lineStart = nl + 1;
            lineNumber++;
            hit = text.indexOf(needle, lineStart);
          }
        } else {
          const lower = text.toLowerCase();
          let hit = lower.indexOf(needle);
          if (hit < 0) continue;
          let lowerStart = 0;
          let textStart = 0;
          let lineNumber = 1;
          while (hit >= 0) {
            ctx.signal.throwIfAborted();
            let lowerNl = lower.indexOf("\n", lowerStart);
            let textNl = text.indexOf("\n", textStart);
            while (lowerNl >= 0 && lowerNl < hit) {
              lineNumber++;
              lowerStart = lowerNl + 1;
              textStart = textNl + 1;
              lowerNl = lower.indexOf("\n", lowerStart);
              textNl = text.indexOf("\n", textStart);
            }
            const rawEnd = textNl < 0 ? text.length : textNl;
            const lineEnd = rawEnd > textStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
            const line = text.slice(textStart, lineEnd);
            const match = line.toLowerCase().indexOf(needle);
            if (match >= 0 && !append({ path: item.path, line: lineNumber, text: excerpt(line, match) })) {
              return lines.join("\n");
            }
            if (lowerNl < 0) break;
            lowerStart = lowerNl + 1;
            textStart = textNl + 1;
            lineNumber++;
            hit = lower.indexOf(needle, lowerStart);
          }
        }
      }
    }
  } finally {
    await iterator.return(undefined);
  }

  if (skippedFiles) append({ skippedFiles });
  return lines.length ? lines.join("\n") : "No results found.";
}

type StatCandidate = {
  kind: "file" | "dir" | "unknown";
  absolutePath: string;
  path: string;
  relFromStart: string;
  needsStat: boolean;
};

type StatResult = { stat?: Stats; error?: unknown };

async function* scan(
  start: string,
  recursive: boolean,
  ctx: FileContext,
  fileGlob: Bun.Glob | undefined,
  needFileStat: boolean,
): AsyncGenerator<ScannedEntry> {
  const ignored = ignoreGlobs(ctx.ignorePatterns);
  const startRelRoot = relative(ctx.root, start).split(sep).join("/");
  const stack: Array<{ directory: string; relRoot: string; relStart: string }> = [
    { directory: start, relRoot: startRelRoot, relStart: "" },
  ];

  while (stack.length) {
    ctx.signal.throwIfAborted();
    const { directory, relRoot, relStart } = stack.pop()!;
    let children;
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (directory !== start && isSkippableFilesystemError(error)) continue;
      throw error;
    }
    children.sort((a, b) => compareText(a.name, b.name));
    const directories: Array<{ directory: string; relRoot: string; relStart: string }> = [];
    const outsideRoot = relRoot === ".." || relRoot.startsWith("../");

    for (let offset = 0; offset < children.length; offset += STAT_BATCH_SIZE) {
      ctx.signal.throwIfAborted();
      const end = Math.min(offset + STAT_BATCH_SIZE, children.length);
      const candidates: StatCandidate[] = [];

      for (let i = offset; i < end; i++) {
        const child = children[i]!;
        if (child.isSymbolicLink()) continue;
        const name = child.name;
        if (!name || !name.isWellFormed() || name.includes("\0")) continue;
        const absolutePath = join(directory, name);
        const path = outsideRoot
          ? relative(ctx.root, absolutePath).split(sep).join("/")
          : (relRoot ? relRoot + "/" + name : name);
        const isDir = child.isDirectory();
        if (ignored.length && ignored.some(glob => glob.match(path) || (isDir && glob.match(path + "/")))) continue;
        const relFromStart = relStart ? relStart + "/" + name : name;

        if (child.isFile()) {
          if (fileGlob && !fileGlob.match(relFromStart)) continue;
          candidates.push({ kind: "file", absolutePath, path, relFromStart, needsStat: needFileStat });
        } else if (isDir) {
          candidates.push({ kind: "dir", absolutePath, path, relFromStart, needsStat: recursive });
        } else if (child.isBlockDevice() || child.isCharacterDevice() || child.isFIFO() || child.isSocket()) {
          continue;
        } else {
          candidates.push({ kind: "unknown", absolutePath, path, relFromStart, needsStat: true });
        }
      }

      if (!candidates.length) continue;

      const statPromises: Array<Promise<StatResult> | undefined> = new Array(candidates.length);
      let anyStats = false;
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i]!;
        if (c.needsStat) {
          anyStats = true;
          statPromises[i] = lstat(c.absolutePath).then(
            (s) => ({ stat: s }),
            (error) => ({ error }),
          );
        }
      }
      const statResults = anyStats ? await Promise.all(statPromises) : undefined;

      for (let i = 0; i < candidates.length; i++) {
        ctx.signal.throwIfAborted();
        const c = candidates[i]!;
        if (!c.needsStat) {
          yield { absolutePath: c.absolutePath, path: c.path, sizeBytes: undefined };
          continue;
        }
        const res = statResults![i]!;
        if (res.error) {
          if (isSkippableFilesystemError(res.error)) continue;
          throw res.error;
        }
        const metadata = res.stat!;
        if (metadata.isSymbolicLink()) continue;
        if (metadata.isDirectory()) {
          if (recursive) {
            directories.push({ directory: c.absolutePath, relRoot: c.path, relStart: c.relFromStart });
          } else {
            yield { absolutePath: c.absolutePath, path: c.path, sizeBytes: undefined };
          }
        } else if (metadata.isFile()) {
          if (c.kind === "unknown" && fileGlob && !fileGlob.match(c.relFromStart)) continue;
          yield { absolutePath: c.absolutePath, path: c.path, sizeBytes: metadata.size };
        }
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
