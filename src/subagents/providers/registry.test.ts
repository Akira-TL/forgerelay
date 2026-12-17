import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  resolveAcpModelConfigUpdate,
  resolveAcpThinkingConfigUpdate,
} from "./adapters/acp.js";
import {
  ClaudeSubagentAdapter,
  claudeCommandArgs,
  claudeCommandEnvironment,
  parseClaudeJsonOutput,
} from "./adapters/claude/claude.js";
import {
  OpencodeSubagentAdapter,
  extractOpenCodeFinalResponse,
  opencodeCommandArgs,
  parseOpenCodeJsonLines,
} from "./adapters/opencode/opencode.js";
import type { ExternalCommandRequest } from "./runtime/external-command.js";
import {
  extractPiFinalResponse,
  extractPiProviderError,
  extractPiStreamingText,
  piCommandEnvironment,
} from "./adapters/pi.js";
import { subagentProviderContinuationSupported } from "./continuation.js";
import { createSubagentProviderAdapter } from "./registry.js";
import { removeForgeRelayNodeModulesBinFromPath } from "./path.js";
import { linkedAbortController, terminateChildOnAbort } from "./shared.js";
import type { SubagentProvider } from "../profiles.js";

const providers: SubagentProvider[] = [
  "codex",
  "claude",
  "opencode",
  "pi",
  "cursor",
  "copilot",
];

for (const provider of providers) {
  const adapter = createSubagentProviderAdapter(provider);
  assert.equal(adapter.provider, provider);
  assert.equal(typeof adapter.run, "function");
}

{
  const source = new AbortController();
  const linked = linkedAbortController(source.signal);
  source.abort(new Error("cancel provider"));
  assert.equal(linked.controller?.signal.aborted, true);
  linked.dispose();

  let killed = 0;
  const child = { kill: () => { killed += 1; return true; } };
  const childController = new AbortController();
  const detach = terminateChildOnAbort(child, childController.signal);
  childController.abort();
  assert.equal(killed, 1);
  detach();
}
assert.deepEqual(
  providers.map((provider) => [provider, subagentProviderContinuationSupported(provider)]),
  [
    ["codex", true],
    ["claude", true],
    ["opencode", true],
    ["pi", true],
    ["cursor", false],
    ["copilot", false],
  ],
);

assert.deepEqual(
  resolveAcpModelConfigUpdate({
    sessionId: "session_model_1",
    newSessionResponse: {
      configOptions: [
        {
          type: "select",
          id: "model",
          category: "model",
          options: [
            { value: "claude-sonnet-4.5", name: "Sonnet" },
            { value: "gpt-5.4", name: "GPT 5.4" },
          ],
        },
      ],
    },
  }, "gpt-5.4", "cursor"),
  { sessionId: "session_model_1", configId: "model", value: "gpt-5.4" },
);

assert.deepEqual(
  resolveAcpModelConfigUpdate({
    sessionId: "session_model_2",
    newSessionResponse: {
      configOptions: [
        {
          type: "select",
          id: "model_config",
          category: "model",
          options: [
            {
              group: "claude",
              name: "Claude",
              options: [
                { value: "claude-sonnet-4.5", name: "Sonnet" },
                { value: "claude-opus-4.5", name: "Opus" },
              ],
            },
          ],
        },
      ],
    },
  }, "claude-opus-4.5", "copilot"),
  { sessionId: "session_model_2", configId: "model_config", value: "claude-opus-4.5" },
);

assert.throws(
  () => resolveAcpModelConfigUpdate({
    sessionId: "session_model_3",
    newSessionResponse: {
      configOptions: [
        {
          type: "select",
          id: "model",
          category: "model",
          options: [{ value: "gpt-5.4", name: "GPT 5.4" }],
        },
      ],
    },
  }, "unknown-model", "cursor"),
  /Available values: gpt-5\.4/,
);

assert.throws(
  () => resolveAcpModelConfigUpdate(undefined, "gpt-5.4", "cursor"),
  /session metadata/,
);

assert.throws(
  () => resolveAcpModelConfigUpdate({ newSessionResponse: { configOptions: [] } }, "gpt-5.4", "cursor"),
  /session id/,
);

assert.throws(
  () => resolveAcpModelConfigUpdate({
    sessionId: "session_model_4",
    newSessionResponse: { configOptions: [] },
  }, "gpt-5.4", "cursor"),
  /does not expose a model/,
);

