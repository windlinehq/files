# @windline/files

Windline Files provides `tools@1` for working with local project files. It depends on the published `@windline/sdk` 0.7.1 package.

## Install

From this checkout with Bun and a sibling Core checkout, run the following commands to install a copy in your Windline home.

```sh
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts config validate
```

**Workspace isolation** defaults to off for new installations. Core marks newly created Files data directories with `.windline-created`. Older installations without that marker default to isolation on unless `workspaceIsolation` is explicitly configured. Core does not insert schema defaults into `config.toml`.

Set `workspaceIsolation = true` under `[windline-files]` in `config.toml` to confine all eight tools to the supplied project directory. Changes apply after Core commits the configuration. Relative paths start at the project root. With isolation off, calls without a project use Windline’s working directory, and absolute or parent paths can access files outside the project. Both modes reject symbolic links and refuse to modify Git metadata under `.git`.

Install only with trusted plugins and workspaces. Agent handles tool approvals. Files does not enforce permissions for individual paths. A direct caller can choose a workspace, and another process can change paths between checks. Use OS isolation for untrusted work. File contents and diffs may appear in the session transcript.

## Guided setup

Run `windline plugin files setup` in a terminal, or choose **setup** from `windline plugin files`. The menu shows the effective workspace isolation setting, including the fallback for older installations. Choose where tools may access paths, how many lines `read` returns by default, and the maximum text output in bytes. Files can read and write outside the workspace if you explicitly choose to allow it and confirm the preview.

Core applies these defaults to future calls. Run `windline config validate` to check the saved file. For usage, run `windline plugin files setup --help`.

## Tools

| Tool | Input and behavior |
| --- | --- |
| `read` | `path`, optional inclusive `startLine` and `endLine` starting at 1. Returns numbered UTF-8 text, up to 2,000 lines by default. PNG, JPEG, GIF and WebP signatures return a base64 image part without line ranges. |
| `attach` | Sends copies of 1 to 10 regular files in `paths` to the conversation. Uses the same isolation as `read`. The default limit is 20 MiB per attachment and 50 MiB combined. A failed batch sends nothing. |
| `list` | Lists immediate entries with type and file size. |
| `glob` | Finds files matching a Bun glob in `pattern`, such as `**/*.ts`. |
| `search` | Searches for a single line of literal text in `pattern`. Optional `glob` restricts files. Set `caseSensitive` to false to ignore case. Returns paths, line numbers and excerpts. |
| `write` | Creates a UTF-8 file at `path` with `content` and creates missing parents. Replacing an existing text file requires `overwrite: true`. |
| `edit` | Replaces one exact, unique occurrence of `oldText` at `path` with `newText`. Include whitespace and original line endings. An empty replacement removes the match. |
| `apply_patch` | Accepts a `patch` string with add, update and delete sections. See the example below. |

Agent can show `read`, `search`, `edit` and `attach` immediately. Discover the other four with `tool_search`, or use `tool_call` with a qualified name.

```json
{"name":"windline-files/glob","arguments":{"path":"src","pattern":"**/*.ts"}}
```

`list`, `glob` and `search` take an optional directory `path` (default project root). All include hidden files, generated directories and files listed in `.gitignore`. Results have no count limit. The text byte budget still applies. Incomplete results end with a JSON record stating `"truncated":true` and the reason. Search skips binary, unreadable and oversized files.

Glob patterns are relative to the selected directory. Returned paths and **Ignore patterns** are project-relative. The ignore list starts empty. Names such as `node_modules` and `*.tmp` match anywhere. Use `src/generated/**` for a subtree. Ignore patterns filter discovery only. Direct reads and edits still work.

Use `attach({ paths: ["report.pdf", "figures/chart.png"] })` to deliver files. Use an Agent version that supports `ToolResult.attachments`. The provider returns base64 bytes separately from model content. Agent stores them as assistant message files, readable by anyone with access to the session even if the originals change or disappear.

## Patches

```text
*** Begin Patch
*** Update File: src/options.ts
@@
 export const options = {
-  retries: 2,
+  retries: 3,
 };
*** Add File: changes.txt
+Allow one more retry.
*** Delete File: obsolete.txt
*** End Patch
```

Start each update hunk with `@@`. Prefix unchanged lines with a space, removals with `-` and additions with `+`. Each hunk must match exactly once after the preceding hunks. Updates preserve the original final newline convention. Each added file line includes a newline. Use `write` for exact control of new file endings. Renames and fuzzy matching are unsupported.

Files validates every change before staging replacements. Patches can touch up to 64 distinct files, with 16 MiB of combined original and resulting content. Patches and update targets each have a 200,000-line limit. Mutations run one at a time per provider and recheck existing text before replacement or deletion. New files require a filesystem supporting hard links. Replacements preserve ordinary permission bits and break existing hard links. A multi-file patch can partially apply if publication fails or is cancelled. Check the reported paths before retrying. Created directories can remain. Successful mutations return a size summary and bounded unified diffs when practical.

## Configuration and runs

```toml
[windline-files]
workspaceIsolation = true
maxFileBytes = 2097152
maxAttachmentBytes = 20971520
maxOutputBytes = 32768
defaultReadLines = 2000
ignorePatterns = []
```

`config.toml` is the configuration store. Schema defaults are UI hints and are not written automatically. Every listed field is editable and live, so a committed change applies on the next tool call.

`maxAttachmentBytes` (1,024 to 52,428,800 bytes) limits each file sent with `attach`, before base64 encoding. For example, `31457280` allows 30 MiB per file. The 50 MiB total per call still applies. `maxFileBytes` (1,024 to 8,388,608 bytes) controls regular reads and edits, including line ranges and image reads. `maxOutputBytes` (256 to 1,048,576 bytes) limits text results. Image display depends on the inference provider. **Default read length** controls the number of lines when a read omits `endLine`. **Ignore patterns** filter `list`, `glob` and `search`; invalid patterns are rejected before configuration is saved.

`defaultReadLines` also supports scoped config contexts through `context.config.run(...)`. The value applies to tool calls inside that run and does not change `config.toml`.

Files declares `config.plugins.windline-files.read` and `config.plugins.windline-files.write` for users who manage these fields. It adds no file access permission nodes.

Cancellation and deadlines are cooperative. Calls have a 60-second cap. Files keeps metadata for active calls and the last 64 completed calls in memory, with inputs redacted and results omitted. Use unique call IDs. Other callers need `tools.runs.read` to inspect a run or `tools.runs.manage` to cancel one.

## Development

Install the sibling Core checkout's dependencies and build its SDK. In this repository, run `bun install --ignore-scripts`, `bun run typecheck` and `bun test`. The Core integration test loads the plugin in a disposable home, invokes all eight tools, checks workspace isolation and verifies committed config after restart.
