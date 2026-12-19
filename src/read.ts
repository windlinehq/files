import type { ToolResultPart } from "@windline/sdk";
import { bounded, decodeText, readBytes, resolvePath, type FileContext } from "./workspace";

function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (/^GIF8[79]a/.test(bytes.toString("latin1", 0, 6))) return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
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
      const line = number + "\t" + text.slice(offset, end).replace(/\r$/, "");
      lines.push(line);
      size += Buffer.byteLength(line) + 1;
      if (size > ctx.maxOutputBytes + 1) break;
    }
    offset = end + 1;
  }
  if (!lines.length) throw new Error("startLine is beyond the end of the file.");
  return { type: "text", text: bounded(lines.join("\n"), ctx.maxOutputBytes) };
}
