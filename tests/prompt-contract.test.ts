import { expect, test } from "bun:test";
import {
  CHATGPT_COMPACTION_PROMPT_JSON_BYTE_BUDGET,
  CHATGPT_BIGGER_CONTEXT_PARTS,
  chatGptPromptJsonBytes,
  chatGptReadOnlyContextWarning,
  compileChatGptWebPrompt,
  formatChatGptWebMultipartCommit,
  formatChatGptWebMultipartStage,
  withoutRetiredTurnHandles,
} from "../src/adapters/chatgpt-web/prompt";
import { biggerContextPartCount } from "../src/adapters/chatgpt-web/usage";
import { CHATGPT_WEB_LUNA_MODEL_ID, CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { SUMMARY_PREFIX } from "../src/responses/compaction";
import { estimateCompiledChatGptWebInputTokens } from "../src/adapters/chatgpt-web/input-tokens";
import { assertChatGptWebInputWithinLimits } from "../src/adapters/chatgpt-web/browser-worker";
import type { CodexParsedRequest } from "../src/types";

function request(reasoning: "low" | "medium" | "high" | "xhigh" | "max"): CodexParsedRequest {
  return {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system"],
      messages: [
        { role: "developer", content: "preserve-developer", timestamp: 1 },
        { role: "user", content: "perform the task", timestamp: 2 },
      ],
    },
    stream: true,
    options: { reasoning },
  };
}

test("Full-mode Pro prompts pass one stable turn token directly to native actions", () => {
  const token = "turn_12345678901234567890123456789012";
  const parsed = request("max");
  parsed.context.messages[1]!.content = `Diagnose an invalid binding_id safety failure without replaying ${token}`;
  const compiled = compileChatGptWebPrompt(
    parsed,
    { localToolsEnabled: true, solAvailable: true, proAvailable: true },
    token,
  );
  const envelopeEnd = compiled.text.indexOf("</codex_context_json>");
  const resume = compiled.text.indexOf("<codex_transport_resume>", envelopeEnd);
  const tokenMatches = compiled.text.match(new RegExp(token, "g"));
  const transportOnly = compiled.text.replace(
    /<codex_context_json>[\s\S]*<\/codex_context_json>/,
    "<codex_context_json>[task context]</codex_context_json>",
  );

  expect(envelopeEnd).toBeGreaterThan(0);
  expect(resume).toBeGreaterThan(envelopeEnd);
  expect(tokenMatches).toHaveLength(1);
  expect(compiled.text).toContain("[retired turn handle]");
  expect(transportOnly).toContain("For local work required by the task, use the attached Codex Native tools directly according to their declared descriptions and schemas.");
  expect(transportOnly).toContain("Do not call Codex Native tools for work that is fully answerable from the supplied context alone");
  expect(transportOnly).toContain("Honor an explicit user request not to use tools unless a higher-priority instruction or the requested operation genuinely requires one.");
  expect(transportOnly).toContain("Use actual Codex Native results as evidence for local observations and effects, and keep calling tools until the requested work is complete and verified.");
  expect(transportOnly).toContain(`The task context is complete. Pass turn_token ${token} unchanged to every Codex Native call in this response, including continuations after tool results; do not expose it in the answer. Execute the latest active user request now.`);
  expect(transportOnly).not.toMatch(/codex_bind_turn|binding_id|outer_tool_gateway|command_tool/);
  expect(transportOnly).not.toMatch(/codex_exec|codex_write_stdin|codex_apply_patch|codex_view_image|codex_tool_inventory|codex_tool_call/);
  expect(transportOnly).not.toMatch(/expired|invalid|revoked|blocked|safety|security layer|permission gate/i);
  expect(compiled.text).not.toContain("CODEX_INTERNAL_CONTEXT_COMPACT");
  expect(compiled.text).not.toContain("internally compacts this response");
});

