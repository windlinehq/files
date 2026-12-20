import { createTwoFilesPatch } from "diff";
import { link, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { parsePatch, type PatchChange } from "./patch";
import { bounded, decodeText, readBytes, resolvePath, resolvePathWithStat, type FileContext } from "./workspace";

type Change = PatchChange | { kind: "write"; path: string; content: string; overwrite?: boolean };
type Plan = {
  path: string;
  local: string;
  before?: string;
  beforeBytes?: Buffer;
  after?: string;
  afterBytes?: Buffer;
  mode?: number;
  temp?: string;
};

export function edit(path: string, oldText: string, newText: string): Change {
  return {
    kind: "update", path,
    apply(original) {
      const start = original.indexOf(oldText);
      if (start < 0) throw new Error("Exact text not found. Read the file again.");
      if (original.indexOf(oldText, start + 1) >= 0) throw new Error("Ambiguous edit. Include more context.");
      return original.slice(0, start) + newText + original.slice(start + oldText.length);
    },
  };
}

async function prepare(changes: Change[], ctx: FileContext) {
  if (changes.length > 64) throw new Error("A patch may change at most 64 files.");
  const plans: Plan[] = [];
  let bytes = 0;
  for (const change of changes) {
    ctx.signal.throwIfAborted();
    const { path, stat: existing } = await resolvePathWithStat(ctx, change.path);
    const local = relative(ctx.root, path);
    if (!local || path.split(sep).some(part => part.toLowerCase() === ".git")) {
      throw new Error("Cannot modify the workspace root or Git metadata.");
    }
    if (plans.some(p => p.path === path || p.path.startsWith(path + sep) || path.startsWith(p.path + sep))) {
      throw new Error(`Duplicate or conflicting patch path: ${local}`);
    }
    const plan: Plan = { path, local };
    if (existing) {
      if (!existing.isFile()) throw new Error(`Expected a regular file: ${local}`);
      if (change.kind === "add" || (change.kind === "write" && !change.overwrite)) {
        throw new Error(`${local} already exists. Use edit or explicitly set overwrite on write.`);
      }
      const file = await readBytes(path, ctx);
      plan.beforeBytes = file.bytes;
      plan.before = decodeText(file.bytes);
      plan.mode = file.info.mode & 0o777;
      bytes += file.bytes.length;
    } else if (change.kind === "delete" || change.kind === "update") {
      throw new Error(`File does not exist: ${local}`);
    }
    if (change.kind !== "delete") {
      plan.after = change.kind === "update" ? change.apply(plan.before!) : change.content;
      if (plan.after === plan.before) throw new Error(`No changes to ${local}.`);
      if (plan.after.includes("\0") || !plan.after.isWellFormed()) throw new Error("Expected UTF-8 text.");
      const afterBytes = Buffer.from(plan.after, "utf8");
      if (afterBytes.length > ctx.maxFileBytes) throw new Error(`Result exceeds ${ctx.maxFileBytes} bytes.`);
      plan.afterBytes = afterBytes;
      bytes += afterBytes.length;
    }
    if (bytes > 16 * 1024 * 1024) throw new Error("Combined patch input and output exceeds 16 MiB.");
    plans.push(plan);
  }
  return plans;
}

function describe(plans: Plan[], limit: number) {
  const header = plans.map(p => {
    const action = p.before === undefined ? "Added" : p.after === undefined ? "Deleted" : "Updated";
    const hasBom = p.beforeBytes !== undefined && p.beforeBytes.length >= 3
      && p.beforeBytes[0] === 0xef && p.beforeBytes[1] === 0xbb && p.beforeBytes[2] === 0xbf;
    const beforeSize = p.beforeBytes ? (hasBom ? p.beforeBytes.length - 3 : p.beforeBytes.length) : 0;
    const afterSize = p.afterBytes ? p.afterBytes.length : 0;
    return `${action} ${p.local} (${beforeSize} -> ${afterSize} bytes)`;
  }).join("\n");
  const parts: string[] = [header];
  let resultBytes = Buffer.byteLength(header);
  for (const { before, after, local } of plans) {
    if (resultBytes >= limit) break;
    const diff = (before?.length ?? 0) + (after?.length ?? 0) <= 262144
      ? createTwoFilesPatch(before === undefined ? "/dev/null" : "a/" + local,
          after === undefined ? "/dev/null" : "b/" + local, before ?? "", after ?? "", "", "",
          { context: 2, maxEditLength: 1000, timeout: 30 })
      : undefined;
    const chunk = diff ?? `[large diff omitted for ${local}]`;
    parts.push(chunk);
    resultBytes += 1 + Buffer.byteLength(chunk);
  }
  return bounded(parts.join("\n"), limit);
}

export async function changeFiles(input: Change | string, ctx: FileContext) {
  const plans = await prepare(typeof input === "string" ? parsePatch(input) : [input], ctx);
  const report = describe(plans, ctx.maxOutputBytes);
  const applied: string[] = [];
  try {
    // Stage all replacements first. Only publish a new name if it still doesn't exist.
    await Promise.all(plans.map(async (plan) => {
      ctx.signal.throwIfAborted();
      if (plan.afterBytes === undefined) return;
      await resolvePath(ctx, plan.path);
      await mkdir(dirname(plan.path), { recursive: true });
      const temp = join(dirname(plan.path), ".windline-" + crypto.randomUUID());
      const file = await open(temp, "wx", 0o600);
      plan.temp = temp;
      try {
        await file.writeFile(plan.afterBytes);
        if (plan.mode !== undefined) await file.chmod(plan.mode);
      } finally {
        await file.close();
      }
    }));
    for (const plan of plans) {
      await resolvePath(ctx, plan.path);
      if (plan.before !== undefined) {
        const current = await readBytes(plan.path, ctx);
        const sameText = plan.beforeBytes !== undefined && current.bytes.equals(plan.beforeBytes)
          ? true
          : decodeText(current.bytes) === plan.before;
        if (!sameText || (current.info.mode & 0o777) !== plan.mode) {
          throw new Error(`${plan.local} changed during the operation. Read it again.`);
        }
      }
      ctx.signal.throwIfAborted();
      if (plan.before === undefined) await link(plan.temp!, plan.path);
      else if (plan.after === undefined) await unlink(plan.path);
      else {
        await rename(plan.temp!, plan.path);
        plan.temp = undefined;
      }
      applied.push(plan.local);
    }
    return report;
  } catch (error) {
    if (!applied.length) throw error;
    throw new PartialChangeError(`Already changed ${applied.join(", ")}. Check files before retrying. ${error}`);
  } finally {
    await Promise.all(plans.map(p => p.temp && unlink(p.temp).catch(() => {})));
  }
}

export class PartialChangeError extends Error {}
