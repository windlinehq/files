import type { PluginContext, ToolInvocationRequest, ToolResult, ToolRunRecord, ToolsScopeProvider } from "@windline/sdk";
import { isAbsolute } from "node:path";
import { catalog } from "./catalog";
import { PartialChangeError } from "./changes";
import { currentFilesConfig } from "./config";
import { bounded, workspaceRoot } from "./workspace";

function failure(errorCode: NonNullable<ToolResult["errorCode"]>, text: string, cancelled = false): ToolResult {
  return { isError: true, errorCode, ...(cancelled && { cancelled }), content: [{ type: "text", text }] };
}

type Active = { controller: AbortController; done: Promise<void> };

export function tools(context: PluginContext, workspaceIsolationFallback: boolean) {
  const records = new Map<string, ToolRunRecord>();
  const active = new Map<string, Active>();
  const finished: string[] = [];
  let closed = false;
  let lastWrite = Promise.resolve();

  function allowed(caller: string, record: ToolRunRecord, permission: string) {
    return caller === record.caller || context.permissions.check({ principal: caller, permission }).allowed;
  }

  async function invoke(caller: string, request: ToolInvocationRequest): Promise<ToolResult> {
    if (closed) return failure("TOOL_PROVIDER_UNLOADED", "Provider is stopping.");
    const invalid = (message: string) => failure("TOOL_INVALID_INPUT", message);
    if (!request || typeof request.callId !== "string" || !request.callId) return invalid("Missing call ID.");
    const { name, callId, timeoutMs } = request;
    const tool = catalog.get(name);
    if (!tool) return failure("TOOL_NOT_FOUND", "Unknown file tool.");
    const config = currentFilesConfig(context, workspaceIsolationFallback);
    const workspaceDir = request.workspaceDir ?? (config.workspaceIsolation === false ? process.cwd() : undefined);
    if (typeof workspaceDir !== "string" || !isAbsolute(workspaceDir)) {
      return invalid("Files requires an absolute project workspaceDir.");
    }
    if (records.has(callId)) return invalid("Call ID already used.");
    let ownerUserId = request.ownerUserId;
    if (request.delegation !== undefined) {
      try {
        const identity = context.tokens.verifyDelegation(request.delegation, { expectedPlugin: context.name });
        if (ownerUserId !== undefined && ownerUserId !== identity.userId) throw new Error();
        ownerUserId = identity.userId;
      } catch {
        return failure("TOOL_PERMISSION_DENIED", "Invalid delegation.");
      }
    }
    let input: unknown;
    try {
      input = structuredClone(request.input);
    } catch {
      return invalid("Expected JSON input.");
    }
    if (!tool.validate(input) ||
        (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)) ||
        (request.signal !== undefined && !(request.signal instanceof AbortSignal))) {
      return invalid("Invalid arguments for " + name + ". Check the tool schema.");
    }
    if (name === "read" && typeof input.startLine === "number" && typeof input.endLine === "number"
        && input.startLine > input.endLine) return invalid("endLine must be at least startLine.");

    const now = new Date().toISOString();
    const record: ToolRunRecord = {
      provider: context.name, toolName: name, callId, caller, ownerUserId,
      sessionId: request.sessionId, runId: request.runId, idempotencyKey: request.idempotencyKey,
      status: "running", startedAt: now, updatedAt: now, input: "[redacted]",
    };
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    const done = Promise.withResolvers<void>();
    records.set(callId, record);
    active.set(callId, { controller, done: done.promise });
    const timer = setTimeout(() => controller.abort("timeout"), Math.min(60000, timeoutMs ?? 60000));
    // Queue mutations before the first await so overlapping edits observe the preceding change.
    const previous = lastWrite;
    const writing = tool.spec.idempotency !== "read_only";
    if (writing) lastWrite = done.promise;
    let result: ToolResult;
    try {
      if (writing) await previous;
      signal.throwIfAborted();
      const root = await workspaceRoot(workspaceDir);
      signal.throwIfAborted();
      const part = await tool.execute(input, { root, ...config, signal });
      if (!writing) signal.throwIfAborted();
      result = typeof part === "object" && "content" in part ? part
        : { content: [typeof part === "string" ? { type: "text", text: bounded(part, config.maxOutputBytes) } : part] };
    } catch (error) {
      if (signal.aborted && !(error instanceof PartialChangeError)) {
        result = closed ? failure("TOOL_PROVIDER_UNLOADED", "Files stopped.", true)
          : controller.signal.reason === "timeout" ? failure("TOOL_TIMEOUT", "File operation timed out.", true)
          : failure("TOOL_ABORTED", "File operation cancelled.", true);
      } else {
        const message = error instanceof Error ? error.message : "File operation failed.";
        result = failure("TOOL_EXECUTION_ERROR", bounded(message, config.maxOutputBytes));
      }
    } finally {
      clearTimeout(timer);
      active.delete(callId);
      finished.push(callId);
      if (finished.length > 64) records.delete(finished.shift()!);
      done.resolve();
    }
    record.status = result.cancelled ? "aborted" : result.isError ? "failed" : "completed";
    record.errorCode = result.errorCode;
    record.updatedAt = record.finishedAt = new Date().toISOString();
    return result;
  }

  const scope: ToolsScopeProvider = {
    listTools: (_, filter) =>
      [...catalog.values()]
        .map((t) => structuredClone(t.spec))
        .filter(
          (spec) =>
            (!filter?.prefix || spec.name.startsWith(filter.prefix)) &&
            (!filter?.names || filter.names.includes(spec.name)) &&
            (!filter?.tags || filter.tags.every((tag) => spec.tags?.includes(tag))),
        ),
    getTool: (_, name) => structuredClone(catalog.get(name)?.spec ?? null),
    invokeTool: (call, request) => invoke(call.caller, request),
    cancelToolRun({ caller }, id) {
      const run = active.get(id);
      if (!run || !allowed(caller, records.get(id)!, "tools.runs.manage")) return false;
      run.controller.abort();
      return true;
    },
    getToolRun({ caller }, id) {
      const record = records.get(id);
      return record && allowed(caller, record, "tools.runs.read") ? structuredClone(record) : null;
    },
    listToolRuns({ caller }, f) {
      return structuredClone(
        [...records.values()]
          .reverse()
          .filter(
            (r) =>
              allowed(caller, r, "tools.runs.read") &&
              (!f?.runId || f.runId === r.runId) &&
              (!f?.sessionId || f.sessionId === r.sessionId) &&
              (!f?.toolName || f.toolName === r.toolName) &&
              (!f?.status || f.status === r.status),
          )
          .slice(0, Math.max(0, f?.limit ?? 100)),
      );
    },
  };
  return {
    scope,
    async close() {
      closed = true;
      const pending = [...active.values()];
      for (const call of pending) call.controller.abort();
      await Promise.all(pending.map((call) => call.done));
      records.clear();
    },
  };
}