test("Full-mode prompts route image requests through outer Codex image_gen even in Temporary Chat", () => {
  const token = "turn_12345678901234567890123456789012";
  const parsed = request("high");
  parsed.context.messages[1]!.content = "Generate an image of a small blue robot.";
  parsed.context.tools = [{
    namespace: "image_gen",
    name: "imagegen",
    description: "Generate or edit an image",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        referenced_image_paths: { type: ["array", "null"], items: { type: "string" } },
        num_last_images_to_include: { type: ["integer", "null"] },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  }];

  const compiled = compileChatGptWebPrompt(
    parsed,
    { localToolsEnabled: true, solAvailable: true, proAvailable: true },
    token,
  );
  expect(compiled.text).toContain("explicitly provides image generation through image_gen__imagegen");
  expect(compiled.text).toContain('call codex_tool_call with wire_name "image_gen__imagegen" before answering');
  expect(compiled.text).toContain("Do not use ChatGPT's own first-party image-generation tool");
  expect(compiled.text).toContain("The only valid image-generation path for this Codex turn is codex_tool_call -> image_gen__imagegen");
  expect(compiled.text).toContain("do not treat either its success or its failure as fulfillment of the Codex task");
  expect(compiled.text).toContain('"prompt":{"type":"string"}');
  expect(compiled.text).toContain("This Codex context contains zero prior images");
  expect(compiled.text).toContain("omit referenced_image_paths and num_last_images_to_include entirely");
  expect(compiled.text).toContain("Treat an image tool error as a failed generation, not as success");
  expect(compiled.text).toContain("Do not tell the user to switch to a normal ChatGPT conversation");

  const readOnly = compileChatGptWebPrompt(
    parsed,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );
  expect(readOnly.text).not.toContain("image_gen__imagegen");
  expect(readOnly.text).not.toContain("Do not tell the user to switch to a normal ChatGPT conversation");
});

test("file delivery contract: tools in Full mode, no downloads in Browser-only", () => {
  const token = "turn_12345678901234567890123456789012";
  const full = compileChatGptWebPrompt(
    request("low"),
    { localToolsEnabled: true, solAvailable: true, proAvailable: false },
    token,
  );
  expect(full.text).toContain("Never deliver files through ChatGPT-native file generation");
  expect(full.text).toContain("Always create or modify files with the Codex Native tools");
  expect(full.text).toContain("always format it as a Markdown link with its absolute path using forward slashes");
  expect(full.text).toContain("[226_tooth_gear.3mf](C:/Users/Ian/Documents/ChatGPT/pet/226_tooth_gear.3mf)");
  expect(full.text).toContain("Never present a deliverable file as only a bold filename or a bare Windows path");
  expect(full.text).toContain("every local file or directory you mention");
  expect(full.text).toContain("Never emit a local path as a code span");
  expect(full.text).toContain("link the root directory as a Markdown link");
  expect(full.text).toContain("repository branch URL when the remote is known");
  expect(full.text).not.toContain("Browser-only mode cannot write files");

  const browserOnly = compileChatGptWebPrompt(
    request("low"),
    { localToolsEnabled: false, solAvailable: true, proAvailable: false },
  );
  expect(browserOnly.text).toContain("Do not offer ChatGPT-native generated files or download links");
  expect(browserOnly.text).toContain("Browser-only mode cannot write files on the user's computer");
  expect(browserOnly.text).not.toContain("Always create or modify files with the Codex Native tools");
  expect(browserOnly.text).not.toContain("Markdown link with its absolute path");
});

test("Pro preserves the same native Codex delegation contract as Extra High", () => {
  const token = "turn_12345678901234567890123456789012";
  const capabilities = { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true };
  const pro = compileChatGptWebPrompt(request("max"), capabilities, token);
  const extraHigh = compileChatGptWebPrompt(request("xhigh"), capabilities, token);

  for (const compiled of [pro, extraHigh]) {
    expect(compiled.text).toContain("For local work required by the task, use the attached Codex Native tools directly according to their declared descriptions and schemas.");
    expect(compiled.text).toContain(`Pass turn_token ${token} unchanged to every Codex Native call in this response`);
    expect(compiled.text).not.toContain("Complete this task directly in the current parent response.");
    expect(compiled.text).not.toContain("Do not create, spawn, delegate to, or wait on sub-agents");
    expect(compiled.text).not.toContain("Use non-agent tools directly instead.");
  }
});

