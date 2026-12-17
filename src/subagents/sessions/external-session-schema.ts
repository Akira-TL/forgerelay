import { z } from "zod";
import { SUBAGENT_PROVIDERS, type SubagentProvider } from "../profiles.js";

export type ExternalProviderSessionOperationInput = {
  operation: "discover";
  provider: SubagentProvider;
};

export const EXTERNAL_PROVIDER_SESSION_OPERATIONS = ["discover"] as const satisfies readonly
  ExternalProviderSessionOperationInput["operation"][];

export const externalProviderSessionInputSchemas = [
  z.object({
    operation: z.literal("discover"),
    provider: z.enum(SUBAGENT_PROVIDERS),
  }).strict(),
] as const;

export function isExternalProviderSessionOperation(
  input: { operation: string },
): input is ExternalProviderSessionOperationInput {
  return (EXTERNAL_PROVIDER_SESSION_OPERATIONS as readonly string[]).includes(input.operation);
}
