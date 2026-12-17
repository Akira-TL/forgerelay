import { randomUUID } from "node:crypto";
import { openDatabase, type DatabaseHandle } from "../../runtime/state/db/client.js";

export interface HostTurnRecord {
  turnId: string;
  conversationScopeId?: string;
  workspaceId?: string;
  createdAt: string;
}

export type HostTurnBoundary =
  | { kind: "sequence"; turnSequence: number }
  | { kind: "created-at"; createdAt: string };

export interface HostTurnStoreOptions {
  now?: () => Date;
  turnId?: () => string;
}

interface HostTurnRow {
  turn_id: string;
  conversation_scope_id: string | null;
  workspace_id: string | null;
  created_at: string;
}

export class HostTurnStore {
  private readonly database: DatabaseHandle;
  private readonly now: () => Date;
  private readonly nextTurnId: () => string;

  constructor(stateDir: string, options: HostTurnStoreOptions = {}) {
    this.database = openDatabase(stateDir);
    this.now = options.now ?? (() => new Date());
    this.nextTurnId = options.turnId ?? (() => `turn_${randomUUID().replaceAll("-", "")}`);
  }

  begin(conversationScopeId: string | undefined, workspaceId: string): HostTurnRecord {
    const turnId = this.nextTurnId();
    const createdAt = this.now().toISOString();
    const sqlite = this.database.sqlite;
    sqlite.transaction(() => {
      const { value } = sqlite.prepare(
        "update activity_host_turn_sequence set value = value + 1 where id = 1 returning value",
      ).get() as { value: number };
      sqlite.prepare(
        `insert into activity_host_turns
           (turn_id, conversation_scope_id, workspace_id, created_at, turn_sequence)
         values (?, ?, ?, ?, ?)`,
      ).run(turnId, conversationScopeId ?? null, workspaceId, createdAt, value);
    }).immediate();
    return {
      turnId,
      ...(conversationScopeId ? { conversationScopeId } : {}),
      workspaceId,
      createdAt,
    };
  }

  get(turnId: string): HostTurnRecord | undefined {
    const row = this.database.sqlite.prepare(
      "select * from activity_host_turns where turn_id = ?",
    ).get(turnId) as HostTurnRow | undefined;
    return row ? rowToTurn(row) : undefined;
  }

  current(
    conversationScopeId: string | undefined,
    workspaceId: string | undefined,
  ): HostTurnRecord | undefined {
    if (!conversationScopeId || !workspaceId) return undefined;
    const row = this.database.sqlite.prepare(
      `select * from activity_host_turns
       where conversation_scope_id = ? and workspace_id = ?
       order by rowid desc
       limit 1`,
    ).get(conversationScopeId, workspaceId) as HostTurnRow | undefined;
    return row ? rowToTurn(row) : undefined;
  }

  currentSequence(): number {
    const row = this.database.sqlite.prepare(
      "select value from activity_host_turn_sequence where id = 1",
    ).get() as { value: number } | undefined;
    return row?.value ?? 0;
  }

  recordCheckpointAnchor(workspaceId: string, checkpointId: string): number {
    const row = this.database.sqlite.prepare(
      `insert or replace into activity_host_turn_checkpoint_anchors (workspace_id, checkpoint_id, turn_sequence)
       select ?, ?, value from activity_host_turn_sequence where id = 1
       returning turn_sequence`,
    ).get(workspaceId, checkpointId) as { turn_sequence: number };
    return row.turn_sequence;
  }

  checkpointAnchor(workspaceId: string, checkpointId: string): number | undefined {
    const row = this.database.sqlite.prepare(
      `select turn_sequence from activity_host_turn_checkpoint_anchors
       where workspace_id = ? and checkpoint_id = ?`,
    ).get(workspaceId, checkpointId) as { turn_sequence: number } | undefined;
    return row?.turn_sequence;
  }

  countForConversationWorkspace(
    conversationScopeId: string,
    workspaceId: string,
    since?: HostTurnBoundary,
  ): number {
    const scope = "conversation_scope_id = ? and workspace_id = ?";
    const row = since === undefined
      ? this.database.sqlite.prepare(
          `select count(*) as count from activity_host_turns where ${scope}`,
        ).get(conversationScopeId, workspaceId)
      : since.kind === "sequence"
        ? this.database.sqlite.prepare(
            `select count(*) as count from activity_host_turns where ${scope} and turn_sequence > ?`,
          ).get(conversationScopeId, workspaceId, since.turnSequence)
        : this.database.sqlite.prepare(
            `select count(*) as count from activity_host_turns where ${scope} and created_at > ?`,
          ).get(conversationScopeId, workspaceId, since.createdAt);
    return Number((row as { count?: unknown } | undefined)?.count ?? 0);
  }

  deleteWorkspace(workspaceId: string): void {
    this.database.sqlite.prepare(
      "delete from activity_host_turns where workspace_id = ?",
    ).run(workspaceId);
    this.database.sqlite.prepare(
      "delete from activity_host_turn_checkpoint_anchors where workspace_id = ?",
    ).run(workspaceId);
  }

  close(): void {
    this.database.close();
  }
}

function rowToTurn(row: HostTurnRow): HostTurnRecord {
  return {
    turnId: row.turn_id,
    ...(row.conversation_scope_id ? { conversationScopeId: row.conversation_scope_id } : {}),
    ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
    createdAt: row.created_at,
  };
}