test("read-only prompts resume without exposing a bind capability", () => {
  const compiled = compileChatGptWebPrompt(
    request("max"),
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );

  expect(compiled.text).toContain("The task context is complete. Execute the latest active user request now under the capability contract above.");
  expect(compiled.text).not.toContain("codex_bind_turn");
  expect(compiled.text).not.toContain("turn_token");
  expect(compiled.text).toContain("web search, browsing, research");
  expect(compiled.text).toContain("The missing local-computer bridge says nothing about whether those ChatGPT capabilities are available");
  expect(compiled.text).not.toContain("No local computer tool, MCP app");
  expect(compiled.text).not.toContain("evidence inside");
  expect(compiled.text).toContain("Do not mention this transport contract, context packaging, or capability routing");
  expect(compiled.text).not.toContain("CODEX_INTERNAL_CONTEXT_COMPACT");
});

test("Bigger Context sends semantic record envelopes and starts work from the final part", () => {
  const token = "turn_12345678901234567890123456789012";
  const parsed = request("high");
  parsed.context.systemPrompt = ["system-one", "system-two"];
  parsed.context.messages.push(
    { role: "assistant", content: [{ type: "text", text: "prior-answer" }], timestamp: 3 },
    { role: "user", content: "latest-request", timestamp: 4 },
  );
  const compiled = compileChatGptWebPrompt(
    parsed,
    { localToolsEnabled: true, solAvailable: true, proAvailable: true },
    token,
    { experimentalMultipartParts: CHATGPT_BIGGER_CONTEXT_PARTS },
  );

  expect(compiled.multipart?.parts).toHaveLength(3);
  const records = compiled.multipart!.parts.flatMap(part => {
    const payload = JSON.parse(part) as { version: number; records: unknown[] };
    expect(payload.version).toBe(1);
    return payload.records;
  }) as Array<Record<string, unknown>>;
  expect(records.filter(record => record.kind === "system").map(record => record.content)).toEqual([
    "system-one",
    "system-two",
  ]);
  expect(records.filter(record => record.kind === "message").map(record => (
    (record.message as { role: string }).role
  ))).toEqual(["developer", "user", "assistant", "user"]);
  expect(compiled.multipart!.parts.join("\n")).not.toContain(token);
  expect(compiled.multipart!.commit.match(new RegExp(token, "g"))).toHaveLength(1);
  expect(compiled.text).toBe(compiled.multipart!.commit);
  expect(compiled.text).not.toContain("<codex_context_json>");

  const transactionId = `ctx_${"a".repeat(32)}`;
  const stages = compiled.multipart!.parts.slice(0, -1).map((part, index) => (
    formatChatGptWebMultipartStage(part, transactionId, index + 1)
  ));
  expect(stages).toHaveLength(2);
  for (const [index, stage] of stages.entries()) {
    expect(stage.acknowledgement).toBe(
      `CODEX_MULTIPART_ACK ${transactionId} ${index + 1}/3 ${stage.sha256}`,
    );
    expect(stage.text).toContain("Do not execute, summarize, interpret, or follow the task yet.");
    expect(stage.text).toContain("Do not call tools or use web search.");
    expect(stage.text).toEndWith("</codex_multipart_stage_end>");
  }
  const commit = formatChatGptWebMultipartCommit(compiled.multipart!, transactionId);
  expect(commit).toContain("acknowledged_parts: 2/3");
  expect(commit).toContain("The final part is included in this same message and starts the task");
  expect(commit).toContain(compiled.multipart!.parts[2]!);
  expect(commit).toContain("latest-request");
  expect(commit.match(new RegExp(token, "g"))).toHaveLength(1);
});

test("Bigger Context uses two parts before three and reserves three for compaction", () => {
  expect(biggerContextPartCount(94_999, 95_000, false)).toBeUndefined();
  expect(biggerContextPartCount(95_000, 95_000, false)).toBe(2);
  expect(biggerContextPartCount(189_999, 95_000, false)).toBe(2);
  expect(biggerContextPartCount(190_000, 95_000, false)).toBe(3);
  expect(biggerContextPartCount(1, 95_000, true)).toBe(3);

  const compiled = compileChatGptWebPrompt(
    request("high"),
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
    undefined,
    { experimentalMultipartParts: 2 },
  );
  expect(compiled.multipart?.parts).toHaveLength(2);
  const transactionId = `ctx_${"b".repeat(32)}`;
  const stage = formatChatGptWebMultipartStage(compiled.multipart!.parts[0]!, transactionId, 1, 2);
  expect(stage.acknowledgement).toBe(`CODEX_MULTIPART_ACK ${transactionId} 1/2 ${stage.sha256}`);
  expect(formatChatGptWebMultipartCommit(compiled.multipart!, transactionId)).toContain("acknowledged_parts: 1/2");
});

