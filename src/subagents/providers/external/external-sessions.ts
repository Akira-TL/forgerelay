import type { SubagentProvider } from "../../profiles.js";
import type { SubagentRunEvent } from "../events/run-events.js";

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

export interface ExternalProviderSessionDiscoveryGap {
  reason: string;
}

export interface ExternalProviderSessionDiscovery {
  sessions: ExternalProviderSessionObservation[];
  incomplete?: ExternalProviderSessionDiscoveryGap;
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
  maxEntries: number;
  signal?: AbortSignal;
}

export type ExternalProviderSessionRecordEntry = SubagentRunEvent & { at?: string };

export interface ExternalProviderSessionRecord {
  providerSessionId: string;
  cwd: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  totalEntries: number;
  entries: ExternalProviderSessionRecordEntry[];
}

export interface ExternalProviderSessionStopInput {
  providerSessionId: string;
  signal?: AbortSignal;
}

export type ExternalProviderSessionStopOutcome = "stopped" | "unsupported";

export interface ExternalProviderSessionStopResult {
  outcome: ExternalProviderSessionStopOutcome;
  reason?: string;
  observed?: ExternalProviderSessionHolderState;
}

export interface ExternalProviderSessionCapability {
  discover?(input: ExternalProviderSessionDiscoverInput): Promise<ExternalProviderSessionDiscovery>;
  holderStatus?(input: ExternalProviderSessionHolderInput): Promise<ExternalProviderSessionHolderState>;
  deliver?(input: ExternalProviderSessionDeliverInput): Promise<ExternalProviderSessionDeliveryResult>;
  readRecord?(input: ExternalProviderSessionRecordInput): Promise<ExternalProviderSessionRecord | undefined>;
  stop?(input: ExternalProviderSessionStopInput): Promise<ExternalProviderSessionStopResult>;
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

export class ExternalProviderSessionUnsupportedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ExternalProviderSessionUnsupportedError";
  }
}
