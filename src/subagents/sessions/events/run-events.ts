import { normalizeAuditValue } from "../../../activity/runtime/lifecycle.js";
import { openDatabase, type DatabaseHandle } from "../../../runtime/state/db/client.js";
import { isSubagentProvider } from "../../profiles.js";
import {
  subagentProviderRunEventsSupported,
  type SubagentRunEvent,
  type SubagentRunEventSink,
} from "../../providers/events/run-events.js";
import type { SubagentRunSummary, SubagentSession } from "../store.js";

export const MAX_SUBAGENT_RUN_EVENTS = 1000;
export const MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES = 8 * 1024;
export const MAX_SUBAGENT_RUN_EVENT_PAYLOAD_BYTES = 8 * 1024;
export const DEFAULT_SUBAGENT_RUN_EVENT_READ_LIMIT = 50;
export const MAX_SUBAGENT_RUN_EVENT_READ_LIMIT = 200;
const MAX_IDENTIFIER_BYTES = 256;

export type StoredSubagentRunEvent = SubagentRunEvent & {
  sequence: number;
  at: string;
  truncated?: true;
};

export interface SubagentRunEventSlice {
  events: StoredSubagentRunEvent[];
  nextCursor: number;
  hasMore: boolean;
  limitReached: boolean;
}

export interface SubagentRunEventReadRequest {
  runId?: string;
  cursor?: number;
  limit?: number;
}

export type SubagentRunEventRead =
  | { kind: "run_not_found"; runId?: string }
  | {
      kind: "read";
      run: SubagentRunSummary;
      availability: "available";
      slice: SubagentRunEventSlice;
    }
  | {
      kind: "read";
      run: SubagentRunSummary;
      availability: "unavailable";
      reason: string;
    };

interface SubagentRunEventRow {
  sequence: number;
  event_json: string;
  created_at: string;
}

export class SubagentRunEventStore {
  private readonly database: DatabaseHandle;

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
  }

  beginRun(sessionId: string, runId: string): void {
    this.database.sqlite
      .prepare("delete from subagent_run_events where session_id = ? and run_id <> ?")
      .run(sessionId, runId);
  }

  append(sessionId: string, runId: string, event: SubagentRunEvent): boolean {
    const bounded = boundSubagentRunEvent(event);
    const insert = this.database.sqlite.transaction(() => {
      const row = this.database.sqlite
        .prepare(
          `select count(*) as count, coalesce(max(sequence), 0) as last
             from subagent_run_events where run_id = ?`,
        )
        .get(runId) as { count: number; last: number };
      if (row.count >= MAX_SUBAGENT_RUN_EVENTS) return false;
      this.database.sqlite
        .prepare(
          `insert into subagent_run_events (session_id, run_id, sequence, event_json, created_at)
           values (?, ?, ?, ?, ?)`,
        )
        .run(sessionId, runId, row.last + 1, JSON.stringify(bounded), new Date().toISOString());
      return true;
    });
    return insert.immediate();
  }

  read(runId: string, cursor = 0, limit = DEFAULT_SUBAGENT_RUN_EVENT_READ_LIMIT): SubagentRunEventSlice {
    const boundedLimit = Math.min(Math.max(1, Math.trunc(limit)), MAX_SUBAGENT_RUN_EVENT_READ_LIMIT);
    const rows = this.database.sqlite
      .prepare(
        `select sequence, event_json, created_at from subagent_run_events
          where run_id = ? and sequence > ?
          order by sequence asc
          limit ?`,
      )
      .all(runId, cursor, boundedLimit + 1) as SubagentRunEventRow[];
    const page = rows.slice(0, boundedLimit);
    const total = this.database.sqlite
      .prepare("select count(*) as count from subagent_run_events where run_id = ?")
      .get(runId) as { count: number };
    return {
      events: page.map(rowToEvent),
      nextCursor: page.at(-1)?.sequence ?? cursor,
      hasMore: rows.length > boundedLimit,
      limitReached: total.count >= MAX_SUBAGENT_RUN_EVENTS,
    };
  }

  close(): void {
    this.database.close();
  }
}

export interface SubagentRunEventRecorder {
  sink: SubagentRunEventSink;
  close(): void;
}

