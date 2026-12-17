import { CapabilityError } from "../../../../mcp/server/core/capability-registry.js";
import type { SubagentProvider } from "../../../profiles.js";
import {
  ExternalProviderSessionNotHeldError,
  type ExternalProviderSessionHolderState,
} from "../../../providers/external/external-sessions.js";
import type { ExternalProviderSessionOperationInput } from "../external-session-schema.js";
import type { ExternalProviderSessionScope } from "../external-sessions.js";
import type { ExternalProviderSessionGate } from "./binding.js";

type StopExternalInput = Extract<ExternalProviderSessionOperationInput, { operation: "stop_external" }>;

export async function stopHeldExternalProviderSession(
  input: StopExternalInput,
  scope: ExternalProviderSessionScope,
  gate: ExternalProviderSessionGate,
): Promise<Record<string, unknown>> {
  const { provider, providerSessionId } = input;
  const capability = await gate.capability(provider);
  if (!capability?.stop || !capability.discover) throw gate.unsupported(provider, "stop_external");
  const access = gate.requireAccess(provider, "write", "stop_external");
  const discovery = await withStopErrors(gate, provider, providerSessionId, () =>
    capability.discover!({ workspaceRoot: scope.workspaceRoot })
  );
  const target = discovery.sessions.find((entry) => entry.providerSessionId === providerSessionId);
  if (!target && discovery.incomplete) throw notHeld(provider, providerSessionId);
  if (!target || !(await gate.insideWorkspace(target.cwd, scope.workspaceRoot))) {
    throw new CapabilityError(
      "subagent.external_session_not_found",
      `No ${provider} External Provider Session ${providerSessionId} was found in the current Workspace.`,
    );
  }
  if (!target.held) throw notHeld(provider, providerSessionId);
  const result = await withStopErrors(gate, provider, providerSessionId, () =>
    capability.stop!({ providerSessionId })
  );
  return {
    operation: "stop_external",
    provider,
    access,
    providerSessionId,
    outcome: result.outcome,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.observed ? { observed: publicHolderState(result.observed) } : {}),
  };
}

function notHeld(provider: SubagentProvider, providerSessionId: string): CapabilityError {
  return new CapabilityError(
    "subagent.external_session_not_held",
    `${provider} External Provider Session ${providerSessionId} is not held by another process. `
      + "stop_external only targets held sessions; bind a session that is not held and use stop on the "
      + "Subagent Session instead.",
  );
}

async function withStopErrors<T>(
  gate: ExternalProviderSessionGate,
  provider: SubagentProvider,
  providerSessionId: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await gate.withHolderErrors(provider, action);
  } catch (error) {
    if (error instanceof ExternalProviderSessionNotHeldError) throw notHeld(provider, providerSessionId);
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
