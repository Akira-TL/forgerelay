import { z } from "zod";
import { SUBAGENT_PROVIDERS, type SubagentProvider } from "../../profiles.js";

export const EXTERNAL_PROVIDER_SESSION_RECORD_DETAILS = ["summary", "full"] as const;

export type ExternalProviderSessionRecordDetail = (typeof EXTERNAL_PROVIDER_SESSION_RECORD_DETAILS)[number];

export const EXTERNAL_PROVIDER_SESSION_MESSAGE_MAX_LENGTH = 1_000_000;

export type ExternalProviderSessionOperationInput =
  | {
      operation: "discover";
      provider: SubagentProvider;
    }
  | {
      operation: "deliver";
      provider: SubagentProvider;
      providerSessionId: string;
      message: string;
    }
  | {
      operation: "bind";
      provider: SubagentProvider;
      providerSessionId: string;
      target?: string;
      model?: string;
      thinking?: string;
    }
  | {
      operation: "read";
      provider: SubagentProvider;
      providerSessionId: string;
      detail?: ExternalProviderSessionRecordDetail;
    }
  | {
      operation: "stop_external";
      provider: SubagentProvider;
      providerSessionId: string;
    };

export const EXTERNAL_PROVIDER_SESSION_OPERATIONS = [
  "discover",
  "deliver",
  "bind",
  "read",
  "stop_external",
] as const satisfies readonly ExternalProviderSessionOperationInput["operation"][];

export const externalProviderSessionInputSchemas = [
  z.object({
    operation: z.literal("discover"),
    provider: z.enum(SUBAGENT_PROVIDERS),
  }).strict(),
  z.object({
    operation: z.literal("deliver"),
    provider: z.enum(SUBAGENT_PROVIDERS),
    providerSessionId: z.string().min(1),
    message: z.string().min(1).max(EXTERNAL_PROVIDER_SESSION_MESSAGE_MAX_LENGTH),
  }).strict(),
  z.object({
    operation: z.literal("bind"),
    provider: z.enum(SUBAGENT_PROVIDERS),
    providerSessionId: z.string().min(1),
    target: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    thinking: z.string().min(1).optional(),
  }).strict(),
  z.object({
    operation: z.literal("read"),
    provider: z.enum(SUBAGENT_PROVIDERS),
    providerSessionId: z.string().min(1).max(256),
    detail: z.enum(EXTERNAL_PROVIDER_SESSION_RECORD_DETAILS).optional(),
  }).strict(),
  z.object({
    operation: z.literal("stop_external"),
    provider: z.enum(SUBAGENT_PROVIDERS),
    providerSessionId: z.string().min(1).max(256),
  }).strict(),
] as const;

export function isExternalProviderSessionOperation(
  input: { operation: string },
): input is ExternalProviderSessionOperationInput {
  return (EXTERNAL_PROVIDER_SESSION_OPERATIONS as readonly string[]).includes(input.operation);
}
