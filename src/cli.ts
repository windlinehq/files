import type { CliDocSpec, CliPrompts, ConfigPatch, PluginRunInvocation } from "@windline/sdk";
import manifest from "../windline.json";
import { filesConfig, workspaceIsolationFallback } from "./config";

const doc: CliDocSpec = {
  title: "Windline Files",
  command: "windline plugin files",
  sections: [{ title: "Configuration", commands: [{
    name: "setup",
    hint: "Choose workspace isolation and default read and text output limits",
    tip: "Run in a terminal. Review the impact of workspace isolation before saving.",
  }] }],
};

const isolationLabel = (enabled: boolean) => enabled ? "Workspace only" : "Allow paths outside the workspace";

async function readLimit(
  prompts: CliPrompts,
  message: string,
  current: number,
  field: "defaultReadLines" | "maxOutputBytes",
): Promise<number> {
  const { minimum, maximum } = manifest.config.properties[field];
  const value = await prompts.text(message, {
    placeholder: String(current),
    defaultValue: String(current),
    allowEmpty: true,
    validate: input => input === "" || (/^\d+$/.test(input) && Number(input) >= minimum && Number(input) <= maximum)
      ? undefined : `Enter a whole number from ${minimum} to ${maximum}.`,
  });
  return value === "" ? current : Number(value);
}

export async function run({ args: input, cli, context, token, userId }: PluginRunInvocation) {
  if (!cli) throw new Error("Update Windline Core to use the Files CLI.");
  const { io, prompts } = cli;
  try {
    const help = cli.parseHelpTopic(input, doc);
    if (help) {
      const message = cli.renderHelp(doc, help);
      if (!message) return cli.printUsageError("Unknown help topic.", doc);
      io.out(message);
      return 0;
    }
    if (userId !== "root") throw new Error("Run this command from the local Windline CLI.");
    const args = input.length || !cli.interactive ? input : await cli.browseMenu(doc);
    if (!args) return 0;
    if (args[0] !== "setup") return cli.printUsageError("Choose setup.", doc);
    if (args.length !== 1 || !cli.interactive) {
      return cli.printUsageError("Run setup in a terminal without options.", doc, ["setup"]);
    }

    const { revision, values } = await context.config.describe(token, context.name);
    const current = filesConfig(values, await workspaceIsolationFallback(context.dataDir));
    const isolation = await prompts.select("Where may Files tools access paths?", [
      { value: "keep", label: `Keep current (${isolationLabel(current.workspaceIsolation)})` },
      { value: "workspace", label: "Restrict to the workspace" },
      { value: "outside", label: "Allow paths outside the workspace", hint: "Can read and write outside the project" },
    ]);
    const workspaceIsolation = isolation === "keep" ? current.workspaceIsolation : isolation === "workspace";
    const defaultReadLines = await readLimit(prompts, "Default line limit when read omits an end line", current.defaultReadLines, "defaultReadLines");
    const maxOutputBytes = await readLimit(prompts, "Maximum text output for Files tools (bytes)", current.maxOutputBytes, "maxOutputBytes");

    const patch = {
      ...(workspaceIsolation !== current.workspaceIsolation ? { workspaceIsolation } : {}),
      ...(defaultReadLines !== current.defaultReadLines ? { defaultReadLines } : {}),
      ...(maxOutputBytes !== current.maxOutputBytes ? { maxOutputBytes } : {}),
    } satisfies ConfigPatch;
    const changes: [string, string][] = [];
    if (patch.workspaceIsolation !== undefined) changes.push(["Workspace isolation", `${isolationLabel(current.workspaceIsolation)} -> ${isolationLabel(workspaceIsolation)}`]);
    if (patch.defaultReadLines !== undefined) changes.push(["Default read lines", `${current.defaultReadLines} -> ${defaultReadLines}`]);
    if (patch.maxOutputBytes !== undefined) changes.push(["Text output limit (bytes)", `${current.maxOutputBytes} -> ${maxOutputBytes}`]);
    if (!changes.length) {
      io.out("Files defaults already match your choices.");
      return 0;
    }

    io.out(cli.keyValues(changes));
    const question = patch.workspaceIsolation === false
      ? "Allow Files to read and write outside the workspace and save these defaults?"
      : "Save these Files defaults?";
    if (!await prompts.confirm(question, false)) {
      io.out("Files setup cancelled.");
      return 0;
    }
    await context.config.patch(token, context.name, revision, patch);
    io.out("Saved Files defaults for future calls. Run windline config validate to check the saved file.");
    return 0;
  } catch (error) {
    return cli.printError(error);
  }
}