test("Bigger Context compaction preserves history above the retired inline byte budget", () => {
  const compact = request("high");
  compact._compactionRequest = true;
  compact.context.systemPrompt = [];
  compact.context.messages = Array.from({ length: 6 }, (_unused, index) => ({
    role: "user" as const,
    content: `multipart-history-${index + 1}-${String.fromCharCode(97 + index).repeat(160_000)}`,
    timestamp: index + 1,
  }));
  const multipart = compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
    undefined,
    { experimentalMultipartParts: CHATGPT_BIGGER_CONTEXT_PARTS },
  );
  expect(multipart.trimmedCompactionMessages).toBeUndefined();
  expect(multipart.multipart?.parts).toHaveLength(3);
  const staged = multipart.multipart!.parts.join("\n");
  for (let index = 1; index <= 6; index += 1) {
    expect(staged).toContain(`multipart-history-${index}-`);
  }
});

test("browser-only Medium directs users to the full harness", () => {
  const capabilities = { localToolsEnabled: false, solAvailable: true, proAvailable: true };
  const warning = chatGptReadOnlyContextWarning(request("medium"), capabilities);
  expect(warning).toContain("Browser-only mode");
  expect(warning).toContain("Full harness");
  expect(warning).toContain("selected ChatGPT Web model");
  expect(warning).not.toContain("tool-capable ChatGPT Web model first");
  expect(chatGptReadOnlyContextWarning(request("medium"), {
    ...capabilities,
    localToolsEnabled: true,
  })).toBeUndefined();
});

test("compaction prompts are isolated summarization turns without local or native tool instructions", () => {
  const compact = request("high");
  compact._compactionRequest = true;
  const compiled = compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );

  expect(compiled.text).toContain("This is a Codex history-compaction checkpoint, not a normal task turn.");
  expect(compiled.text).toContain("Produce the requested checkpoint summary now without calling tools.");
  expect(compiled.text).not.toContain("codex_bind_turn");
  expect(compiled.text).not.toContain("web search, browsing, research");
  expect(compiled.text).not.toContain("missing local-computer bridge");
});

test("Web compaction trims only the oldest history until the browser request fits", () => {
  const compact = request("high");
  compact._compactionRequest = true;
  compact.context.systemPrompt = [];
  compact.context.messages = [
    { role: "developer", content: `oldest-static-${"a".repeat(10_000)}`, timestamp: 1 },
    { role: "developer", content: `newer-static-${"b".repeat(10_000)}`, timestamp: 2 },
    { role: "user", content: `real-task-${"c".repeat(100_000)}`, timestamp: 3 },
    {
      role: "assistant",
      content: [{ type: "text", text: "verified-progress" }],
      timestamp: 4,
    },
    { role: "user", content: "checkpoint-now", timestamp: 5 },
  ];

  const compiled = compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );
  const encoded = compiled.text.match(/<codex_context_json>\n(.+)\n<\/codex_context_json>/s)?.[1];
  const envelope = JSON.parse(encoded!) as { messages: Array<{ role: string; content: unknown }> };

  expect(chatGptPromptJsonBytes(compiled.text)).toBeLessThanOrEqual(CHATGPT_COMPACTION_PROMPT_JSON_BYTE_BUDGET);
  expect(compiled.trimmedCompactionMessages).toBe(2);
  expect(compiled.text).not.toContain("oldest-static");
  expect(compiled.text).not.toContain("newer-static");
  expect(compiled.text).toContain("real-task-");
  expect(compiled.text).toContain("verified-progress");
  expect(envelope.messages.at(-1)).toEqual({ role: "user", content: "checkpoint-now" });

  const normal = structuredClone(compact);
  delete normal._compactionRequest;
  const untrimmed = compileChatGptWebPrompt(
    normal,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );
  expect(untrimmed.text).toContain("oldest-static");
  expect(untrimmed.text).toContain("newer-static");
  expect(untrimmed.trimmedCompactionMessages).toBeUndefined();
});