export function createSubagentRunEventRecorder(
  stateDir: string,
  session: SubagentSession,
  runId: string,
): SubagentRunEventRecorder | undefined {
  if (!subagentRunEventsSupported(session)) return undefined;
  const store = new SubagentRunEventStore(stateDir);
  let open = true;
  try {
    store.beginRun(session.id, runId);
  } catch {
    store.close();
    return undefined;
  }
  return {
    sink: (event) => {
      if (!open) return;
      try {
        if (!store.append(session.id, runId, event)) open = false;
      } catch {
        open = false;
      }
    },
    close: () => {
      open = false;
      store.close();
    },
  };
}

export function readSubagentRunEvents(
  stateDir: string,
  session: SubagentSession,
  request: SubagentRunEventReadRequest,
): SubagentRunEventRead {
  const run = selectRun(session, request.runId);
  if (!run) return { kind: "run_not_found", ...(request.runId ? { runId: request.runId } : {}) };
  if (!subagentRunEventsSupported(session)) {
    return {
      kind: "read",
      run,
      availability: "unavailable",
      reason: `Provider ${session.provider} does not produce structured Run output; `
        + "Subagent Run events are unavailable.",
    };
  }
  const store = new SubagentRunEventStore(stateDir);
  try {
    return {
      kind: "read",
      run,
      availability: "available",
      slice: store.read(run.id, request.cursor, request.limit),
    };
  } finally {
    store.close();
  }
}

export function subagentRunEventsSupported(session: SubagentSession): boolean {
  return isSubagentProvider(session.provider) && subagentProviderRunEventsSupported(session.provider);
}

export function boundSubagentRunEvent(event: SubagentRunEvent): SubagentRunEvent & { truncated?: true } {
  const state = { truncated: false };
  const bounded = boundEventFields(event, state);
  return state.truncated ? { ...bounded, truncated: true } : bounded;
}

function boundEventFields(event: SubagentRunEvent, state: { truncated: boolean }): SubagentRunEvent {
  switch (event.type) {
    case "message":
      return {
        type: "message",
        role: event.role,
        text: boundText(event.text, MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES, state),
      };
    case "error":
      return {
        type: "error",
        message: boundText(event.message, MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES, state),
      };
    case "tool_call": {
      const input = boundPayload(event.input, state);
      return {
        type: "tool_call",
        ...(event.callId ? { callId: boundText(event.callId, MAX_IDENTIFIER_BYTES, state) } : {}),
        name: boundText(event.name, MAX_IDENTIFIER_BYTES, state),
        ...(input !== undefined ? { input } : {}),
      };
    }
    case "tool_result": {
      const output = boundPayload(event.output, state);
      return {
        type: "tool_result",
        ...(event.callId ? { callId: boundText(event.callId, MAX_IDENTIFIER_BYTES, state) } : {}),
        isError: event.isError === true,
        ...(output !== undefined ? { output } : {}),
      };
    }
  }
}

function boundPayload(value: unknown, state: { truncated: boolean }): unknown {
  const normalized = normalizeAuditValue(value);
  if (normalized === undefined) return undefined;
  if (typeof normalized === "string") {
    return boundText(normalized, MAX_SUBAGENT_RUN_EVENT_PAYLOAD_BYTES, state);
  }
  const serialized = JSON.stringify(normalized);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_SUBAGENT_RUN_EVENT_PAYLOAD_BYTES) return normalized;
  return boundText(serialized, MAX_SUBAGENT_RUN_EVENT_PAYLOAD_BYTES, state);
}

function boundText(value: string, maxBytes: number, state: { truncated: boolean }): string {
  const normalized = normalizeAuditValue(value);
  const text = typeof normalized === "string" ? normalized : String(value);
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  state.truncated = true;
  return bytes.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/u, "");
}

function selectRun(session: SubagentSession, runId: string | undefined): SubagentRunSummary | undefined {
  const candidates = [session.activeRun, session.latestRun].filter(
    (run): run is SubagentRunSummary => Boolean(run),
  );
  if (!runId) return candidates[0];
  return candidates.find((run) => run.id === runId);
}

function rowToEvent(row: SubagentRunEventRow): StoredSubagentRunEvent {
  const event = JSON.parse(row.event_json) as SubagentRunEvent & { truncated?: true };
  return { sequence: row.sequence, at: row.created_at, ...event };
}
