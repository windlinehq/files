import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { FilesConfig } from "./settings";

export interface FileContext extends FilesConfig {
  root: string;
  signal: AbortSignal;
}

export async function workspaceRoot(workspaceDir: string) {
  if (!isAbsolute(workspaceDir)) throw new Error("Expected an absolute project workspaceDir.");
  const root = await realpath(workspaceDir);
  if (!(await stat(root)).isDirectory()) throw new Error("Expected a project directory.");
  return root;
}

// Check every existing component, including dangling links and ancestors of new files.
export async function resolvePath(
  { root, workspaceIsolation }: Pick<FileContext, "root" | "workspaceIsolation">, path: string,
): Promise<string> {
  if (!path || !path.isWellFormed() || path.includes("\0")) throw new Error("Invalid file path.");
  const target = resolve(root, path);
  let current = workspaceIsolation === false ? parse(target).root : root;
  const local = relative(current, target);
  if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
    throw new Error("Path is outside the project workspace.");
  }
  for (const part of local.split(sep)) {
    current = join(current, part);
    const info = await lstat(current, { throwIfNoEntry: false });
    if (!info) break;
    if (info.isSymbolicLink()) throw new Error("Symbolic links are not supported.");
    if (current !== target && !info.isDirectory()) throw new Error("Expected a directory.");
  }
  return target;
}

export async function readBytes(path: string, ctx: FileContext, maxBytes = ctx.maxFileBytes) {
  ctx.signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Expected a regular file.");
    if (info.size > maxBytes) throw new Error(`File exceeds ${maxBytes} bytes.`);
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      ctx.signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("File changed while reading. Retry.");
    return { bytes: bytes.subarray(0, offset), info };
  } finally {
    await file.close();
  }
}

export function decodeText(bytes: Buffer) {
  if (bytes.includes(0)) throw new Error("Cannot process binary files as text.");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function bounded(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text;
  const suffix = "\n[output truncated]";
  const bytes = new Uint8Array(limit - suffix.length);
  const { written } = new TextEncoder().encodeInto(text, bytes);
  return Buffer.from(bytes.subarray(0, written)).toString() + suffix;
}