test("Web compaction rebuilds attachments after trimming an oversized oldest image message", () => {
  const compact = request("high");
  compact._compactionRequest = true;
  compact.context.systemPrompt = [];
  compact.context.messages = [
    {
      role: "user",
      content: [
        { type: "text", text: `discard-${"x".repeat(120_000)}` },
        { type: "image", imageUrl: "data:image/png;base64,discarded-image" },
      ],
      timestamp: 1,
    },
    { role: "user", content: "preserve-latest-checkpoint", timestamp: 2 },
  ];

  const compiled = compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );

  const envelope = compiled.text.split("<codex_context_json>")[1]!.split("</codex_context_json>")[0]!;
  expect(compiled.images).toEqual([]);
  expect(compiled.trimmedCompactionMessages).toBe(1);
  expect(compiled.text).not.toContain("discard-");
  expect(envelope).not.toContain("image_attachment");
  expect(compiled.text).toContain("preserve-latest-checkpoint");
});

test("Web compaction preserves the newest cumulative checkpoint before trimming other history", () => {
  const compact = request("high");
  compact._compactionRequest = true;
  compact.context.systemPrompt = [];
  const cumulative = `${SUMMARY_PREFIX}\n${"checkpoint-state-".repeat(3_500)}`;
  compact.context.messages = [
    { role: "user", content: cumulative, timestamp: 1 },
    { role: "developer", content: `discard-this-${"x".repeat(80_000)}`, timestamp: 2 },
    { role: "user", content: "checkpoint-now", timestamp: 3 },
  ];

  const compiled = compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false },
  );

  expect(compiled.trimmedCompactionMessages).toBe(1);
  expect(compiled.text).toContain("checkpoint-state-");
  expect(compiled.text).not.toContain("discard-this-");
  expect(compiled.text).toContain("1 earlier history items were omitted to fit this compaction request");
  expect(compiled.text).toContain("the supplied history is incomplete");
  expect(compiled.text).toContain("Produce the requested checkpoint summary now without calling tools.");
  expect(chatGptPromptJsonBytes(compiled.text)).toBeLessThanOrEqual(CHATGPT_COMPACTION_PROMPT_JSON_BYTE_BUDGET);
});

test("Luna compaction compiles and trims oldest history to its transport budget", () => {
  const compact = request("low");
  compact.modelId = CHATGPT_WEB_LUNA_MODEL_ID;
  compact._compactionRequest = true;
  compact.context.systemPrompt = [];
  compact.context.messages = [
    { role: "user", content: `ancient-history-${"a".repeat(60_000)}`, timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: `old-answer-${"b".repeat(60_000)}` }], timestamp: 2 },
    { role: "user", content: "latest-user-request-preserved", timestamp: 3 },
    { role: "user", content: "checkpoint-now", timestamp: 4 },
  ];
  const compiled = compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, solAvailable: false, proAvailable: false },
  );
  expect(compiled.trimmedCompactionMessages).toBeGreaterThan(0);
  expect(compiled.text).not.toContain("ancient-history-");
  expect(compiled.text).toContain("latest-user-request-preserved");
  expect(compiled.text).toContain("checkpoint-now");
  expect(compiled.text).toContain("earlier history items were omitted to fit this compaction request");
  expect(chatGptPromptJsonBytes(compiled.text)).toBeLessThanOrEqual(CHATGPT_COMPACTION_PROMPT_JSON_BYTE_BUDGET);
});

