import type {
  SubagentProviderAdapter,
  SubagentRunInput,
  SubagentRunResult,
} from "../../contract.js";
import {
  runExternalCommand,
  type ExternalCommandRunner,
} from "../../runtime/external-command.js";
import { removeForgeRelayNodeModulesBinFromPath } from "../../path.js";
import { ClaudeExternalProviderSessions } from "./claude-external-sessions.js";
import type { SubagentRunEvent, SubagentRunEventSink } from "../../events/run-events.js";
import { asRecord, directString, requireFinalResponse } from "../../shared.js";

export class ClaudeSubagentAdapter implements SubagentProviderAdapter {
  readonly provider = "claude" as const;
  readonly externalSessions: ClaudeExternalProviderSessions;

  constructor(
    private readonly runner: ExternalCommandRunner = runExternalCommand,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.externalSessions = new ClaudeExternalProviderSessions(runner, env);
  }

  async run(input: SubagentRunInput): Promise<SubagentRunResult> {
    const command = this.env.CLAUDE_COMMAND?.trim() || "claude";
    const result = await this.runner({
      command,
      args: claudeCommandArgs(input),
      cwd: input.workspace,
      env: claudeCommandEnvironment(this.env),
      signal: input.signal,
      stdin: input.prompt,
      label: "Claude",
      ...(input.onEvent ? { onStdoutLine: claudeStreamLineHandler(input.onEvent) } : {}),
    });
    const parsed = parseClaudeJsonOutput(result.stdout);
    if (parsed.error) throw new Error(parsed.error);
    return {
      provider: this.provider,
      providerSessionId: parsed.providerSessionId ?? input.providerSessionId ?? null,
      finalResponse: requireFinalResponse("Claude", parsed.finalResponse),
    };
  }
}

export function claudeCommandArgs(input: SubagentRunInput): string[] {
  const args = [
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
  ];
  if (input.model) args.push("--model", input.model);
  if (input.thinking) args.push("--effort", input.thinking);
  if (input.providerSessionId) args.push("--resume", input.providerSessionId);
  return args;
}

export function parseClaudeJsonOutput(output: string): {
  providerSessionId?: string;
  finalResponse: string;
  error?: string;
} {
  const records = parseJsonRecords(output);
  let providerSessionId: string | undefined;
  let finalResponse = "";
  let error: string | undefined;

  for (const record of records) {
    providerSessionId = directString(record.session_id) ?? providerSessionId;
    const resultError = claudeResultError(record);
    if (resultError) error = resultError;
    if (typeof record.result === "string") finalResponse = record.result;
  }
  return { providerSessionId, finalResponse, error };
}

export function claudeStreamLineHandler(sink: SubagentRunEventSink): (line: string) => void {
  return (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let record: Record<string, unknown> | undefined;
    try {
      record = asRecord(JSON.parse(trimmed));
    } catch {
      return;
    }
    if (!record) return;
    for (const event of normalizeClaudeStreamRecord(record)) sink(event);
  };
}

export function normalizeClaudeStreamRecord(record: Record<string, unknown>): SubagentRunEvent[] {
  switch (record.type) {
    case "assistant":
      return claudeMessageEvents(record, "assistant");
    case "user":
      return claudeMessageEvents(record, "user");
    case "result": {
      const error = claudeResultError(record);
      return error ? [{ type: "error", message: error }] : [];
    }
    default:
      return [];
  }
}

function claudeMessageEvents(
  record: Record<string, unknown>,
  role: "assistant" | "user",
): SubagentRunEvent[] {
  const message = asRecord(record.message);
  const content = message?.content;
  if (typeof content === "string") {
    return content.trim() ? [{ type: "message", role, text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const events: SubagentRunEvent[] = [];
  for (const entry of content) {
    const block = asRecord(entry);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      events.push({ type: "message", role, text: block.text });
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      const callId = directString(block.id);
      events.push({
        type: "tool_call",
        ...(callId ? { callId } : {}),
        name: block.name,
        ...(block.input !== undefined ? { input: block.input } : {}),
      });
    } else if (block.type === "tool_result") {
      const callId = directString(block.tool_use_id);
      const output = claudeToolResultOutput(block.content);
      events.push({
        type: "tool_result",
        ...(callId ? { callId } : {}),
        isError: block.is_error === true,
        ...(output !== undefined ? { output } : {}),
      });
    }
  }
  if (record.is_api_error_message === true && role === "assistant") {
    const text = events.flatMap((event) => event.type === "message" ? [event.text] : []).join("\n");
    const reason = directString(record.error);
    return [{
      type: "error",
      message: [reason, text].filter(Boolean).join(": ") || "Claude reported an API error.",
    }];
  }
  return events;
}

function claudeToolResultOutput(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  const blocks = content.map(asRecord);
  if (blocks.every((block) => block?.type === "text" && typeof block.text === "string")) {
    return blocks.map((block) => block!.text as string).join("\n");
  }
  return content;
}

function parseJsonRecords(output: string): Record<string, unknown>[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map(asRecord).filter((record): record is Record<string, unknown> => Boolean(record));
    }
    const record = asRecord(parsed);
    return record ? [record] : [];
  } catch {
    const records: Record<string, unknown>[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      try {
        const record = asRecord(JSON.parse(line));
        if (record) records.push(record);
      } catch {
        // Ignore non-JSON diagnostic lines; the command runner preserves stderr separately.
      }
    }
    return records;
  }
}

function claudeResultError(record: Record<string, unknown>): string | undefined {
  const subtype = directString(record.subtype);
  const isError = record.is_error === true || subtype?.startsWith("error");
  if (!isError) return undefined;
  const message =
    directString(record.error) ??
    directString(record.message) ??
    directString(record.result) ??
    subtype ??
    "Claude returned an error result.";
  return `Claude returned an error result: ${message}`;
}

export function claudeCommandEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const key of [
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
    "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  ]) {
    delete next[key];
  }
  if (!env.CLAUDE_COMMAND && next.PATH) {
    next.PATH = removeForgeRelayNodeModulesBinFromPath(next.PATH);
  }
  return next;
}
