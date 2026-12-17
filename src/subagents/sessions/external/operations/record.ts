import { normalizeAuditValue } from "../../../../activity/runtime/lifecycle.js";
import { CapabilityError } from "../../../../mcp/server/core/capability-registry.js";
import type { SubagentProvider } from "../../../profiles.js";
import type {
  ExternalProviderSessionAccess,
  ExternalProviderSessionCapability,
  ExternalProviderSessionRecordEntry,
} from "../../../providers/external/external-sessions.js";
import type { SubagentRunEvent } from "../../../providers/events/run-events.js";
import type { ExternalProviderSessionRecordDetail } from "../external-session-schema.js";
import { boundSubagentRunEvent, MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES } from "../../events/run-events.js";
import { isInsideWorkspace } from "../workspace-containment.js";

export interface ExternalProviderSessionRecordBounds {
  maxEntries: number;
  maxEntryTextBytes: number;
  maxBytes: number;
}

export const EXTERNAL_PROVIDER_SESSION_RECORD_BOUNDS: Readonly<
  Record<ExternalProviderSessionRecordDetail, ExternalProviderSessionRecordBounds>
> = {
  summary: { maxEntries: 20, maxEntryTextBytes: 1024, maxBytes: 32 * 1024 },
  full: { maxEntries: 1000, maxEntryTextBytes: MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES, maxBytes: 256 * 1024 },
};

const MAX_TITLE_BYTES = 512;
const MAX_TIMESTAMP_BYTES = 64;

export interface ExternalProviderSessionRecordRequest {
  provider: SubagentProvider;
  providerSessionId: string;
  detail: ExternalProviderSessionRecordDetail;
  access: ExternalProviderSessionAccess;
  workspaceRoot: string;
}

type RecordReader = NonNullable<ExternalProviderSessionCapability["readRecord"]>;

type PublicRecordEntry = Record<string, unknown>;

export async function readExternalProviderSessionRecord(
  request: ExternalProviderSessionRecordRequest,
  readRecord: RecordReader,
): Promise<Record<string, unknown>> {
  const bounds = EXTERNAL_PROVIDER_SESSION_RECORD_BOUNDS[request.detail];
  const record = await readRecord({ providerSessionId: request.providerSessionId, maxEntries: bounds.maxEntries });
  if (!record || !(await isInsideWorkspace(record.cwd, request.workspaceRoot))) {
    throw new CapabilityError(
      "subagent.external_session_not_found",
      `External Provider Session ${request.providerSessionId} of ${request.provider} was not found in this Workspace.`,
    );
  }
  const shaped = record.entries
    .slice(-bounds.maxEntries)
    .map((entry) => publicEntry(entry, request.detail, bounds));
  const entries = newestWithinBytes(shaped, bounds.maxBytes);
  const totalEntries = Math.max(record.totalEntries, record.entries.length);
  const title = record.title ? boundedText(record.title, MAX_TITLE_BYTES).text : undefined;
  return {
    operation: "read",
    provider: request.provider,
    access: request.access,
    providerSessionId: request.providerSessionId,
    detail: request.detail,
    cwd: record.cwd,
    ...(title ? { title } : {}),
    ...(record.createdAt ? { createdAt: record.createdAt } : {}),
    ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
    totalEntries,
    omittedEntries: totalEntries - entries.length,
    entries,
    bounds: { maxEntries: bounds.maxEntries, maxBytes: bounds.maxBytes },
  };
}

function publicEntry(
  entry: ExternalProviderSessionRecordEntry,
  detail: ExternalProviderSessionRecordDetail,
  bounds: ExternalProviderSessionRecordBounds,
): PublicRecordEntry {
  const { at, ...rest } = entry;
  const bounded = boundSubagentRunEvent(rest as SubagentRunEvent);
  const shaped = detail === "summary" ? summaryEvent(bounded, bounds.maxEntryTextBytes) : bounded;
  const timestamp = typeof at === "string" && Buffer.byteLength(at, "utf8") <= MAX_TIMESTAMP_BYTES ? at : undefined;
  return { ...(timestamp ? { at: timestamp } : {}), ...shaped };
}

function summaryEvent(event: SubagentRunEvent & { truncated?: true }, maxTextBytes: number): PublicRecordEntry {
  const flag = (truncated: boolean) => (truncated || event.truncated ? { truncated: true } : {});
  switch (event.type) {
    case "message": {
      const text = boundedText(event.text, maxTextBytes);
      return { type: "message", role: event.role, text: text.text, ...flag(text.truncated) };
    }
    case "error": {
      const message = boundedText(event.message, maxTextBytes);
      return { type: "error", message: message.text, ...flag(message.truncated) };
    }
    case "tool_call":
      return { type: "tool_call", ...(event.callId ? { callId: event.callId } : {}), name: event.name };
    case "tool_result":
      return { type: "tool_result", ...(event.callId ? { callId: event.callId } : {}), isError: event.isError };
  }
}

function newestWithinBytes(entries: PublicRecordEntry[], maxBytes: number): PublicRecordEntry[] {
  const kept: PublicRecordEntry[] = [];
  let bytes = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const size = Buffer.byteLength(JSON.stringify(entries[index]), "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    kept.push(entries[index]!);
  }
  return kept.reverse();
}

function boundedText(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const normalized = normalizeAuditValue(value);
  const text = typeof normalized === "string" ? normalized : String(value);
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/u, ""), truncated: true };
}
