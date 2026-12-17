import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isPathInsideRoot } from "../../../mcp/filesystem/roots.js";
import { CapabilityError } from "../../../mcp/server/core/capability-registry.js";
import type { ServerConfig } from "../../../runtime/config/config.js";
import type { SubagentProvider } from "../../profiles.js";
import {
  ExternalProviderSessionHolderUnknownError,
  ExternalProviderSessionUnsupportedError,
  type ExternalProviderSessionAccess,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionObservation,
} from "../../providers/external/external-sessions.js";
import type { ExternalProviderSessionOperationInput } from "./external-session-schema.js";
import { deliverExternalProviderSessionMessage } from "./operations/deliver.js";
import { bindExternalProviderSession, type ExternalProviderSessionGate } from "./operations/binding.js";
import { readExternalProviderSessionRecord } from "./operations/record.js";
import { stopHeldExternalProviderSession } from "./operations/stop.js";

export type ExternalProviderSessionPort = (
  provider: SubagentProvider,
) => ExternalProviderSessionCapability | undefined;

export interface ExternalProviderSessionScope {
  workspaceRoot: string;
  workspaceId?: string;
}

type RequiredAccess = Exclude<ExternalProviderSessionAccess, "off">;

const ACCESS_RANK: Readonly<Record<ExternalProviderSessionAccess, number>> = {
  off: 0,
  read: 1,
  write: 2,
};

export class ExternalProviderSessionOperations {
  constructor(
    private readonly config: ServerConfig,
    private readonly port?: ExternalProviderSessionPort,
  ) {}

  async run(
    input: ExternalProviderSessionOperationInput,
    scope: ExternalProviderSessionScope,
  ): Promise<Record<string, unknown>> {
    switch (input.operation) {
      case "discover":
        return this.discover(input.provider, scope);
      case "deliver":
        return deliverExternalProviderSessionMessage(input, {
          workspaceRoot: scope.workspaceRoot,
          capability: await this.capability(input.provider),
          requireWriteAccess: () => this.requireAccess(input.provider, "write", "deliver"),
        });
      case "bind":
        return bindExternalProviderSession(input, scope, this.config, this.gate());
      case "read": {
        const capability = await this.capability(input.provider);
        if (!capability?.readRecord) throw unsupported(input.provider, "read");
        const access = this.requireAccess(input.provider, "read", "read");
        return withUnsupportedErrors(input.provider, "read", () =>
          readExternalProviderSessionRecord(
            { ...input, detail: input.detail ?? "summary", access, workspaceRoot: scope.workspaceRoot },
            capability.readRecord!.bind(capability),
          )
        );
      }
      case "stop_external":
        return stopHeldExternalProviderSession(input, scope, this.gate());
    }
  }

  gate(): ExternalProviderSessionGate {
    return {
      capability: (provider) => this.capability(provider),
      requireAccess: (provider, required, operation) => this.requireAccess(provider, required, operation),
      unsupported,
      withHolderErrors,
      insideWorkspace: async (cwd, workspaceRoot) =>
        isPathInsideRoot(await canonicalPath(cwd), await canonicalPath(workspaceRoot)),
    };
  }

  private async discover(
    provider: SubagentProvider,
    scope: ExternalProviderSessionScope,
  ): Promise<Record<string, unknown>> {
    const capability = await this.capability(provider);
    if (!capability?.discover) throw unsupported(provider, "discover");
    const access = this.requireAccess(provider, "read", "discover");
    const discovery = await withHolderErrors(provider, () =>
      capability.discover!({ workspaceRoot: scope.workspaceRoot })
    );
    const workspaceRoot = await canonicalPath(scope.workspaceRoot);
    const sessions: Record<string, unknown>[] = [];
    for (const observation of discovery.sessions) {
      if (!isPathInsideRoot(await canonicalPath(observation.cwd), workspaceRoot)) continue;
      sessions.push(publicObservation(provider, observation));
    }
    return {
      operation: "discover",
      provider,
      access,
      sessions,
      ...(discovery.incomplete ? { incomplete: { reason: discovery.incomplete.reason } } : {}),
    };
  }

  private requireAccess(
    provider: SubagentProvider,
    required: RequiredAccess,
    operation: string,
  ): ExternalProviderSessionAccess {
    const access = this.config.externalProviderSessions[provider] ?? "off";
    if (ACCESS_RANK[access] >= ACCESS_RANK[required]) return access;
    const allowed = required === "read" ? "\"read\" or \"write\"" : "\"write\"";
    throw new CapabilityError(
      "subagent.external_session_disabled",
      `External Provider Session ${operation} for ${provider} requires access ${required}, but `
        + `externalProviderSessions.${provider} is "${access}". Set externalProviderSessions.${provider} `
        + `to ${allowed} in the ForgeRelay user config.json and restart ForgeRelay to enable it.`,
    );
  }

  private async capability(provider: SubagentProvider): Promise<ExternalProviderSessionCapability | undefined> {
    if (this.port) return this.port(provider);
    const { createSubagentProviderAdapter } = await import("../../providers/registry.js");
    return createSubagentProviderAdapter(provider).externalSessions;
  }
}

function unsupported(provider: SubagentProvider, operation: string): CapabilityError {
  return new CapabilityError(
    "subagent.external_session_unsupported",
    `Provider ${provider} does not support External Provider Session ${operation}.`,
  );
}

async function withHolderErrors<T>(provider: SubagentProvider, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ExternalProviderSessionHolderUnknownError) {
      throw new CapabilityError(
        "subagent.external_session_holder_unknown",
        `Holder state of ${provider} External Provider Sessions could not be determined: ${error.message}`,
      );
    }
    throw error;
  }
}

async function withUnsupportedErrors<T>(
  provider: SubagentProvider,
  operation: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ExternalProviderSessionUnsupportedError) {
      throw new CapabilityError(
        "subagent.external_session_unsupported",
        `Provider ${provider} does not support External Provider Session ${operation} here: ${error.message}`,
      );
    }
    throw error;
  }
}

function publicObservation(
  provider: SubagentProvider,
  observation: ExternalProviderSessionObservation,
): Record<string, unknown> {
  return {
    provider,
    providerSessionId: observation.providerSessionId,
    ...(observation.name ? { name: observation.name } : {}),
    cwd: observation.cwd,
    held: observation.held,
    status: observation.status,
    ...(observation.providerStatus ? { providerStatus: observation.providerStatus } : {}),
    ...(observation.startedAt ? { startedAt: observation.startedAt } : {}),
  };
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}
