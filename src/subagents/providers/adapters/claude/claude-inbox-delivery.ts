import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { ExternalProviderSessionDeliveryResult } from "../../external/external-sessions.js";
import { asRecord, directString, errorMessage } from "../../shared.js";

export const CLAUDE_VERIFIED_PEER_PROTOCOLS: readonly number[] = [1];
export const CLAUDE_INBOX_LINE_LIMIT = 1_048_576;
export const CLAUDE_INBOX_DEFAULT_SETTLE_MS = 250;

export interface ClaudeInboxDeliveryOptions {
  platform?: NodeJS.Platform;
  settleMs?: number;
}

export interface ClaudeInboxDeliveryRequest {
  configDir: string;
  pid: number | undefined;
  sessionId: string;
  message: string;
  options: ClaudeInboxDeliveryOptions;
}

type InboxDelivery = Omit<ExternalProviderSessionDeliveryResult, "observed">;

export async function deliverToClaudeInbox(request: ClaudeInboxDeliveryRequest): Promise<InboxDelivery> {
  if ((request.options.platform ?? process.platform) === "win32") {
    return unsupported("Claude Code inbox delivery requires an authentication token on native Windows.");
  }
  if (request.pid === undefined) return unsupported("Claude Code did not report a process ID for the session.");
  const record = await readSessionRecord(join(request.configDir, "sessions", `${request.pid}.json`));
  if (typeof record === "string") return unsupported(record);
  if (directString(record.sessionId) !== request.sessionId) {
    return unsupported("The Claude Code process record belongs to a different session.");
  }
  const peerProtocol = record.peerProtocol;
  if (typeof peerProtocol !== "number" || !CLAUDE_VERIFIED_PEER_PROTOCOLS.includes(peerProtocol)) {
    return unsupported(`Claude Code peerProtocol ${JSON.stringify(peerProtocol ?? null)} is not a verified version.`);
  }
  const socketPath = directString(record.messagingSocketPath);
  if (!socketPath) return unsupported("The Claude Code session has no inbox socket.");
  const line = `${claudeInboxFrame(request.sessionId, request.message)}\n`;
  if (line.length > CLAUDE_INBOX_LINE_LIMIT) {
    return unsupported(`The encoded message exceeds the Claude Code inbox line limit of ${CLAUDE_INBOX_LINE_LIMIT}.`);
  }
  return writeInboxLine(socketPath, line, request.options.settleMs ?? CLAUDE_INBOX_DEFAULT_SETTLE_MS);
}

export function claudeInboxFrame(sessionId: string, message: string): string {
  return JSON.stringify({ type: "user", session_id: sessionId, message: { role: "user", content: message } });
}

async function readSessionRecord(path: string): Promise<Record<string, unknown> | string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return `The Claude Code process record could not be read: ${errorMessage(error)}`;
  }
  try {
    return asRecord(JSON.parse(text)) ?? "The Claude Code process record is not a JSON object.";
  } catch {
    return "The Claude Code process record is not valid JSON.";
  }
}

function writeInboxLine(socketPath: string, line: string, settleMs: number): Promise<InboxDelivery> {
  return new Promise((resolve) => {
    const socket = createConnection({ path: socketPath });
    let written = false;
    let settled = false;
    let received = "";
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: InboxDelivery, close: "end" | "destroy") => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (close === "end") socket.end();
      else socket.destroy();
      resolve(result);
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
    });
    socket.on("connect", () => {
      socket.write(line, (error) => {
        if (error) return;
        written = true;
        timer = setTimeout(() => finish({ outcome: "delivered" }, "end"), settleMs);
      });
    });
    socket.on("error", (error) => {
      finish(
        written
          ? refused(`The Claude Code inbox dropped the connection: ${errorMessage(error)}`, received)
          : unsupported(`The Claude Code inbox socket is unavailable: ${errorMessage(error)}`),
        "destroy",
      );
    });
    socket.on("close", () => {
      finish(
        written
          ? refused("The Claude Code inbox closed the connection after the message was written.", received)
          : unsupported("The Claude Code inbox closed the connection before the message was written."),
        "destroy",
      );
    });
  });
}

function unsupported(reason: string): InboxDelivery {
  return { outcome: "unsupported", reason };
}

function refused(reason: string, received: string): InboxDelivery {
  const reply = received.trim().slice(0, 500);
  return { outcome: "refused", reason: reply ? `${reason} Inbox reply: ${reply}` : reason };
}
