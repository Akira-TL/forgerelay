import type { SubagentProvider } from "../profiles.js";

export const EXTERNAL_PROVIDER_SESSION_ACCESS_LEVELS = ["off", "read", "write"] as const;

export type ExternalProviderSessionAccess = (typeof EXTERNAL_PROVIDER_SESSION_ACCESS_LEVELS)[number];

export type ExternalProviderSessionsConfig = Partial<Record<SubagentProvider, ExternalProviderSessionAccess>>;

export type ExternalProviderSessionStatus = "busy" | "idle" | "unknown";

export interface ExternalProviderSessionHolderState {
  held: boolean;
  status: ExternalProviderSessionStatus;
  providerStatus?: string;
}

export interface ExternalProviderSessionObservation extends ExternalProviderSessionHolderState {
  providerSessionId: string;
  cwd: string;
  name?: string;
  startedAt?: string;
}

export interface ExternalProviderSessionDiscoverInput {
  workspaceRoot: string;
  signal?: AbortSignal;
}

export interface ExternalProviderSessionHolderInput {
  providerSessionId: string;
  signal?: AbortSignal;
}

export type ExternalProviderSessionDeliveryOutcome = "delivered" | "held" | "refused" | "unsupported";

export interface ExternalProviderSessionDeliverInput {
  providerSessionId: string;
  message: string;
  signal?: AbortSignal;
}

export interface ExternalProviderSessionDeliveryResult {
  outcome: ExternalProviderSessionDeliveryOutcome;
  reason?: string;
  observed?: ExternalProviderSessionHolderState;
}

export interface ExternalProviderSessionRecordInput {
  providerSessionId: string;
  detail: "summary" | "full";
  signal?: AbortSignal;
}

export interface ExternalProviderSessionStopInput {
  providerSessionId: string;
  signal?: AbortSignal;
}

export interface ExternalProviderSessionCapability {
  discover?(input: ExternalProviderSessionDiscoverInput): Promise<ExternalProviderSessionObservation[]>;
  holderStatus?(input: ExternalProviderSessionHolderInput): Promise<ExternalProviderSessionHolderState>;
  deliver?(input: ExternalProviderSessionDeliverInput): Promise<ExternalProviderSessionDeliveryResult>;
  readRecord?(input: ExternalProviderSessionRecordInput): Promise<unknown>;
  stop?(input: ExternalProviderSessionStopInput): Promise<ExternalProviderSessionHolderState>;
}

export class ExternalProviderSessionHolderUnknownError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ExternalProviderSessionHolderUnknownError";
  }
}

export class ExternalProviderSessionNotHeldError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ExternalProviderSessionNotHeldError";
  }
}