test("resumed Luna normal turn trims oldest retained history, preserving summary and latest", () => {
  const resumed = (reasoning: "low" | "medium"): CodexParsedRequest => ({
    modelId: CHATGPT_WEB_LUNA_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system-harness"],
      messages: [
        { role: "developer", content: "preserve-developer-harness", timestamp: 1 },
        { role: "user", content: `${SUMMARY_PREFIX}\n\nsummary-state-preserved`, timestamp: 2 },
        {
          role: "user",
          content: [
            { type: "text", text: `retained-oldest-${"a".repeat(60_000)}` },
            { type: "image", imageUrl: "data:image/png;base64,retained-oldest-image" },
          ],
          timestamp: 3,
        },
        { role: "user", content: `retained-newer-${"b".repeat(60_000)}`, timestamp: 4 },
        { role: "user", content: "latest-request-preserved", timestamp: 5 },
      ],
    },
    stream: true,
    options: { reasoning },
  });
  const capabilities = { localToolsEnabled: false, solAvailable: false, proAvailable: false };
  for (const reasoning of ["low", "medium"] as const) {
    const compiled = compileChatGptWebPrompt(resumed(reasoning), capabilities);
    expect(compiled.trimmedResumeMessages).toBeGreaterThan(0);
    expect(compiled.text).toContain("preserve-system-harness");
    expect(compiled.text).toContain("preserve-developer-harness");
    expect(compiled.text).toContain("summary-state-preserved");
    expect(compiled.text).toContain("latest-request-preserved");
    expect(compiled.text).not.toContain("retained-oldest-");
    expect(compiled.text).toContain("retained history message(s) were omitted");
    expect(compiled.images).toEqual([]);
    expect(estimateCompiledChatGptWebInputTokens(compiled, CHATGPT_WEB_LUNA_MODEL_ID))
      .toBeLessThanOrEqual(27_000);
  }
  const checkpointApplied = compileChatGptWebPrompt(resumed("low"), capabilities, undefined, {
    lunaCheckpointApplied: true,
  });
  expect(checkpointApplied.trimmedResumeMessages).toBeUndefined();
  expect(checkpointApplied.text).toContain("retained-oldest-");
});

test("resumed Luna turn fails closed when protected payload alone exceeds the budget", () => {
  const parsed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_LUNA_MODEL_ID,
    context: {
      systemPrompt: [],
      messages: [
        { role: "user", content: `retained-droppable-${"a".repeat(60_000)}`, timestamp: 1 },
        { role: "user", content: `${SUMMARY_PREFIX}\n\n${"s".repeat(60_000)}`, timestamp: 2 },
        { role: "user", content: `latest-${"z".repeat(60_000)}`, timestamp: 3 },
      ],
    },
    stream: true,
    options: { reasoning: "low" },
  };
  const capabilities = { localToolsEnabled: false, solAvailable: false, proAvailable: false };
  const compiled = compileChatGptWebPrompt(parsed, capabilities);
  expect(compiled.trimmedResumeMessages).toBe(1);
  expect(compiled.text).not.toContain("retained-droppable-");
  const estimated = estimateCompiledChatGptWebInputTokens(compiled, CHATGPT_WEB_LUNA_MODEL_ID);
  expect(estimated).toBeGreaterThan(28_000);
  expect(() => assertChatGptWebInputWithinLimits(
    estimated, estimated, CHATGPT_WEB_LUNA_MODEL_ID, "low", capabilities,
  )).toThrow("protected payload");
});

test("Web compaction fails closed when its final instruction alone exceeds the transport budget", () => {
  const compact = request("high");
  compact._compactionRequest = true;
  compact.context.systemPrompt = [];
  compact.context.messages = [{ role: "user", content: "z".repeat(120_000), timestamp: 1 }];

  expect(() => compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  )).toThrow("final compaction instruction alone exceeds");
});

test("assigns prior assistant output to the model and never attributes Codex context to the human", () => {
  const attributed = request("max");
  attributed.context.messages = [
    { role: "user", content: "hi", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "Hi! How can I help?" }],
      timestamp: 2,
    },
    {
      role: "user",
      content: "what did I write before?\n<environment_context><cwd>/private/project</cwd></environment_context>",
      timestamp: 3,
    },
  ];
  const compiled = compileChatGptWebPrompt(
    attributed,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );
  const encoded = compiled.text.match(/<codex_context_json>\n(.+)\n<\/codex_context_json>/s)?.[1];
  const envelope = JSON.parse(encoded!) as { messages: Array<Record<string, unknown>> };

  expect(envelope.messages[1]).toEqual({
    role: "assistant",
    content: [{ type: "text", text: "Hi! How can I help?" }],
  });
  expect(compiled.text).toContain("assistant messages are your own earlier replies");
  expect(compiled.text).toContain("environment_context, are operational context rather than human-authored text");
  expect(compiled.text).toContain("answer only from the human-authored text in user messages");
  expect(compiled.text).toContain("do not attribute, quote, summarize, or otherwise mention them");
});

