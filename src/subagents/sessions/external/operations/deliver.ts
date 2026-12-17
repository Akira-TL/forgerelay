import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isPathInsideRoot } from "../../../../mcp/filesystem/roots.js";
import { CapabilityError } from "../../../../mcp/server/core/capability-registry.js";
import type { SubagentProvider } from "../../../profiles.js";
import {
  ExternalProviderSessionHolderUnknownError,
  ExternalProviderSessionNotHeldError,
  type ExternalProviderSessionAccess,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionHolderState,
} from "../../../providers/external/external-sessions.js";
import type { ExternalProviderSessionOperationInput } from "../external-session-schema.js";

export type ExternalProviderSessionDeliverInput = Extract<
  ExternalProviderSessionOperationInput,
  { operation: "deliver" }
>;

export interface ExternalProviderSessionDeliverDependencies {
  workspaceRoot: string;
  capability: ExternalProviderSessionCapability | undefined;
  requireWriteAccess: () => ExternalProviderSessionAccess;
}

export async function deliverExternalProviderSessionMessage(
  input: ExternalProviderSessionDeliverInput,
  dependencies: ExternalProviderSessionDeliverDependencies,
): Promise<Record<string, unknown>> {
  const { provider, providerSessionId, message } = input;
  const { capability } = dependencies;
  if (!capability?.deliver || !capability.discover) {
    throw new CapabilityError(
      "subagent.external_session_unsupported",
      `Provider ${provider} does not support External Provider Session deliver.`,
    );
  }
  const access = dependencies.requireWriteAccess();
  const discovery = await withProviderErrors(provider, providerSessionId, () =>
    capability.discover!({ workspaceRoot: dependencies.workspaceRoot })
  );
  const target = discovery.sessions.find((entry) => entry.providerSessionId === providerSessionId);
  if (!target && discovery.incomplete) throw notHeld(provider, providerSessionId);
  const workspaceRoot = await canonicalPath(dependencies.workspaceRoot);
  if (!target || !isPathInsideRoot(await canonicalPath(target.cwd), workspaceRoot)) {
    throw new CapabilityError(
      "subagent.external_session_not_found",
      `No ${provider} External Provider Session ${providerSessionId} was found in the current Workspace.`,
    );
  }
  if (!target.held) throw notHeld(provider, providerSessionId);
  const result = await withProviderErrors(provider, providerSessionId, () =>
    capability.deliver!({ providerSessionId, message })
  );
  return {
    operation: "deliver",
    provider,
    access,
    providerSessionId,
    outcome: result.outcome,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.observed ? { observed: publicHolderState(result.observed) } : {}),
  };
}

function notHeld(provider: SubagentProvider, providerSessionId: string, reason?: string): CapabilityError {
  const state = reason
    ? `cannot receive a delivery: ${reason}`
    : "is not held by another process.";
  return new CapabilityError(
    "subagent.external_session_not_held",
    `${provider} External Provider Session ${providerSessionId} ${state} `
      + "Delivery only targets held sessions; ForgeRelay does not resume a session to deliver a message.",
  );
}

async function withProviderErrors<T>(
  provider: SubagentProvider,
  providerSessionId: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ExternalProviderSessionNotHeldError) {
      throw notHeld(provider, providerSessionId, error.message);
    }
    if (error instanceof ExternalProviderSessionHolderUnknownError) {
      throw new CapabilityError(
        "subagent.external_session_holder_unknown",
        `Holder state of ${provider} External Provider Sessions could not be determined: ${error.message}`,
      );
    }
    throw error;
  }
}

function publicHolderState(state: ExternalProviderSessionHolderState): Record<string, unknown> {
  return {
    held: state.held,
    status: state.status,
    ...(state.providerStatus ? { providerStatus: state.providerStatus } : {}),
  };
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}
