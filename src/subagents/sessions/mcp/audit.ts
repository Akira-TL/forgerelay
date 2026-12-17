import type { CapabilityRunOperationInput } from "../../../mcp/operations/core-operation-executor.js";

export function capabilityActivityAuditRequest(input: CapabilityRunOperationInput): unknown {
  if (input.name === "mcp.external") {
    const argumentsValue = isAuditRecord(input.arguments) ? input.arguments : {};
    const callArguments = isAuditRecord(argumentsValue.arguments) ? argumentsValue.arguments : undefined;
    return {
      workspaceId: input.workspaceId,
      name: input.name,
      action: "run",
      arguments: {
        operation: argumentsValue.operation,
        ...(typeof argumentsValue.server === "string" ? { server: argumentsValue.server } : {}),
        ...(typeof argumentsValue.tool === "string" ? { tool: argumentsValue.tool } : {}),
        ...(callArguments ? { argumentKeys: Object.keys(callArguments).sort() } : {}),
      },
    };
  }
  if (input.name !== "subagent.session") {
    return {
      workspaceId: input.workspaceId,
      name: input.name,
      action: "run",
      arguments: input.arguments,
      file: input.file,
    };
  }
  const argumentsValue = isAuditRecord(input.arguments) ? input.arguments : {};
  return {
    workspaceId: input.workspaceId,
    name: input.name,
    action: "run",
    arguments: {
      operation: argumentsValue.operation,
      ...(typeof argumentsValue.target === "string" ? { target: argumentsValue.target } : {}),
      ...(typeof argumentsValue.provider === "string" ? { provider: argumentsValue.provider } : {}),
      ...(typeof argumentsValue.providerSessionId === "string"
        ? { providerSessionId: argumentsValue.providerSessionId }
        : {}),
      ...(typeof argumentsValue.detail === "string" ? { detail: argumentsValue.detail } : {}),
      ...(typeof argumentsValue.sessionId === "string" ? { sessionId: argumentsValue.sessionId } : {}),
      ...(typeof argumentsValue.providerSessionId === "string"
        ? { providerSessionId: argumentsValue.providerSessionId }
        : {}),
      ...(typeof argumentsValue.model === "string" ? { model: argumentsValue.model } : {}),
      ...(typeof argumentsValue.thinking === "string" ? { thinking: argumentsValue.thinking } : {}),
      ...(typeof argumentsValue.prompt === "string" ? { promptLength: argumentsValue.prompt.length } : {}),
      ...(typeof argumentsValue.runId === "string" ? { runId: argumentsValue.runId } : {}),
      ...(typeof argumentsValue.cursor === "number" ? { cursor: argumentsValue.cursor } : {}),
      ...(typeof argumentsValue.limit === "number" ? { limit: argumentsValue.limit } : {}),
      ...(typeof argumentsValue.message === "string" ? { messageLength: argumentsValue.message.length } : {}),
    },
  };
}

export function capabilityActivityAuditResult(name: string, result: unknown): unknown {
  if (name === "mcp.external" && isAuditRecord(result)) {
    const structuredContent = isAuditRecord(result.structuredContent) ? result.structuredContent : undefined;
    const capabilityResult = structuredContent && isAuditRecord(structuredContent.result)
      ? structuredContent.result
      : undefined;
    const error = structuredContent && isAuditRecord(structuredContent.error)
      ? structuredContent.error
      : undefined;
    return {
      name,
      action: "run",
      ...(capabilityResult ? { result: summarizeExternalMcpCapabilityResult(capabilityResult) } : {}),
      ...(error
        ? { error: { code: error.code } }
        : {}),
    };
  }
  if (name !== "subagent.session" || !isAuditRecord(result)) return result;
  const structuredContent = isAuditRecord(result.structuredContent) ? result.structuredContent : undefined;
  const capabilityResult = structuredContent && isAuditRecord(structuredContent.result)
    ? structuredContent.result
    : undefined;
  const error = structuredContent && isAuditRecord(structuredContent.error)
    ? structuredContent.error
    : undefined;
  return {
    name,
    action: "run",
    ...(capabilityResult ? { result: summarizeSubagentCapabilityResult(capabilityResult) } : {}),
    ...(error
      ? {
          error: {
            code: error.code,
            message: error.message,
          },
        }
      : {}),
  };
}

function isAuditRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeExternalMcpCapabilityResult(result: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    operation: result.operation,
    ...(typeof result.server === "string" ? { server: result.server } : {}),
    ...(typeof result.tool === "string" ? { tool: result.tool } : {}),
  };
  if (Array.isArray(result.servers)) {
    summary.servers = result.servers.flatMap((entry) => {
      if (!isAuditRecord(entry) || typeof entry.name !== "string") return [];
      return [{ name: entry.name, transport: entry.transport }];
    });
  }
  if (Array.isArray(result.tools)) {
    summary.tools = result.tools.flatMap((entry) =>
      isAuditRecord(entry) && typeof entry.name === "string" ? [entry.name] : []
    );
  }
  if (Array.isArray(result.content)) {
    summary.contentTypes = result.content.flatMap((entry) =>
      isAuditRecord(entry) && typeof entry.type === "string" ? [entry.type] : []
    );
    const media = result.content.flatMap((entry, index) => {
      if (
        !isAuditRecord(entry)
        || entry.type !== "image"
        || typeof entry.mimeType !== "string"
        || typeof entry.bytes !== "number"
      ) return [];
      return [{ index, mimeType: entry.mimeType, bytes: entry.bytes }];
    });
    if (media.length > 0) summary.media = media;
  }
  if (Array.isArray(result.transforms)) {
    const transforms = result.transforms.flatMap((entry) => {
      if (
        !isAuditRecord(entry)
        || (entry.phase !== "request" && entry.phase !== "result")
        || typeof entry.name !== "string"
        || (entry.scope !== "global" && entry.scope !== "project")
        || entry.status !== "passed"
      ) return [];
      return [{
        phase: entry.phase,
        name: entry.name.slice(0, 200),
        scope: entry.scope,
        status: "passed",
      }];
    });
    if (transforms.length > 0) summary.transforms = transforms;
  }
  return summary;
}

function summarizeSubagentCapabilityResult(result: Record<string, unknown>): Record<string, unknown> {
  if (result.operation === "discover") return summarizeExternalProviderSessionDiscovery(result);
  if (result.operation === "deliver" || result.operation === "stop_external") {
    return summarizeExternalProviderSessionOutcome(result);
  }
  if (result.operation === "read") return summarizeExternalProviderSessionRecordRead(result);
  const summary: Record<string, unknown> = { operation: result.operation };
  if (result.operation === "bind") {
    summary.provider = result.provider;
    summary.providerSessionId = result.providerSessionId;
  }
  const session = isAuditRecord(result.session) ? result.session : undefined;
  if (session) {
    summary.session = {
      id: session.id,
      status: session.status,
      profileName: session.profileName,
      provider: session.provider,
      model: session.model,
      thinking: session.thinking,
    };
  }
  for (const key of ["run", "activeRun", "latestRun"] as const) {
    const run = isAuditRecord(result[key]) ? result[key] : undefined;
    if (run) summary[key] = { id: run.id, status: run.status };
  }
  if (result.operation === "events") {
    if (typeof result.sessionId === "string") summary.sessionId = result.sessionId;
    summary.availability = result.availability;
    if (Array.isArray(result.events)) {
      summary.eventCount = result.events.length;
      summary.nextCursor = result.nextCursor;
    }
  }
  if (Array.isArray(result.sessions)) {
    summary.sessions = result.sessions.flatMap((entry) => {
      if (!isAuditRecord(entry)) return [];
      return [{
        id: entry.id,
        status: entry.status,
        profileName: entry.profileName,
        provider: entry.provider,
        activeRunId: entry.activeRunId,
      }];
    });
  }
  return summary;
}

function summarizeExternalProviderSessionDiscovery(result: Record<string, unknown>): Record<string, unknown> {
  const sessions = Array.isArray(result.sessions) ? result.sessions : [];
  return {
    operation: result.operation,
    provider: result.provider,
    access: result.access,
    sessions: sessions.flatMap((entry) => {
      if (!isAuditRecord(entry)) return [];
      return [{
        providerSessionId: entry.providerSessionId,
        held: entry.held,
        status: entry.status,
      }];
    }),
  };
}

function summarizeExternalProviderSessionOutcome(result: Record<string, unknown>): Record<string, unknown> {
  const observed = isAuditRecord(result.observed) ? result.observed : undefined;
  return {
    operation: result.operation,
    provider: result.provider,
    access: result.access,
    providerSessionId: result.providerSessionId,
    outcome: result.outcome,
    ...(typeof result.reason === "string" ? { reason: result.reason } : {}),
    ...(observed ? { observed: { held: observed.held, status: observed.status } } : {}),
  };
}

function summarizeExternalProviderSessionRecordRead(result: Record<string, unknown>): Record<string, unknown> {
  return {
    operation: result.operation,
    provider: result.provider,
    access: result.access,
    providerSessionId: result.providerSessionId,
    detail: result.detail,
    totalEntries: result.totalEntries,
    returnedEntries: Array.isArray(result.entries) ? result.entries.length : 0,
    omittedEntries: result.omittedEntries,
  };
}
