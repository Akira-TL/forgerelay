import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { ActivityAuditStore } from "../../activity/history/audit-store.js";
import { BashOutputStore } from "../../activity/history/bash-output-store.js";
import { HostTurnStore } from "../../activity/history/host-turn-store.js";
import { ActivityQueryService } from "../../activity/history/query-service.js";
import type { RemoteWorkspaceRelay } from "../relay/workspace-relay.js";
import { CompositeActivityCoordinator } from "./composite-activity.js";
import type { CompositeWorkspaceRegistry } from "./composite-workspaces.js";

const compositeWorkspaceId = "ws_composite";
const conversation = "conversation_composite";
const localWorkspace = { id: "ws_local", root: "/tmp/forgerelay-composite-local", mode: "checkout" as const };

test("Composite Activity index keeps each source in recorded order when the wall clock steps backward", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "forgerelay-composite-activity-"));
  const instants: number[] = [];
  const now = () => new Date(instants.shift() ?? Date.UTC(2026, 11, 17, 10, 0, 59));
  const turns = new HostTurnStore(stateDir, { now, turnId: () => "turn_composite_1" });
  const audit = new ActivityAuditStore(stateDir, { now });
  const outputs = new BashOutputStore(stateDir, { now });
  t.after(async () => {
    outputs.close();
    audit.close();
    turns.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const remoteActivities = [
    remoteSummary("act_remote_1", "2026-12-17T10:00:01.000Z"),
    remoteSummary("act_remote_2", "2026-12-17T10:00:00.500Z"),
  ];
  const remote = {
    has: (workspaceId: string) => workspaceId === "ws_remote",
    activityPanel: async (): Promise<CallToolResult> => ({
      content: [],
      structuredContent: { turnId: "turn_remote_1", revision: 0, changed: true, state: "working" },
    }),
    activityIndex: async (): Promise<CallToolResult> => ({
      content: [],
      structuredContent: {
        turnId: "turn_remote_1",
        revision: 4,
        changed: true,
        state: "done",
        activities: remoteActivities,
      },
    }),
  } as unknown as RemoteWorkspaceRelay;
  const composites = { touchActive: () => undefined } as unknown as CompositeWorkspaceRegistry;
  const coordinator = new CompositeActivityCoordinator(
    composites,
    new ActivityQueryService(turns, audit, outputs),
    remote,
  );

  instants.push(Date.UTC(2026, 11, 17, 10, 0, 0));
  const panel = coordinator.beginPanel(compositeWorkspaceId, conversation);
  const turnId = String((panel.structuredContent as Record<string, unknown>).turnId);
  await coordinator.prepareMember(compositeWorkspaceId, "compute", "ws_remote", conversation);

  instants.push(
    Date.UTC(2026, 11, 17, 10, 0, 2),
    Date.UTC(2026, 11, 17, 10, 0, 2, 100),
    Date.UTC(2026, 11, 17, 10, 0, 0, 200),
    Date.UTC(2026, 11, 17, 10, 0, 0, 300),
  );
  for (const [activityId, tool] of [["act_local_1", "apply_patch"], ["act_local_2", "exec_command"]] as const) {
    audit.append({
      type: "started",
      activityId,
      turnId,
      conversationScopeId: conversation,
      tool,
      workspace: localWorkspace,
      request: { workspaceId: localWorkspace.id } as never,
    });
    audit.append({ type: "succeeded", activityId, result: { content: [] } as never });
  }

  const index = await coordinator.index(turnId, undefined);
  const activities = (index?.structuredContent as { activities: Array<Record<string, unknown>> }).activities;
  assert.deepEqual(activities.map((activity) => activity.activityId), [
    "act_remote_1",
    "act_remote_2",
    "act_local_1",
    "act_local_2",
  ]);
  assert.deepEqual(activities.map((activity) => activity.member ?? null), [
    "compute",
    "compute",
    null,
    null,
  ]);
});

function remoteSummary(activityId: string, startedAt: string): Record<string, unknown> {
  return {
    activityId,
    tool: "read",
    kind: "read",
    status: "done",
    startedAt,
    updatedAt: startedAt,
    detailAvailable: true,
  };
}
