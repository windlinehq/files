import { expect, test } from "bun:test";
import { parsePatch } from "../src/patch";

test("parses add, update, and delete file changes", () => {
  const changes = parsePatch(`*** Begin Patch
*** Add File: new.txt
+one
+two
*** Update File: existing.txt
@@
 old
-before
+after
*** Delete File: gone.txt
*** End Patch`);

  expect(changes[0]).toEqual({ kind: "add", path: "new.txt", content: "one\ntwo\n" });
  expect(changes[1].kind).toBe("update");
  if (changes[1].kind === "update") {
    expect(changes[1].path).toBe("existing.txt");
    expect(changes[1].apply("old\nbefore\n")).toBe("old\nafter\n");
  }
  expect(changes[2]).toEqual({ kind: "delete", path: "gone.txt" });
});

test("preserves explicit added trailing newline and CRLF patch endings", () => {
  const changes = parsePatch("*** Begin Patch\r\n*** Add File: file.txt\r\n+one\r\n+\r\n*** End Patch\r\n");
  expect(changes).toEqual([{ kind: "add", path: "file.txt", content: "one\r\n\r\n" }]);
});

test("matches exact hunks and preserves CRLF and the original final newline", () => {
  const [change] = parsePatch(`*** Begin Patch
*** Update File: file.txt
@@
 alpha
-old
+new
 omega
*** End Patch`);
  if (change.kind !== "update") throw new Error("Expected update");

  expect(change.apply("alpha\r\nold\r\nomega\r\n")).toBe("alpha\r\nnew\r\nomega\r\n");
  expect(change.apply("alpha\nold\nomega")).toBe("alpha\nnew\nomega");
  expect(() => change.apply("alpha\noldish\nomega")).toThrow("not found");
});

test("applies multiple exact hunks in order", () => {
  const [change] = parsePatch(`*** Begin Patch
*** Update File: file.txt
@@ first
 first
-old one
+new one
@@ second
 second
-old two
+new two
*** End Patch`);
  if (change.kind !== "update") throw new Error("Expected update");

  expect(change.apply("first\nold one\nmiddle\nsecond\nold two\n"))
    .toBe("first\nnew one\nmiddle\nsecond\nnew two\n");
});

test("rejects missing and ambiguous exact matches", () => {
  const [change] = parsePatch(`*** Begin Patch
*** Update File: file.txt
@@
 context
-old
+new
*** End Patch`);
  if (change.kind !== "update") throw new Error("Expected update");

  expect(() => change.apply("other\nold\n")).toThrow("not found");
  expect(() => change.apply("context\nold\ncontext\nold\n")).toThrow("more than one");
});

test("allows insertion into an empty file but rejects an unanchored insertion elsewhere", () => {
  const [change] = parsePatch(`*** Begin Patch
*** Update File: file.txt
@@
+inserted
*** End Patch`);
  if (change.kind !== "update") throw new Error("Expected update");

  expect(change.apply("")).toBe("inserted");
  expect(() => change.apply("existing\n")).toThrow("ambiguous");
});

test("rejects malformed envelopes, sections, and hunks", () => {
  for (const patch of [
    "*** Add File: file.txt\n+content\n*** End Patch",
    "*** Begin Patch\n*** Update File: file.txt\n context\n*** End Patch",
    "*** Begin Patch\n*** Update File: file.txt\n@@\nnot prefixed\n*** End Patch",
    "*** Begin Patch\n*** Delete File: file.txt\n+unexpected\n*** End Patch",
    "*** Begin Patch\n*** Update File: file.txt\n@@\n@@\n context\n*** End Patch",
  ]) {
    expect(() => parsePatch(patch)).toThrow();
  }
});

test("caps line allocations even on short blank lines", () => {
  expect(() => parsePatch("\n".repeat(200_001))).toThrow("200,000 lines");
  const [change] = parsePatch("*** Begin Patch\n*** Update File: a\n@@\n-a\n+b\n*** End Patch");
  if (change.kind !== "update") throw new Error("Expected update");
  expect(() => change.apply("\n".repeat(200_001))).toThrow("200,000 lines");
});