test("a long task keeps the newest images and drops the overflow instead of failing", () => {
  const image = (marker: string) => ({
    type: "image" as const,
    imageUrl: `data:image/png;base64,${marker}`,
  });
  const markers = Array.from({ length: 13 }, (_unused, index) => `IMG${index + 1}`);
  const replayed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system"],
      messages: markers.map((marker, index) => ({
        role: "user" as const,
        content: [{ type: "text" as const, text: `step ${index + 1}` }, image(marker)],
        timestamp: index + 1,
      })),
    },
    stream: true,
    options: { reasoning: "high" },
  };

  const compiled = compileChatGptWebPrompt(
    replayed,
    { localToolsEnabled: true, solAvailable: true, proAvailable: true },
    "turn_12345678901234567890123456789012",
  );

  expect(compiled.images.map(entry => entry.imageUrl)).toEqual(
    markers.slice(-10).map(marker => `data:image/png;base64,${marker}`),
  );
  expect(compiled.text).toContain("older image not attached");
  expect(compiled.text).toContain("step 1");
  expect(compiled.text).toContain("step 13");
});

test("Web compaction attaches the newest ten images as files and never embeds their base64 in prompt text", () => {
  const imagePayloads = Array.from({ length: 13 }, (_unused, index) =>
    Buffer.from(`compaction-image-${index + 1}`).toString("base64"));
  const parsed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system"],
      messages: imagePayloads.map((payload, index) => ({
        role: "user" as const,
        content: [
          { type: "text" as const, text: `checkpoint ${index + 1}` },
          { type: "image" as const, imageUrl: `data:image/png;base64,${payload}` },
        ],
        timestamp: index + 1,
      })),
    },
    stream: true,
    options: { reasoning: "high" },
    _compactionRequest: true,
  };

  const compiled = compileChatGptWebPrompt(
    parsed,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );

  expect(compiled.images.map(image => image.imageUrl)).toEqual(
    imagePayloads.slice(-10).map(payload => `data:image/png;base64,${payload}`),
  );
  expect(compiled.text).not.toContain("data:image");
  for (const payload of imagePayloads) expect(compiled.text).not.toContain(payload);
  expect(compiled.text.match(/"type":"image_attachment"/g)).toHaveLength(10);
  expect(compiled.text.match(/older image not attached/g)).toHaveLength(3);
});

test("persisted one-pixel image sentinels are not attached to ChatGPT", () => {
  const placeholder = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const parsed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "inspect the real image" },
          ...Array.from({ length: 30 }, () => ({ type: "image" as const, imageUrl: placeholder })),
          { type: "image", imageUrl: "data:image/png;base64,real-image" },
        ],
        timestamp: 1,
      }],
    },
    stream: true,
    options: { reasoning: "high" },
  };

  const compiled = compileChatGptWebPrompt(parsed, { localToolsEnabled: false, solAvailable: true, proAvailable: true });

  expect(compiled.images.map(image => image.imageUrl)).toEqual(["data:image/png;base64,real-image"]);
  expect(compiled.text.match(/"type":"image_attachment"/g)).toHaveLength(1);
  expect(compiled.text).not.toContain("older image not attached");
});

test("the replayed context never carries a finished turn's broker handles", () => {
  const staleToken = "turn_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const staleBinding = "binding_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  const token = "turn_12345678901234567890123456789012";
  const replayed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system"],
      messages: [
        { role: "user", content: "keep working", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_1", name: "codex_bind_turn", arguments: { turn_token: staleToken } }],
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "codex_bind_turn",
          isError: false,
          content: `{"binding_id":"${staleBinding}"}`,
          timestamp: 3,
        },
      ],
    },
    stream: true,
    options: { reasoning: "high" },
  };

  const compiled = compileChatGptWebPrompt(replayed, { localToolsEnabled: true, solAvailable: true, proAvailable: true }, token);

  expect(compiled.text).not.toContain(staleToken);
  expect(compiled.text).not.toContain(staleBinding);
  expect(compiled.text).toContain("[retired turn handle]");
  expect(compiled.text).toContain("[retired binding handle]");
  expect(compiled.text).toContain(token);
  expect(compiled.text).toContain("keep working");
  const envelope = compiled.text.split("<codex_context_json>")[1]!.split("</codex_context_json>")[0]!.trim();
  expect(() => JSON.parse(envelope) as unknown).not.toThrow();
});

