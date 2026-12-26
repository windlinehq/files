import type { PluginDefinition, ToolsScopeProvider } from "@windline/sdk";
import { run } from "./cli";
import { validateConfig, workspaceIsolationFallback } from "./config";
import { tools } from "./provider";

let state: { tools: ReturnType<typeof tools> } | undefined;
let isolationFallback: boolean | undefined;

// Core binds method descriptors before init, so resolve the live provider on each call.
function bind<T extends object>(
  keys: readonly (keyof T & string)[],
  select: (ready: NonNullable<typeof state>) => T,
) {
  return Object.fromEntries(
    keys.map((key) => [
      key,
      (...args: unknown[]) => {
        if (!state) throw new Error("Files is unavailable.");
        const provider = select(state);
        return Reflect.apply(provider[key] as Function, provider, args);
      },
    ]),
  );
}

export default {
  run,
  config: {
    validate: validateConfig,
    describe({ values }) {
      if (values.workspaceIsolation !== undefined || isolationFallback === undefined) return {};
      return {
        displays: [{
          title: "Workspace isolation fallback",
          text: isolationFallback
            ? "Enabled for older installations without a creation marker."
            : "Disabled for new installations with a creation marker.",
          group: "Workspace",
        }],
      };
    },
  },
  scopes: {
    "tools@1": bind<ToolsScopeProvider>(
      ["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"],
      (s) => s.tools.scope,
    ),
  },
  async init(context) {
    const fallback = await workspaceIsolationFallback(context.dataDir);
    isolationFallback = fallback;
    state = { tools: tools(context, fallback) };
  },
  async unload() {
    const ready = state;
    state = undefined;
    isolationFallback = undefined;
    await ready?.tools.close();
  },
} satisfies PluginDefinition;