assert.deepEqual(
  resolveAcpThinkingConfigUpdate({
    sessionId: "session_1",
    newSessionResponse: {
      configOptions: [
        {
          type: "select",
          id: "effort",
          category: "thought_level",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
    },
  }, "high", "cursor"),
  { sessionId: "session_1", configId: "effort", value: "high" },
);

assert.deepEqual(
  resolveAcpThinkingConfigUpdate({
    sessionId: "session_2",
    newSessionResponse: {
      configOptions: [
        {
          type: "select",
          id: "thoughts",
          category: "thought_level",
          options: [
            {
              group: "reasoning",
              name: "Reasoning",
              options: [
                { value: "medium", name: "Medium" },
                { value: "xhigh", name: "X High" },
              ],
            },
          ],
        },
      ],
    },
  }, "xhigh", "copilot"),
  { sessionId: "session_2", configId: "thoughts", value: "xhigh" },
);

assert.throws(
  () => resolveAcpThinkingConfigUpdate({
    sessionId: "session_3",
    newSessionResponse: {
      configOptions: [
        {
          type: "select",
          id: "thoughts",
          category: "thought_level",
          options: [{ value: "low", name: "Low" }],
        },
      ],
    },
  }, "max", "cursor"),
  /Available values: low/,
);

assert.throws(
  () => resolveAcpThinkingConfigUpdate(undefined, "high", "copilot"),
  /session metadata/,
);

assert.throws(
  () => resolveAcpThinkingConfigUpdate({ newSessionResponse: { configOptions: [] } }, "high", "copilot"),
  /session id/,
);

assert.throws(
  () => resolveAcpThinkingConfigUpdate({
    sessionId: "session_4",
    newSessionResponse: { configOptions: [] },
  }, "high", "copilot"),
  /does not expose a thinking option/,
);

{
  const env = claudeCommandEnvironment({
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CLAUDE_CODE_SSE_PORT: "1234",
    CLAUDE_AGENT_SDK_VERSION: "test",
    CLAUDE_CODE_HOST_AUTH_ENV_VAR: "HOST_AUTH_TOKEN",
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:18080",
    PATH: "/usr/bin",
  });

  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(env.CLAUDE_CODE_SSE_PORT, undefined);
  assert.equal(env.CLAUDE_AGENT_SDK_VERSION, undefined);
  assert.equal(env.CLAUDE_CODE_HOST_AUTH_ENV_VAR, undefined);
  assert.equal(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:18080");
  assert.equal(env.PATH, "/usr/bin");
}

assert.deepEqual(
  claudeCommandArgs({
    prompt: "review",
    workspace: "/tmp/project",
    providerSessionId: "claude-session",
    model: "claude-sonnet-4-5",
    thinking: "high",
  }),
  [
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
    "--model",
    "claude-sonnet-4-5",
    "--effort",
    "high",
    "--resume",
    "claude-session",
  ],
);

assert.deepEqual(
  parseClaudeJsonOutput(JSON.stringify({
    type: "result",
    subtype: "success",
    session_id: "claude-session",
    result: "Final Claude response.",
  })),
  {
    providerSessionId: "claude-session",
    finalResponse: "Final Claude response.",
    error: undefined,
  },
);

{
  const calls: ExternalCommandRequest[] = [];
  const adapter = new ClaudeSubagentAdapter(async (request) => {
    calls.push(request);
    return {
      stdout: JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "claude-new-session",
        result: "Claude CLI response.",
      }),
      stderr: "",
      exitCode: 0,
    };
  }, { ...process.env, CLAUDE_COMMAND: "/custom/claude" });
  const result = await adapter.run({
    prompt: "review",
    workspace: "/tmp/project",
  });
  assert.equal(result.providerSessionId, "claude-new-session");
  assert.equal(result.finalResponse, "Claude CLI response.");
  assert.equal(calls[0]?.command, "/custom/claude");
  assert.equal(calls[0]?.stdin, "review");
}

assert.deepEqual(
  opencodeCommandArgs({
    prompt: "review",
    workspace: "/tmp/project",
    providerSessionId: "ses_existing",
    model: "openai/gpt-5.4",
    thinking: "high",
  }),
  [
    "run",
    "--format",
    "json",
    "--dir",
    "/tmp/project",
    "--dangerously-skip-permissions",
    "--model",
    "openai/gpt-5.4",
    "--variant",
    "high",
    "--session",
    "ses_existing",
  ],
);

assert.deepEqual(
  parseOpenCodeJsonLines([
    JSON.stringify({ type: "step_start", sessionID: "ses_123", part: { type: "step-start" } }),
    JSON.stringify({
      type: "text",
      sessionID: "ses_123",
      part: { type: "text", messageID: "msg_1", text: "Final " },
    }),
    JSON.stringify({
      type: "text",
      sessionID: "ses_123",
      part: { type: "text", messageID: "msg_1", text: "OpenCode response." },
    }),
  ].join("\n")),
  { providerSessionId: "ses_123", finalResponse: "Final OpenCode response." },
);

{
  const calls: ExternalCommandRequest[] = [];
  const adapter = new OpencodeSubagentAdapter(async (request) => {
    calls.push(request);
    if (request.args[0] === "export") {
      return {
        stdout: JSON.stringify({
          data: [
            {
              info: { id: "msg_assistant", role: "assistant" },
              parts: [{ type: "text", text: "Recovered OpenCode response." }],
            },
          ],
        }),
        stderr: "",
        exitCode: 0,
      };
    }
    return {
      stdout: JSON.stringify({
        type: "step_start",
        sessionID: "ses_recover",
        part: { type: "step-start" },
      }),
      stderr: "",
      exitCode: 0,
    };
  }, { ...process.env, OPENCODE_COMMAND: "/custom/opencode" });
  const result = await adapter.run({
    prompt: "continue",
    workspace: "/tmp/project",
    providerSessionId: "ses_recover",
  });
  assert.equal(result.providerSessionId, "ses_recover");
  assert.equal(result.finalResponse, "Recovered OpenCode response.");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.args, ["export", "ses_recover"]);
}