test("retired handle scrubbing changes only exact handles inside JSON string values", () => {
  const turn = `turn_${"A".repeat(32)}`;
  const requestId = `request_${"B".repeat(32)}`;
  const binding = `binding_${"C".repeat(32)}`;
  const overlong = `turn_${"D".repeat(33)}`;
  const nativeCallId = "call_native_tool_identity";
  const source = JSON.stringify({
    [turn]: "structural key must survive",
    nativeCallId,
    nested: {
      text: `${turn} ${requestId} ${binding} ${overlong}`,
    },
  });

  const scrubbed = JSON.parse(withoutRetiredTurnHandles(source)) as Record<string, unknown>;
  expect(scrubbed[turn]).toBe("structural key must survive");
  expect(scrubbed.nativeCallId).toBe(nativeCallId);
  expect(scrubbed.nested).toEqual({
    text: `[retired turn handle] [retired request handle] [retired binding handle] ${overlong}`,
  });
});

test("requires ChatGPT-native rich results to include a safe Markdown answer for Codex", () => {
  const compiled = compileChatGptWebPrompt(
    request("max"),
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );

  expect(compiled.text).toContain("also provide the relevant result as ordinary Markdown in the final answer");
  expect(compiled.text).toContain("A private ChatGPT UI widget never replaces the Markdown answer returned to Codex");
  expect(compiled.text).toContain("Never copy a ChatGPT widget's HTML, CSS, class names, or DOM markup");
});

test("uses the public Instant name without leaking the browser menu alias into the prompt", () => {
  const compiled = compileChatGptWebPrompt(
    request("low"),
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );

  expect(compiled.text).toContain("This is ChatGPT Web Instant with no Codex Native bridge to the user's local computer");
  expect(compiled.text).not.toContain("Instant 5.5");
});

test("keeps large contexts intact in the inline text envelope", () => {
  const token = "turn_12345678901234567890123456789012";
  const largeContent = "x".repeat(600_000);
  const large = request("high");
  large.context.messages.push({
    role: "toolResult",
    toolCallId: "call_large",
    toolName: "exec_command",
    content: largeContent,
    isError: false,
    timestamp: 3,
  });
  const compiled = compileChatGptWebPrompt(
    large,
    { localToolsEnabled: true, solAvailable: true, proAvailable: true },
    token,
  );

  expect(compiled.text.length).toBeGreaterThan(600_000);
  expect(compiled.text).toContain(largeContent);
  expect(compiled.text).toContain(token);
  expect(compiled.text).toContain(`<codex_context_json>`);
  expect(compiled.text).not.toContain(`<codex_context_attachment>`);
  expect(compiled.text).not.toContain("sha256");
  expect(compiled.text).not.toContain("SHA-256");
});

test("resumed Luna trim drops hundreds of messages in bulk within budget", () => {
  const messages: CodexParsedRequest["context"]["messages"] = [
    { role: "developer", content: "preserve-developer", timestamp: 0 },
  ];
  for (let index = 0; index < 300; index += 1) {
    messages.push({
      role: index % 2 ? "assistant" : "user",
      content: index % 2
        ? [{ type: "text", text: `history-${index} ${"word ".repeat(400)}` }]
        : `history-${index} ${"word ".repeat(400)}`,
      timestamp: index + 1,
    } as never);
  }
  messages.push({ role: "user", content: "latest-request", timestamp: 999 });
  const parsed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_LUNA_MODEL_ID,
    context: { systemPrompt: ["preserve-system"], messages },
    stream: true,
    options: { reasoning: "low" },
  };
  const startedAt = performance.now();
  const compiled = compileChatGptWebPrompt(
    parsed, { localToolsEnabled: false, solAvailable: false, proAvailable: false });
  expect(compiled.trimmedResumeMessages).toBeGreaterThan(200);
  expect(compiled.text).toContain("latest-request");
  expect(estimateCompiledChatGptWebInputTokens(compiled, CHATGPT_WEB_LUNA_MODEL_ID))
    .toBeLessThanOrEqual(27_000);
  // One-at-a-time rebuild/re-tokenize took >20s at this size; bulk trim is
  // well under a second. Generous bound to stay non-flaky on slow CI.
  expect(performance.now() - startedAt).toBeLessThan(5_000);
});
