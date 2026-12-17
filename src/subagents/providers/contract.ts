import type { SubagentProvider } from "../profiles.js";
import type { ExternalProviderSessionCapability } from "./external/external-sessions.js";
import type { SubagentRunEventSink } from "./events/run-events.js";

export type SubagentWriteMode = "read_only" | "allowed" | "full_access";

export interface SubagentRunInput {
  prompt: string;
  workspace: string;
  providerSessionId?: string;
  writeMode?: SubagentWriteMode;
  model?: string;
  thinking?: string;
  signal?: AbortSignal;
  onEvent?: SubagentRunEventSink;
}

export interface SubagentRunResult {
  provider: string;
  providerSessionId: string | null;
  finalResponse: string;
}

export interface SubagentProviderAdapter {
  readonly provider: SubagentProvider;
  run(input: SubagentRunInput): Promise<SubagentRunResult>;
  readonly externalSessions?: ExternalProviderSessionCapability;
}

export class SubagentProviderSessionHeldError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SubagentProviderSessionHeldError";
  }
}
