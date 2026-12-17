import { z } from "zod";
import { SUBAGENT_PROVIDERS, type SubagentProvider } from "../profiles.js";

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
    };

export const EXTERNAL_PROVIDER_SESSION_OPERATIONS = ["discover", "deliver"] as const satisfies readonly
  ExternalProviderSessionOperationInput["operation"][];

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
] as const;

export function isExternalProviderSessionOperation(
  input: { operation: string },
): input is ExternalProviderSessionOperationInput {
  return (EXTERNAL_PROVIDER_SESSION_OPERATIONS as readonly string[]).includes(input.operation);
}
