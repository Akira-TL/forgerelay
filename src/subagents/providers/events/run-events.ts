import type { SubagentProvider } from "../../profiles.js";

export type SubagentRunEvent =
  | { type: "message"; role: "assistant" | "user"; text: string }
  | { type: "tool_call"; callId?: string; name: string; input?: unknown }
  | { type: "tool_result"; callId?: string; isError: boolean; output?: unknown }
  | { type: "error"; message: string };

export type SubagentRunEventSink = (event: SubagentRunEvent) => void;

const RUN_EVENT_SUPPORT: Readonly<Record<SubagentProvider, boolean>> = {
  codex: false,
  claude: true,
  opencode: false,
  pi: false,
  cursor: false,
  copilot: false,
};

export function subagentProviderRunEventsSupported(provider: SubagentProvider): boolean {
  return RUN_EVENT_SUPPORT[provider];
}
