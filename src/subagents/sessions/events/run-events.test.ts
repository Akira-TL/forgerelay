import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createSubagentRunEventRecorder,
  MAX_SUBAGENT_RUN_EVENT_PAYLOAD_BYTES,
  MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES,
  MAX_SUBAGENT_RUN_EVENTS,
  readSubagentRunEvents,
  SubagentRunEventStore,
} from "./run-events.js";
import { SubagentSessionStore, type SubagentSession } from "../store.js";

async function stateDir(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-subagent-run-events-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function createSession(root: string, provider: string, runId: string): SubagentSession {
  const sessions = new SubagentSessionStore(root);
  try {
    return sessions.create({
      workspaceId: "ws_1",
      workspaceRoot: join(root, "project"),
      profileName: provider,
      provider,
      activeRun: { id: runId, startedAt: "2026-12-17T00:00:00.000Z" },
    });
  } finally {
    sessions.close();
  }
}

test("recorded events are bounded, redacted, and read with a cursor", async (t) => {
  const root = await stateDir(t);
  const session = createSession(root, "claude", "run_a");
  const recorder = createSubagentRunEventRecorder(root, session, "run_a");
  assert.ok(recorder);
  recorder.sink({ type: "message", role: "assistant", text: "x".repeat(MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES + 10) });
  recorder.sink({
    type: "tool_call",
    callId: "call_1",
    name: "Bash",
    input: { command: "y".repeat(MAX_SUBAGENT_RUN_EVENT_PAYLOAD_BYTES), when: new Date("2026-12-17T00:00:00.000Z") },
  });
  recorder.sink({ type: "tool_result", callId: "call_1", isError: false, output: { at: new Date(0), skip: () => 1 } });
  recorder.sink({ type: "error", message: "boom" });
  recorder.close();

  const first = readSubagentRunEvents(root, session, { limit: 2 });
  assert.equal(first.kind, "read");
  assert.ok(first.kind === "read" && first.availability === "available");
  assert.equal(first.run.id, "run_a");
  assert.equal(first.slice.events.length, 2);
  assert.equal(first.slice.hasMore, true);
  assert.equal(first.slice.nextCursor, 2);
  const [message, call] = first.slice.events;
  assert.equal(message?.type, "message");
  assert.equal(message?.truncated, true);
  assert.equal(message?.type === "message" && Buffer.byteLength(message.text), MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES);
  assert.equal(call?.type, "tool_call");
  assert.equal(call?.truncated, true);
  assert.equal(call?.type === "tool_call" && typeof call.input, "string");

  const second = readSubagentRunEvents(root, session, { cursor: first.slice.nextCursor });
  assert.ok(second.kind === "read" && second.availability === "available");
  assert.deepEqual(second.slice.events.map((event) => event.sequence), [3, 4]);
  assert.deepEqual(second.slice.events[0], {
    sequence: 3,
    at: second.slice.events[0]?.at,
    type: "tool_result",
    callId: "call_1",
    isError: false,
    output: { at: "1970-01-01T00:00:00.000Z" },
  });
  assert.equal(second.slice.hasMore, false);
  assert.equal(second.slice.limitReached, false);

  const caughtUp = readSubagentRunEvents(root, session, { cursor: 4 });
  assert.ok(caughtUp.kind === "read" && caughtUp.availability === "available");
  assert.deepEqual(caughtUp.slice.events, []);
  assert.equal(caughtUp.slice.nextCursor, 4);
});

test("providers without structured output report events as unavailable", async (t) => {
  const root = await stateDir(t);
  const session = createSession(root, "codex", "run_codex");
  assert.equal(createSubagentRunEventRecorder(root, session, "run_codex"), undefined);
  const read = readSubagentRunEvents(root, session, {});
  assert.ok(read.kind === "read" && read.availability === "unavailable");
  assert.match(read.reason, /codex/);
});

test("unknown runs are reported and a Run stops storing at the per-Run limit", async (t) => {
  const root = await stateDir(t);
  const session = createSession(root, "claude", "run_full");
  assert.deepEqual(readSubagentRunEvents(root, session, { runId: "run_other" }), {
    kind: "run_not_found",
    runId: "run_other",
  });
  const store = new SubagentRunEventStore(root);
  try {
    for (let index = 0; index < MAX_SUBAGENT_RUN_EVENTS; index += 1) {
      assert.equal(store.append(session.id, "run_full", { type: "message", role: "assistant", text: "e" }), true);
    }
    assert.equal(store.append(session.id, "run_full", { type: "message", role: "assistant", text: "drop" }), false);
    const tail = store.read("run_full", MAX_SUBAGENT_RUN_EVENTS - 1);
    assert.equal(tail.events.length, 1);
    assert.equal(tail.limitReached, true);
  } finally {
    store.close();
  }
});

test("a new Run replaces retained events and deleting the Session removes them", async (t) => {
  const root = await stateDir(t);
  const session = createSession(root, "claude", "run_old");
  const store = new SubagentRunEventStore(root);
  try {
    store.append(session.id, "run_old", { type: "message", role: "assistant", text: "old" });
    store.beginRun(session.id, "run_new");
    assert.equal(store.read("run_old").events.length, 0);
    store.append(session.id, "run_new", { type: "message", role: "assistant", text: "new" });
    const sessions = new SubagentSessionStore(root);
    try {
      sessions.delete(session.id);
    } finally {
      sessions.close();
    }
    assert.equal(store.read("run_new").events.length, 0);
  } finally {
    store.close();
  }
});
