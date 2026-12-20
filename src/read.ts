import { basename } from "node:path";
import type { ToolResultPart } from "@windline/sdk";
import { bounded, decodeText, readBytes, resolvePath, type FileContext } from "./workspace";

function imageType(bytes: Buffer) {
  const len = bytes.length;
  if (len >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (len >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
      && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  if (len >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
}

export async function read(
  { path, startLine, endLine }: { path: string; startLine?: number; endLine?: number },
  ctx: FileContext,
): Promise<ToolResultPart> {
  const { bytes } = await readBytes(await resolvePath(ctx, path), ctx);
  const mimeType = imageType(bytes);
  if (mimeType) {
    if (startLine !== undefined || endLine !== undefined) throw new Error("Line ranges require text.");
    return { type: "image", mimeType, data: bytes.toString("base64") };
  }

  const text = decodeText(bytes);
  if (!text) return { type: "text", text: "[empty file]" };
  const first = startLine ?? 1;
  const last = endLine ?? first + ctx.defaultReadLines - 1;
  const lines: string[] = [];
  let offset = 0;
  let size = 0;
  for (let number = 1; offset < text.length; number++) {
    if (number > last) {
      lines.push(`[more lines available from line ${number}]`);
      break;
    }
    const newline = text.indexOf("\n", offset);
    const end = newline < 0 ? text.length : newline;
    if (number >= first) {
      const lineEnd = end > offset && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
      const line = number + "\t" + text.slice(offset, lineEnd);
      lines.push(line);
      size += Buffer.byteLength(line) + 1;
      if (size > ctx.maxOutputBytes + 1) break;
    }
    offset = end + 1;
  }
  if (!lines.length) throw new Error("startLine is beyond the end of the file.");
  return { type: "text", text: bounded(lines.join("\n"), ctx.maxOutputBytes) };
}

export async function attach({ paths }: { paths: string[] }, ctx: FileContext) {
  const loaded = await Promise.all(paths.map(async (path) => {
    const target = await resolvePath(ctx, path);
    const { bytes } = await readBytes(target, ctx, ctx.maxAttachmentBytes);
    return { target, bytes };
  }));
  let total = 0;
  for (const { bytes } of loaded) {
    total += bytes.length;
    if (total > 50 * 1024 * 1024) throw new Error("Attachments exceed 50 MiB in total.");
  }
  const attachments = loaded.map(({ target, bytes }) => {
    const mimeType = imageType(bytes) ?? (Bun.file(target).type.split(";")[0] || "application/octet-stream");
    return { name: basename(target), mimeType, data: bytes.toString("base64") };
  });
  const text = bounded("Attached " + attachments.map(f => JSON.stringify(f.name)).join(", "), ctx.maxOutputBytes);
  return { content: [{ type: "text" as const, text }], attachments };
}
