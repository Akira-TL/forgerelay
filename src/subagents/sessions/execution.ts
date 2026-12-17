import type { ServerConfig } from "../../runtime/config/config.js";
import { HookRunner } from "../../mcp/hooks/hooks.js";
import {
  isSubagentProvider,
  type SubagentProvider,
} from "../profiles.js";
import {
  SubagentProviderSessionHeldError,
  type SubagentRunInput,
  type SubagentRunResult,
} from "../providers/contract.js";
import { runSubagentProvider } from "../providers/registry.js";
import type { SubagentRunEventSink } from "../providers/events/run-events.js";
import { SubagentDeliveryMailbox, type SubagentRunOutcome } from "./delivery-mailbox.js";
import { createSubagentRunEventRecorder } from "./events/run-events.js";
import {
  createSubagentSessionStore,
  type SubagentSession,
} from "./store.js";

export type SubagentProviderRunner = (
  provider: SubagentProvider,
  input: SubagentRunInput,
) => Promise<SubagentRunResult>;

export interface ExecuteSubagentRunInput {
  sessionId: string;
  runId: string;
  activityId?: string;
  prompt: string;
  signal?: AbortSignal;
}

export interface SubagentRunCompletion {
  sessionId: string;
  runId: string;
  workspaceId?: string;
  activityId?: string;
  provider: string;
  outcome: Extract<SubagentRunOutcome, "succeeded" | "failed" | "cancelled">;
  error?: string;
  errorCode?: SubagentRunErrorCode;
}

export const BOUND_SESSION_HELD_ERROR_CODE = "subagent.external_session_held";

export type SubagentRunErrorCode = typeof BOUND_SESSION_HELD_ERROR_CODE;

export async function executeSubagentRun(
  config: ServerConfig,
  input: ExecuteSubagentRunInput,
  providerRunner: SubagentProviderRunner = runSubagentProvider,
): Promise<SubagentRunCompletion> {
  const store = createSubagentSessionStore(config);
  const mailbox = new SubagentDeliveryMailbox(config.stateDir);
  try {
    const record = store.get(input.sessionId);
    if (!record) throw new Error(`Unknown subagent id: ${input.sessionId}`);
    if (record.activeRun?.id !== input.runId) {
      throw new Error(`Subagent Run ${input.runId} is not active for Session ${record.id}.`);
    }
    const hooks = new HookRunner(
      {},
      config.logging,
      process.env,
      undefined,
      config.commandShellRuntime,
      config.configDir,
      config.configRuntime.sources,
    );
    const hookInvocation = {
      workspaceId: record.workspaceId,
      workspaceRoot: record.workspaceRoot,
      payload: {
        agentId: record.id,
        sessionId: record.id,
        runId: input.runId,
        profile: record.profileName,
        provider: record.provider,
        model: record.model,
        thinking: record.thinking,
      },
    };

    let outcome: "succeeded" | "failed" | "cancelled" = "succeeded";
    let result: SubagentRunResult | undefined;
    let errorMessage: string | undefined;
    let errorCode: SubagentRunErrorCode | undefined;
    const events = createSubagentRunEventRecorder(config.stateDir, record, input.runId);
    try {
      await hooks.run("SubagentStart", hookInvocation);
      input.signal?.throwIfAborted();
      result = await runSessionProvider(record, input.prompt, providerRunner, input.signal, events?.sink);
      input.signal?.throwIfAborted();
      assertBoundSessionIdentityKept(record, result);
    } catch (error) {
      if (isCancelled(error, input.signal)) {
        outcome = "cancelled";
        errorMessage = "Subagent Run cancelled.";
      } else {
        outcome = "failed";
        errorMessage = error instanceof Error ? error.message : String(error);
        if (record.externalProviderSession && error instanceof SubagentProviderSessionHeldError) {
          errorCode = BOUND_SESSION_HELD_ERROR_CODE;
          errorMessage = `${errorCode}: ${errorMessage}`;
        }
      }
    } finally {
      events?.close();
    }

    try {
      await hooks.run("SubagentStop", {
        ...hookInvocation,
        payload: {
          ...hookInvocation.payload,
          status: outcome,
        },
      });
    } catch (error) {
      if (outcome === "succeeded") {
        outcome = "failed";
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    }

    const finishedAt = new Date().toISOString();
    store.update(record.id, {
      ...(result?.providerSessionId && !record.externalProviderSession
        ? { providerSessionId: result.providerSessionId }
        : {}),
      status: "idle",
      activeRun: undefined,
      latestRun: {
        id: input.runId,
        status: outcome,
        finishedAt,
      },
    });
    if (record.workspaceId) {
      mailbox.write({
        sessionId: record.id,
        runId: input.runId,
        workspaceId: record.workspaceId,
        ...(input.activityId ? { activityId: input.activityId } : {}),
        provider: record.provider,
        outcome,
        ...(outcome === "succeeded" && result ? { finalResponse: result.finalResponse } : {}),
        ...(outcome !== "succeeded" && errorMessage ? { error: errorMessage } : {}),
        ...(outcome === "failed" && errorCode ? { errorCode } : {}),
      });
    }
    return completion(record, input, outcome, errorMessage, outcome === "failed" ? errorCode : undefined);
  } finally {
    store.close();
  }
}

export async function executeSubagentSession(
  config: ServerConfig,
  sessionId: string,
  prompt: string,
): Promise<SubagentRunCompletion> {
  const store = createSubagentSessionStore(config);
  try {
    const record = store.get(sessionId);
    if (!record) throw new Error(`Unknown subagent id: ${sessionId}`);
    if (!record.activeRun) throw new Error(`Subagent Session ${sessionId} has no active Run.`);
    return executeSubagentRun(config, {
      sessionId,
      runId: record.activeRun.id,
      ...(record.activeRun.activityId ? { activityId: record.activeRun.activityId } : {}),
      prompt,
    });
  } finally {
    store.close();
  }
}

async function runSessionProvider(
  session: SubagentSession,
  prompt: string,
  providerRunner: SubagentProviderRunner,
  signal?: AbortSignal,
  onEvent?: SubagentRunEventSink,
): Promise<SubagentRunResult> {
  if (!isSubagentProvider(session.provider)) {
    throw new Error(`Unknown subagent provider for Session ${session.id}: ${session.provider}`);
  }
  return providerRunner(session.provider, {
    prompt,
    workspace: session.workspaceRoot,
    ...(session.providerSessionId ? { providerSessionId: session.providerSessionId } : {}),
    writeMode: "allowed",
    model: session.model,
    thinking: session.thinking,
    signal,
    ...(onEvent ? { onEvent } : {}),
  });
}

function assertBoundSessionIdentityKept(session: SubagentSession, result: SubagentRunResult): void {
  if (!session.externalProviderSession || !result.providerSessionId) return;
  if (result.providerSessionId === session.providerSessionId) return;
  throw new Error(
    `Provider continued bound External Provider Session ${session.providerSessionId} as a different session `
      + `${result.providerSessionId}; the copy is not accepted as the original session.`,
  );
}

function isCancelled(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

function completion(
  session: SubagentSession,
  input: ExecuteSubagentRunInput,
  outcome: "succeeded" | "failed" | "cancelled",
  error?: string,
  errorCode?: SubagentRunErrorCode,
): SubagentRunCompletion {
  return {
    sessionId: session.id,
    runId: input.runId,
    workspaceId: session.workspaceId,
    activityId: input.activityId,
    provider: session.provider,
    outcome,
    ...(error ? { error } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}
