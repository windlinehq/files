export type PatchChange =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; apply: (original: string) => string };

type Hunk = {
  before: string[];
  after: (
    | { kind: "context"; value: string }
    | { kind: "remove"; value: string }
    | { kind: "add"; value: string }
  )[];
};

type TextLine = { value: string; ending: string };

const MAX_MATCH_WORK = 25_000_000;
// Bound row allocations even when a small file consists almost entirely of newlines.
const MAX_LINES = 200_000;

function patchLines(patch: string): string[] {
  const lines = patch.split("\n", MAX_LINES + 2);
  if (patch.endsWith("\n")) lines.pop();
  if (lines.length > MAX_LINES) throw new Error("Patch exceeds 200,000 lines.");
  return lines.map(line => line.endsWith("\r") ? line.slice(0, -1) : line);
}

function isFileHeader(line: string): boolean {
  return line.startsWith("*** Add File: ")
    || line.startsWith("*** Update File: ")
    || line.startsWith("*** Delete File: ");
}

function readFileHeader(line: string): { kind: "add" | "update" | "delete"; path: string } {
  for (const kind of ["add", "update", "delete"] as const) {
    const prefix = `*** ${kind[0].toUpperCase()}${kind.slice(1)} File: `;
    if (line.startsWith(prefix)) {
      const path = line.slice(prefix.length);
      if (!path.trim() || path.length > 4096) throw new Error("Invalid patch file path.");
      return { kind, path };
    }
  }
  throw new Error(`Malformed patch file header: ${line}`);
}

function isHunkHeader(line: string): boolean {
  return line === "@@" || line.startsWith("@@ ");
}

function parseHunk(lines: string[], start: number, end: number): { hunk: Hunk; next: number } {
  let index = start + 1;
  const before: string[] = [];
  const after: Hunk["after"] = [];

  while (index < end && !isHunkHeader(lines[index]) && !isFileHeader(lines[index])) {
    const line = lines[index++];
    const marker = line[0];
    const value = line.slice(1);
    if (marker === " ") {
      before.push(value);
      after.push({ kind: "context", value });
    } else if (marker === "-") {
      before.push(value);
      after.push({ kind: "remove", value });
    } else if (marker === "+") {
      after.push({ kind: "add", value });
    } else {
      throw new Error(`Malformed hunk line: ${line}`);
    }
  }

  if (before.length === 0 && after.length === 0) throw new Error("Patch hunks cannot be empty.");
  return { hunk: { before, after }, next: index };
}

function readTextLines(text: string): TextLine[] {
  if (text === "") return [];
  const lines: TextLine[] = [];
  let start = 0;
  while (start < text.length) {
    const index = text.indexOf("\n", start);
    if (index < 0) {
      if (lines.length === MAX_LINES) throw new Error("Patch target exceeds 200,000 lines.");
      lines.push({ value: text.slice(start), ending: "" });
      break;
    }
    if (lines.length === MAX_LINES) throw new Error("Patch target exceeds 200,000 lines.");
    const hadCarriageReturn = index > start && text.charCodeAt(index - 1) === 13;
    lines.push({
      value: text.slice(start, hadCarriageReturn ? index - 1 : index),
      ending: hadCarriageReturn ? "\r\n" : "\n",
    });
    start = index + 1;
  }
  return lines;
}

function preferredEnding(lines: TextLine[], fallback: string): string {
  let lf = 0;
  let crlf = 0;
  let first = "";
  for (const line of lines) {
    if (!line.ending) continue;
    if (!first) first = line.ending;
    if (line.ending === "\r\n") crlf++;
    else lf++;
  }
  return crlf > lf ? "\r\n" : lf > crlf ? "\n" : first || fallback;
}

function findUniqueMatch(lines: TextLine[], pattern: string[], budget: { remaining: number }): number {
  if (pattern.length === 0) {
    if (lines.length === 0) return 0;
    throw new Error("Patch hunk has no context and its insertion point is ambiguous.");
  }
  if (pattern.length > budget.remaining) throw new Error("Patch matching work limit exceeded.");
  budget.remaining -= pattern.length;

  const prefix = new Array<number>(pattern.length).fill(0);
  for (let index = 1, matched = 0; index < pattern.length; index++) {
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = prefix[matched - 1];
    if (pattern[index] === pattern[matched]) matched++;
    prefix[index] = matched;
  }

  let found = -1;
  for (let index = 0, matched = 0; index < lines.length; index++) {
    if (--budget.remaining < 0) throw new Error("Patch matching work limit exceeded.");
    while (matched > 0 && lines[index].value !== pattern[matched]) matched = prefix[matched - 1];
    if (lines[index].value === pattern[matched]) matched++;
    if (matched === pattern.length) {
      const position = index - pattern.length + 1;
      if (found >= 0) throw new Error("Patch hunk matches more than one location.");
      found = position;
      matched = prefix[matched - 1];
    }
  }
  if (found < 0) throw new Error("Patch hunk context was not found.");
  return found;
}

