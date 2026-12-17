import { CapabilityError } from "../../../../mcp/server/core/capability-registry.js";
import type { ServerConfig } from "../../../../runtime/config/config.js";
import { compatibilityAllowProjectExecutionTrustPolicy } from "../../../../runtime/security/project-execution-trust.js";
import { formatAvailableSubagentTargets, resolveSubagentTarget } from "../../../cli-target.js";
import { isSubagentProvider, loadSubagentProfiles, type SubagentProvider } from "../../../profiles.js";
import { assertSubagentProviderAvailable } from "../../../providers/availability.js";
import { subagentProviderContinuationSupported } from "../../../providers/continuation.js";
import type {
  ExternalProviderSessionAccess,
  ExternalProviderSessionCapability,
  ExternalProviderSessionHolderState,
} from "../../../providers/external/external-sessions.js";
import type { ExternalProviderSessionOperationInput } from "../external-session-schema.js";
import type { ExternalProviderSessionScope } from "../external-sessions.js";
import { createSubagentSessionStore, type SubagentSession } from "../../store.js";

export interface ExternalProviderSessionGate {
  capability(provider: SubagentProvider): Promise<ExternalProviderSessionCapability | undefined>;
  requireAccess(
    provider: SubagentProvider,
    required: Exclude<ExternalProviderSessionAccess, "off">,
    operation: string,
  ): ExternalProviderSessionAccess;
  unsupported(provider: SubagentProvider, operation: string): CapabilityError;
  withHolderErrors<T>(provider: SubagentProvider, action: () => Promise<T>): Promise<T>;
  insideWorkspace(cwd: string, workspaceRoot: string): Promise<boolean>;
}

type BindInput = Extract<ExternalProviderSessionOperationInput, { operation: "bind" }>;

export async function bindExternalProviderSession(
  input: BindInput,
  scope: ExternalProviderSessionScope,
  config: ServerConfig,
  gate: ExternalProviderSessionGate,
): Promise<Record<string, unknown>> {
  const { provider, providerSessionId } = input;
  const capability = await gate.capability(provider);
  if (!capability?.discover || !capability.holderStatus) throw gate.unsupported(provider, "bind");
  gate.requireAccess(provider, "write", "bind");
  if (!subagentProviderContinuationSupported(provider)) {
    throw new CapabilityError(
      "subagent.continuation_unsupported",
      `${provider} does not support Subagent Session continuation, so its External Provider Sessions cannot be bound.`,
    );
  }

  const profiles = await loadSubagentProfiles(config, scope.workspaceRoot);
  const target = resolveSubagentTarget(input.target ?? provider, profiles, input.model, input.thinking);
  if (!target) {
    throw new CapabilityError(
      "invalid_arguments",
      `Unknown subagent profile or provider: ${input.target}. Available ${formatAvailableSubagentTargets(profiles)}`,
    );
  }
  if (target.provider !== provider) {
    throw new CapabilityError(
      "invalid_arguments",
      `Profile ${target.name} uses provider ${target.provider}, but the External Provider Session belongs to `
        + `${provider}.`,
    );
  }

  assertNotAlreadyBound(config, provider, providerSessionId, scope.workspaceId);
  const discovery = await gate.withHolderErrors(provider, () =>
    capability.discover!({ workspaceRoot: scope.workspaceRoot })
  );
  const observation = discovery.sessions.find((entry) => entry.providerSessionId === providerSessionId);
  if (!observation && discovery.incomplete) {
    throw new CapabilityError(
      "subagent.external_session_unsupported",
      `${provider} External Provider Session ${providerSessionId} is not held by another process, and ${provider} `
        + `sessions that are not held cannot be listed, so it cannot be bound: ${discovery.incomplete.reason}`,
    );
  }
  if (!observation || !(await gate.insideWorkspace(observation.cwd, scope.workspaceRoot))) {
    throw new CapabilityError(
      "subagent.external_session_not_found",
      `No ${provider} External Provider Session ${providerSessionId} was found in this Workspace.`,
    );
  }
  const holder = await gate.withHolderErrors(provider, () =>
    capability.holderStatus!({ providerSessionId })
  );
  if (observation.held || holder.held) throw heldError(provider, providerSessionId, holder, "bound");

  if (target.kind === "profile" && target.profile.executionRequirement) {
    await compatibilityAllowProjectExecutionTrustPolicy.authorize(target.profile.executionRequirement);
  }
  assertSubagentProviderAvailable(provider);

  const store = createSubagentSessionStore(config);
  try {
    const session = store.create({
      workspaceId: scope.workspaceId,
      workspaceRoot: scope.workspaceRoot,
      profileName: target.name,
      provider,
      model: target.model,
      thinking: target.thinking,
      externalProviderSessionId: providerSessionId,
    });
    return { operation: "bind", provider, providerSessionId, session: boundSessionView(session) };
  } finally {
    store.close();
  }
}

export async function assertBoundExternalProviderSessionNotHeld(
  session: SubagentSession,
  gate: ExternalProviderSessionGate,
): Promise<void> {
  if (!session.externalProviderSession || session.activeRun || !session.providerSessionId) return;
  if (!isSubagentProvider(session.provider)) return;
  const provider = session.provider;
  const providerSessionId = session.providerSessionId;
  const capability = await gate.capability(provider);
  if (!capability?.holderStatus) throw gate.unsupported(provider, "holder status");
  gate.requireAccess(provider, "write", "resume");
  const holder = await gate.withHolderErrors(provider, () =>
    capability.holderStatus!({ providerSessionId })
  );
  if (holder.held) throw heldError(provider, providerSessionId, holder, "resumed");
}

function assertNotAlreadyBound(
  config: ServerConfig,
  provider: SubagentProvider,
  providerSessionId: string,
  workspaceId: string | undefined,
): void {
  const store = createSubagentSessionStore(config);
  try {
    const existing = store.findByProviderSessionId(provider, providerSessionId);
    if (!existing) return;
    throw new CapabilityError(
      "subagent.external_session_already_bound",
      existing.workspaceId === workspaceId
        ? `${provider} session ${providerSessionId} is already Subagent Session ${existing.id} in this Workspace.`
        : `${provider} session ${providerSessionId} already belongs to a Subagent Session in another Workspace.`,
    );
  } finally {
    store.close();
  }
}

function heldError(
  provider: SubagentProvider,
  providerSessionId: string,
  holder: ExternalProviderSessionHolderState,
  action: "bound" | "resumed",
): CapabilityError {
  return new CapabilityError(
    "subagent.external_session_held",
    `${provider} session ${providerSessionId} is held by another process (status ${holder.status}) and cannot be `
      + `${action}. Nothing was started.`,
  );
}

function boundSessionView(session: SubagentSession): Record<string, unknown> {
  return {
    id: session.id,
    status: session.status,
    profileName: session.profileName,
    provider: session.provider,
    continuationSupported: true,
    resumable: true,
    externalProviderSessionId: session.providerSessionId,
    ...(session.model ? { model: session.model } : {}),
    ...(session.thinking ? { thinking: session.thinking } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}
