import type { ConfigRecord, PluginContext } from "@windline/sdk";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { ignoreGlobs } from "./discovery";

export interface FilesConfig {
  workspaceIsolation: boolean;
  defaultReadLines: number;
  ignorePatterns: string[];
  maxFileBytes: number;
  maxAttachmentBytes: number;
  maxOutputBytes: number;
}

export const defaults: FilesConfig = {
  workspaceIsolation: false,
  defaultReadLines: 2000,
  ignorePatterns: [],
  maxFileBytes: 2097152,
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxOutputBytes: 32768,
};

const invalidPatterns = "Enter unique, nonempty relative globs without parent directory segments.";

/** Validate ignore patterns in config.toml and before config API commits. */
export function validateConfig(values: ConfigRecord): void {
  const patterns = values.ignorePatterns;
  if (patterns === undefined) return;
  if (!Array.isArray(patterns) || patterns.some((item) => typeof item !== "string" || [...item].length > 1024)
    || new Set(patterns).size !== patterns.length) {
    throw new Error(invalidPatterns);
  }
  try {
    ignoreGlobs(patterns as string[]);
  } catch {
    throw new Error(invalidPatterns);
  }
}

/** Keep one immutable configuration snapshot for each tool call. */
export function filesConfig(values: ConfigRecord, workspaceIsolationFallback: boolean): FilesConfig {
  return {
    workspaceIsolation: values.workspaceIsolation === undefined
      ? workspaceIsolationFallback : values.workspaceIsolation as boolean,
    defaultReadLines: values.defaultReadLines === undefined
      ? defaults.defaultReadLines : values.defaultReadLines as number,
    ignorePatterns: values.ignorePatterns === undefined
      ? [] : [...values.ignorePatterns as string[]],
    maxFileBytes: values.maxFileBytes === undefined
      ? defaults.maxFileBytes : values.maxFileBytes as number,
    maxAttachmentBytes: values.maxAttachmentBytes === undefined
      ? defaults.maxAttachmentBytes : values.maxAttachmentBytes as number,
    maxOutputBytes: values.maxOutputBytes === undefined
      ? defaults.maxOutputBytes : values.maxOutputBytes as number,
  };
}

/** Older installs have no creation marker and keep workspace isolation enabled. */
export async function workspaceIsolationFallback(dataDir: string): Promise<boolean> {
  const created = await lstat(join(dataDir, ".windline-created"), { throwIfNoEntry: false });
  return created?.isFile() ? defaults.workspaceIsolation : true;
}

export function currentFilesConfig(context: PluginContext, fallback: boolean): FilesConfig {
  return filesConfig(context.config.get(), fallback);
}
