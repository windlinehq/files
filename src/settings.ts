import { createSettingsProvider, type PluginContext, type SettingsIssue, type SettingsPatch } from "@windline/sdk";
import { lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ignoreGlobs } from "./discovery";

export const defaults = {
  workspaceIsolation: false, defaultReadLines: 2000, ignorePatterns: [] as string[],
  maxFileBytes: 2097152, maxAttachmentBytes: 20 * 1024 * 1024, maxOutputBytes: 32768,
};
export type FilesConfig = typeof defaults;
const fields = [
  { id: "defaultReadLines", label: "Default read length", min: 1, max: 100000000 },
  { id: "maxFileBytes", label: "Maximum file size", min: 1024, max: 8388608 },
  { id: "maxAttachmentBytes", label: "Maximum attachment size", min: 1024, max: 50 * 1024 * 1024,
    description: "Per file sent with attach. Defaults to 20 MiB. All files in one call must fit within 50 MiB." },
  { id: "maxOutputBytes", label: "Maximum text output", min: 256, max: 1048576 },
] as const;

function validate(patch: SettingsPatch): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  for (const [inputId, value] of Object.entries(patch)) {
    if (inputId === "workspaceIsolation") {
      if (value !== undefined && typeof value !== "boolean") issues.push({ inputId, message: "Expected a boolean." });
      continue;
    }
    if (inputId === "ignorePatterns") {
      if (value === undefined) continue;
      try {
        if (!Array.isArray(value) || value.some(item => typeof item !== "string" || [...item].length > 1024)
          || new Set(value).size !== value.length) throw new Error();
        ignoreGlobs(value as string[]);
      } catch {
        issues.push({ inputId, message: "Enter unique, nonempty relative globs without parent directory segments." });
      }
      continue;
    }
    const field = fields.find(f => f.id === inputId);
    if (!field) issues.push({ inputId, message: "Unknown setting." });
    else if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value)
      || value < field.min || value > field.max)) {
      issues.push({ inputId, message: `Enter a whole number from ${field.min} to ${field.max}.` });
    }
  }
  return issues;
}

export async function openSettings(context: PluginContext) {
  const file = join(context.dataDir, "settings.json");
  let values: Partial<FilesConfig> = {};
  try {
    values = JSON.parse(await readFile(file, "utf8"));
    if (!values || typeof values !== "object" || Array.isArray(values) || validate(values).length) {
      throw new Error("Invalid saved Files settings.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Older Core versions left no marker, even for empty installations.
  const created = await lstat(join(context.dataDir, ".windline-created"), { throwIfNoEntry: false });
  const startup = { ...defaults, workspaceIsolation: created?.isFile() ? defaults.workspaceIsolation : true, ...context.config };
  if (validate(startup).length) throw new Error("Invalid Files configuration.");
  const settings = createSettingsProvider(context, {
    title: "Files",
    items: () => [
      {
        kind: "input", id: "workspaceIsolation", label: "Workspace isolation", type: "boolean", mode: "live",
        description: "Restrict Files to the project directory. Turning this off allows reads and writes outside the project.",
        default: startup.workspaceIsolation,
        ...(values.workspaceIsolation === undefined ? {} : { value: values.workspaceIsolation }),
      },
      {
        kind: "input", id: "ignorePatterns", label: "Ignore patterns", type: "list", mode: "configured",
        description: "Exclude files and directories from list, glob and search. Names match at any depth. Use / for project-relative paths.",
        items: { type: "text", maxLength: 1024 }, default: startup.ignorePatterns,
        ...(values.ignorePatterns === undefined ? {} : { value: values.ignorePatterns }),
      },
      ...fields.map(field => ({
        ...field, kind: "input", mode: "live", type: "number", step: 1, unit: field.id === "defaultReadLines" ? "lines" : "bytes",
        default: startup[field.id],
        ...(values[field.id] === undefined ? {} : { value: values[field.id] }),
      } as const)),
    ],
    validate,
    async commit(patch) {
      const next = { ...values };
      if (Object.hasOwn(patch, "workspaceIsolation")) {
        if (patch.workspaceIsolation === undefined) delete next.workspaceIsolation;
        else if (typeof patch.workspaceIsolation === "boolean") next.workspaceIsolation = patch.workspaceIsolation;
      }
      if (Object.hasOwn(patch, "ignorePatterns")) {
        if (patch.ignorePatterns === undefined) delete next.ignorePatterns;
        else next.ignorePatterns = patch.ignorePatterns as string[];
      }
      for (const { id } of fields) {
        if (!Object.hasOwn(patch, id)) continue;
        const value = patch[id];
        if (value === undefined) delete next[id];
        else if (typeof value === "number") next[id] = value;
      }
      const temp = file + "." + crypto.randomUUID();
      try {
        await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
        await rename(temp, file);
        values = next;
      } finally {
        await unlink(temp).catch(() => {});
      }
    },
  });
  return { ...settings, current: (): FilesConfig => ({ ...startup, ...values }) };
}