assert.equal(
  extractOpenCodeFinalResponse({
    data: [
      {
        info: { id: "msg_user", role: "user" },
        parts: [{ type: "text", text: "Review the change." }],
      },
      {
        info: { id: "msg_assistant", role: "assistant" },
        parts: [
          { type: "reasoning", text: "thinking" },
          { type: "tool", tool: "grep", input: { pattern: "secret" }, output: "src/foo.ts" },
          { type: "text", text: "Final OpenCode response." },
        ],
      },
    ],
  }),
  "Final OpenCode response.",
);

assert.equal(
  extractOpenCodeFinalResponse({
    data: [
      {
        id: "msg_user",
        type: "user",
        text: "Review the change.",
      },
      {
        id: "msg_assistant",
        type: "assistant",
        content: [
          { type: "reasoning", text: "thinking" },
          { type: "tool", name: "grep", state: { status: "completed", result: "src/foo.ts" } },
          { type: "text", text: "Final OpenCode v2 response." },
        ],
      },
    ],
  }),
  "Final OpenCode v2 response.",
);

assert.equal(
  extractOpenCodeFinalResponse({
    data: {
      info: {
        id: "msg_structured",
        role: "assistant",
        structured: { summary: "structured answer" },
      },
      parts: [{ type: "reasoning", text: "thinking" }],
    },
  }),
  '{"summary":"structured answer"}',
);

assert.equal(
  extractOpenCodeFinalResponse({
    data: {
      info: { id: "msg_tool_only", role: "assistant" },
      parts: [
        { type: "reasoning", text: "thinking" },
        { type: "tool", tool: "bash", input: { command: "cat src/secret.ts" }, output: "secret" },
      ],
    },
  }),
  "",
);

assert.equal(
  extractPiFinalResponse({
    data: {
      messages: [
        { role: "user", content: "Review the change." },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "thinking" },
            { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "src/foo.ts" } },
            { type: "text", text: "Final Pi response." },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "tool-1",
          toolName: "read",
          content: [{ type: "text", text: "tool output" }],
        },
      ],
    },
  }),
  "Final Pi response.",
);

assert.equal(
  extractPiFinalResponse({
    messages: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "first part" },
          { type: "toolCall", id: "tool-1", name: "bash", arguments: { command: "npm test" } },
          { type: "text", text: "second part" },
        ],
      },
    ],
  }),
  "first part\n\nsecond part",
);

assert.equal(
  extractPiFinalResponse({
    messages: [
      { role: "assistant", content: [{ type: "toolCall", id: "tool-1", name: "bash", arguments: {} }] },
      { role: "toolResult", toolCallId: "tool-1", toolName: "bash", content: "secret output" },
      { role: "bashExecution", command: "cat src/secret.ts", output: "secret output", timestamp: 1 },
    ],
  }),
  "",
);

assert.equal(
  extractPiProviderError({
    type: "agent_end",
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        errorMessage: "(0 , _piAi.streamSimpleOpenAIResponses) is not a function",
      },
    ],
  }),
  "(0 , _piAi.streamSimpleOpenAIResponses) is not a function",
);

assert.equal(
  extractPiStreamingText([
    {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }] },
      assistantMessageEvent: { type: "thinking_delta", delta: "hidden" },
    },
    {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "Final " }] },
      assistantMessageEvent: { type: "text_delta", delta: "Final " },
    },
    {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "Pi response." }] },
      assistantMessageEvent: { type: "text_delta", delta: "Pi response." },
    },
  ]),
  "Final Pi response.",
);

{
  const forgerelayBin = `${process.cwd()}/node_modules/.bin`;
  const userBin = "/home/user/.local/bin";
  assert.equal(
    removeForgeRelayNodeModulesBinFromPath([forgerelayBin, userBin].join(delimiter)),
    userBin,
  );

  const env = piCommandEnvironment({
    PATH: [forgerelayBin, userBin].join(delimiter),
  });

  assert.equal(env.PATH, userBin);
}

{
  const forgerelayBin = `${process.cwd()}/node_modules/.bin`;
  const env = piCommandEnvironment({
    PI_COMMAND: "/custom/pi",
    PATH: [forgerelayBin, "/home/user/.local/bin"].join(delimiter),
  });

  assert.equal(env.PATH, [forgerelayBin, "/home/user/.local/bin"].join(delimiter));
}
