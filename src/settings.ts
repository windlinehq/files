import { createSettingsProvider, type PluginContext, type SettingsIssue, type SettingsPatch } from "@windline/sdk";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const defaults = { maxFileBytes: 2097152, maxOutputBytes: 32768 };
export type Limits = typeof defaults;
const fields = [
  { id: "maxFileBytes", label: "Maximum file size", min: 1024, max: 8388608 },
  { id: "maxOutputBytes", label: "Maximum text output", min: 256, max: 1048576 },
] as const;

function validate(patch: SettingsPatch): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  for (const [inputId, value] of Object.entries(patch)) {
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
  let values: Partial<Limits> = {};
  try {
    values = JSON.parse(await readFile(file, "utf8"));
    if (!values || typeof values !== "object" || Array.isArray(values) || validate(values).length) {
      throw new Error("Invalid saved Files settings.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const startup = { ...defaults, ...context.config };
  const settings = createSettingsProvider(context, {
    title: "Files",
    items: () => fields.map(field => ({
      ...field, kind: "input", mode: "live", type: "number", step: 1, unit: "bytes",
      default: startup[field.id],
      ...(values[field.id] === undefined ? {} : { value: values[field.id] }),
    })),
    validate,
    async commit(patch) {
      const next = { ...values };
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
  return { ...settings, current: (): Limits => ({ ...startup, ...values }) };
}
