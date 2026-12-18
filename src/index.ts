import { SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS, TOOLS_EDITABLE_FIELDS } from "@windline/sdk";
import type { PluginDefinition, SettingsScopeProvider, ToolsScopeProvider } from "@windline/sdk";
import { tools } from "./provider";
import { openSettings } from "./settings";

let state: { tools: ReturnType<typeof tools>; settings: Awaited<ReturnType<typeof openSettings>> } | undefined;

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
  scopes: {
    "tools@1": bind<ToolsScopeProvider>(
      ["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"],
      (s) => s.tools.scope,
    ),
    "settings@1": bind<SettingsScopeProvider>(
      ["open", "refresh", "change", "save", "discard", "action", "close"],
      (s) => s.settings.scope,
    ),
  },
  editableFields: { ...SETTINGS_EDITABLE_FIELDS, ...TOOLS_EDITABLE_FIELDS },
  eventSchemas: SETTINGS_EVENT_SCHEMAS,
  async init(context) {
    const settings = await openSettings(context);
    state = { settings, tools: tools(context, settings) };
  },
  async unload() {
    const ready = state;
    state = undefined;
    ready?.settings.dispose();
    await ready?.tools.close();
  },
} satisfies PluginDefinition;