function applyHunks(original: string, hunks: Hunk[], patchEnding: string): string {
  let lines = readTextLines(original);
  const hadFinalNewline = lines.length > 0 && lines[lines.length - 1].ending !== "";
  const ending = preferredEnding(lines, patchEnding);
  const budget = { remaining: MAX_MATCH_WORK };

  for (const hunk of hunks) {
    const position = findUniqueMatch(lines, hunk.before, budget);
    const replacement: TextLine[] = [];
    let oldIndex = position;
    for (const row of hunk.after) {
      if (row.kind === "context") {
        replacement.push(lines[oldIndex++]);
      } else if (row.kind === "remove") {
        oldIndex++;
      } else {
        replacement.push({ value: row.value, ending });
      }
    }
    const rewriteCost = lines.length + replacement.length;
    if (rewriteCost > budget.remaining) throw new Error("Patch matching work limit exceeded.");
    budget.remaining -= rewriteCost;
    const delta = replacement.length - hunk.before.length;
    if (delta === 0) {
      for (let i = 0; i < replacement.length; i++) lines[position + i] = replacement[i]!;
    } else if (replacement.length <= 10_000) {
      lines.splice(position, hunk.before.length, ...replacement);
    } else {
      const next = new Array<TextLine>(lines.length + delta);
      for (let i = 0; i < position; i++) next[i] = lines[i]!;
      for (let i = 0; i < replacement.length; i++) next[position + i] = replacement[i]!;
      const tailStart = position + hunk.before.length;
      const destTail = position + replacement.length;
      for (let i = tailStart; i < lines.length; i++) next[destTail + (i - tailStart)] = lines[i]!;
      lines = next;
    }
  }

  if (lines.length === 0) return "";
  const out = new Array<string>(lines.length);
  const lastIndex = lines.length - 1;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const lineEnding = index === lastIndex
      ? hadFinalNewline ? (line.ending || ending) : ""
      : line.ending || ending;
    out[index] = line.value + lineEnding;
  }
  return out.join("");
}

export function parsePatch(patch: string): PatchChange[] {
  const lines = patchLines(patch);
  if (lines[0] !== "*** Begin Patch" || lines[lines.length - 1] !== "*** End Patch") {
    throw new Error("Patch must start with *** Begin Patch and end with *** End Patch.");
  }
  const patchEnding = patch.includes("\r\n") ? "\r\n" : "\n";
  const end = lines.length - 1;
  const changes: PatchChange[] = [];
  let index = 1;

  while (index < end) {
    if (!isFileHeader(lines[index])) throw new Error(`Expected a patch file header: ${lines[index]}`);
    const header = readFileHeader(lines[index++]);

    if (header.kind === "delete") {
      if (index < end && !isFileHeader(lines[index])) {
        throw new Error("Delete file changes cannot contain patch content.");
      }
      changes.push({ kind: "delete", path: header.path });
      continue;
    }

    if (header.kind === "add") {
      const content: string[] = [];
      while (index < end && !isFileHeader(lines[index])) {
        const line = lines[index++];
        if (!line.startsWith("+")) throw new Error(`Malformed add file line: ${line}`);
        content.push(line.slice(1));
      }
      changes.push({ kind: "add", path: header.path, content: content.length ? content.join(patchEnding) + patchEnding : "" });
      continue;
    }

    const hunks: Hunk[] = [];
    while (index < end && !isFileHeader(lines[index])) {
      if (!isHunkHeader(lines[index])) throw new Error(`Expected an @@ hunk header: ${lines[index]}`);
      const parsed = parseHunk(lines, index, end);
      hunks.push(parsed.hunk);
      index = parsed.next;
    }
    if (hunks.length === 0) throw new Error("Update file changes require at least one hunk.");
    changes.push({
      kind: "update",
      path: header.path,
      apply: (original: string) => applyHunks(original, hunks, patchEnding),
    });
  }

  if (changes.length === 0) throw new Error("Patch must contain at least one file change.");
  return changes;
}
