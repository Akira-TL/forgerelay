import { z } from "zod";
import {
  externalProviderSessionInputSchemas,
  type ExternalProviderSessionOperationInput,
} from "../external/external-session-schema.js";
import { MAX_SUBAGENT_RUN_EVENT_READ_LIMIT } from "../events/run-events.js";

export type SubagentSessionCapabilityInput =
  | {
      operation: "start";
      target: string;
      prompt: string;
      model?: string;
      thinking?: string;
    }
  | {
      operation: "resume";
      sessionId: string;
      prompt: string;
    }
  | {
      operation: "status";
      sessionId: string;
    }
  | {
      operation: "stop";
      sessionId: string;
    }
  | {
      operation: "delete";
      sessionId: string;
    }
  | {
      operation: "list";
    }
  | ExternalProviderSessionOperationInput
  | { operation: "events"; sessionId: string; runId?: string; cursor?: number; limit?: number };

export const subagentSessionInputSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("start"),
    target: z.string().min(1),
    prompt: z.string().min(1),
    model: z.string().min(1).optional(),
    thinking: z.string().min(1).optional(),
  }).strict(),
  z.object({
    operation: z.literal("resume"),
    sessionId: z.string().min(1),
    prompt: z.string().min(1),
  }).strict(),
  z.object({
    operation: z.literal("status"),
    sessionId: z.string().min(1),
  }).strict(),
  z.object({
    operation: z.literal("stop"),
    sessionId: z.string().min(1),
  }).strict(),
  z.object({
    operation: z.literal("delete"),
    sessionId: z.string().min(1),
  }).strict(),
  z.object({ operation: z.literal("list") }).strict(),
  ...externalProviderSessionInputSchemas,
  z.object({
    operation: z.literal("events"),
    sessionId: z.string().min(1),
    runId: z.string().min(1).optional(),
    cursor: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(MAX_SUBAGENT_RUN_EVENT_READ_LIMIT).optional(),
  }).strict(),
]);
