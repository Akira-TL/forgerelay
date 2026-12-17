import type { ActivityQueryService } from "../../../../activity/history/query-service.js";
import type { RemoteWorkspaceRelay } from "../../../../workspaces/relay/workspace-relay.js";
import {
  checkpointTurnBoundary,
  rebaseConversationHealthAge,
  type ConversationHealthResult,
} from "../../../../workspaces/state/conversation-health.js";
import { textBlock } from "../../core/tool-support.js";

type RemoteCapabilityResponse = Awaited<ReturnType<RemoteWorkspaceRelay["capability"]>>;

export interface RemoteCapabilityTurnContext {
  name: string;
  action: string;
  arguments?: unknown;
  executionWorkspaceId: string;
  compositeWorkspaceId?: string;
  conversationScopeId: string;
  activityQueries: ActivityQueryService;
}

export function applyRemoteCapabilityTurnState(
  response: RemoteCapabilityResponse,
  context: RemoteCapabilityTurnContext,
): RemoteCapabilityResponse {
  if (context.action !== "run") return response;
  if (context.name === "workspace.checkpoint") {
    recordRelayedCheckpointAnchor(response, context);
    return response;
  }
  if (context.name === "workspace.conversation-health" && context.compositeWorkspaceId) {
    return rebaseRemoteCompositeConversationHealth(response, {
      ...context,
      compositeWorkspaceId: context.compositeWorkspaceId,
    });
  }
  return response;
}

function recordRelayedCheckpointAnchor(
  response: RemoteCapabilityResponse,
  context: RemoteCapabilityTurnContext,
): void {
  if (response.isError === true) return;
  const operation = (context.arguments as { operation?: unknown } | undefined)?.operation;
  if (operation !== "create") return;
  const checkpointId = (remoteResult(response) as { checkpoint?: { id?: unknown } } | undefined)
    ?.checkpoint?.id;
  if (typeof checkpointId !== "string") return;
  context.activityQueries.recordRelayedCheckpointAnchor(context.executionWorkspaceId, checkpointId);
}

function rebaseRemoteCompositeConversationHealth(
  response: RemoteCapabilityResponse,
  context: RemoteCapabilityTurnContext & { compositeWorkspaceId: string },
): RemoteCapabilityResponse {
  if (response.isError === true) return response;
  const health = remoteResult(response) as ConversationHealthResult | undefined;
  if (!health) return response;
  const { activityQueries, compositeWorkspaceId, conversationScopeId } = context;
  const latestCheckpoint = health.latestCheckpoint;
  const hostTurnCount = activityQueries.countTurns(conversationScopeId, compositeWorkspaceId);
  const turnsSinceLatestCheckpoint = latestCheckpoint
    ? activityQueries.countTurns(
        conversationScopeId,
        compositeWorkspaceId,
        checkpointTurnBoundary(
          latestCheckpoint,
          activityQueries.relayedCheckpointAnchor(context.executionWorkspaceId, latestCheckpoint.id),
        ),
      )
    : hostTurnCount;
  const rebased = rebaseConversationHealthAge(health, {
    hostTurnCount,
    turnsSinceLatestCheckpoint,
  });

  return {
    ...response,
    content: [textBlock(
      `Capability workspace.conversation-health completed.\n${JSON.stringify(rebased, null, 2)}`,
    )],
    structuredContent: {
      ...(response.structuredContent as Record<string, unknown>),
      result: rebased,
    },
  };
}

function remoteResult(response: RemoteCapabilityResponse): object | undefined {
  const structured = response.structuredContent;
  if (!structured || typeof structured !== "object") return undefined;
  const result = (structured as Record<string, unknown>).result;
  return result && typeof result === "object" ? result : undefined;
}
