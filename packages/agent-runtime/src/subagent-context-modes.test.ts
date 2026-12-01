import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Context, Model, Models, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ContextCompactionMode } from "@pi-desktop/shared";
import { buildProviderModel } from "./provider-binding.js";
import { automaticCompactionThresholdFor, contextBudgetFor, contextBudgetLimitsFor } from "./context-budget.js";
import { CODEX_COMPACTION_PROMPT } from "./codex-compaction.js";
import { createCodexCompactionSummaryMessage, createCompactionSummaryMessage, textFromContent } from "./pi-runtime-messages.js";
import { prepareDelegateTurnContext } from "./subagent-context.js";

const model: Model<Api> = {
  ...buildProviderModel({ id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] }),
  contextWindow: 32_000,
  maxTokens: 4_096,
};
const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
function assistant(text: string, input = 0): AssistantMessage {
  return {
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "text", text }], stopReason: "stop", timestamp: 2,
    usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}
const softTokens = Math.floor(contextBudgetLimitsFor(model).hardLimit * 0.92);
function history(): AgentMessage[] {
  return [user("Original task"), { ...assistant("Work completed", softTokens), stopReason: "toolUse",
    content: [{ type: "toolCall", id: "read-1", name: "Read", arguments: { path: "a.ts" } }] },
  { role: "toolResult", toolName: "Read", toolCallId: "read-1", content: [{ type: "text", text: "File contents" }], isError: false, timestamp: 3 }];
}
function fixture(respond: () => AssistantMessage = () => assistant("Fresh handoff")) {
  const requests: Context[] = [];
  const options: ModelsSimpleStreamOptions[] = [];
  const summaryModels = vi.fn(() => ({ completeSimple: async (_model: Model<Api>, context: Context, settings: ModelsSimpleStreamOptions) => {
    requests.push(context);
    options.push(settings);
    return respond();
  } }) as unknown as Models);
  const prepare = (overrides: Partial<Parameters<typeof prepareDelegateTurnContext>[0]> = {}) => prepareDelegateTurnContext({
    messages: history(), model, taskBrief: "Original task", retentionMode: "active_turn",
    contextCompactionMode: "codex", summaryModels, signal: new AbortController().signal, ...overrides,
  });
  return { prepare, requests, options, summaryModels };
}

describe("delegate context compaction modes", () => {
  it.each([undefined, "default", "codex"] as Array<ContextCompactionMode | undefined>)("keeps a short %s context without a summary request", async contextCompactionMode => {
    const f = fixture();
    expect(await f.prepare({ messages: [user("Small task")], contextCompactionMode })).toEqual({ kind: "unchanged" });
    expect(f.summaryModels).not.toHaveBeenCalled();
  });

  it.each([undefined, "default"] as Array<ContextCompactionMode | undefined>)("preserves %s summary-first retention and degraded recovery", async contextCompactionMode => {
    const success = await fixture().prepare({ contextCompactionMode });
    expect(success.kind).toBe("compacted");
    if (success.kind !== "compacted") throw new Error("Missing checkpoint");
    expect(success.messages.map(message => message.role)).toEqual(["compactionSummary", "user"]);
    expect(success.messages[0]).not.toHaveProperty("codexHandoff");
    const failed = await fixture(() => ({ ...assistant(""), stopReason: "error", errorMessage: "invalid api key" })).prepare({ contextCompactionMode });
    expect(failed.kind).toBe("degraded");
  });

  it("keeps ordered roles and only the current previous summary across successive Codex checkpoints", async () => {
    const f = fixture();
    const system: AgentMessage = { role: "system", content: "Delegate rules", timestamp: 0 };
    const messages = [system, createCompactionSummaryMessage("Obsolete checkpoint", 100, 0),
      user("Earlier task"), createCodexCompactionSummaryMessage("Current checkpoint", 100, 1), ...history()];
    const original = structuredClone(messages);
    const first = await f.prepare({ messages, retentionMode: "completed_turn", systemPrompt: "Delegate rules" });
    expect(first.kind).toBe("compacted");
    if (first.kind !== "compacted") throw new Error("Missing checkpoint");
    expect(first.messages.map(message => message.role)).toEqual(["user", "user", "compactionSummary"]);
    expect(first.messages.at(-1)).toMatchObject({ summary: "Fresh handoff", codexHandoff: true });
    const request = f.requests[0];
    expect(request.messages.map(message => message.role)).toEqual(["system", "user", "user", "user", "assistant", "toolResult", "user"]);
    expect(JSON.stringify(request)).not.toContain("Obsolete checkpoint");
    expect(JSON.stringify(request).split("Current checkpoint")).toHaveLength(2);
    expect(textFromContent(request.messages.at(-1)?.content)).toBe(CODEX_COMPACTION_PROMPT);
    expect(request.tools ?? []).toHaveLength(0);
    expect(f.options[0]).toMatchObject({ disableContinuation: true, cacheRetention: "none" });
    expect(messages).toEqual(original);

    const second = await f.prepare({ messages: [system, ...first.messages, assistant("More completed work", softTokens)] });
    expect(second.kind).toBe("compacted");
    expect(JSON.stringify(f.requests[1]).split("Fresh handoff")).toHaveLength(2);
    expect(JSON.stringify(f.requests[1])).not.toContain("Current checkpoint");
  });

  it("threads a Codex checkpoint once when a resumed delegate uses Default", async () => {
    const f = fixture();
    await f.prepare({ contextCompactionMode: "default", messages: [
      user("Earlier goal"), createCodexCompactionSummaryMessage("Prior Codex handoff", 100, 1), ...history(),
    ] });
    const prompt = JSON.stringify(f.requests[0]);
    expect(prompt).toContain("<previous-summary>");
    expect(prompt.split("Prior Codex handoff")).toHaveLength(2);
  });

  it.each(["provider", "empty", "length"])("stops on %s failure even at the soft threshold", async failure => {
    const messages = history();
    const budget = contextBudgetFor(model, messages);
    expect(budget.tokens).toBeGreaterThanOrEqual(automaticCompactionThresholdFor(budget));
    expect(budget.tokens).toBeLessThan(budget.hardLimit);
    const original = structuredClone(messages);
    const f = fixture(() => failure === "provider"
      ? { ...assistant(""), stopReason: "error", errorMessage: "invalid api key" }
      : { ...assistant(failure === "empty" ? "  " : "Incomplete handoff"), stopReason: failure === "length" ? "length" : "stop" });
    await expect(f.prepare({ messages })).rejects.toThrow("Codex context compaction failed");
    expect(messages).toEqual(original);
  });

  it("stops when the replacement plus pending request fails its budget recheck", async () => {
    await expect(fixture(() => assistant("s".repeat(100_000))).prepare()).rejects.toThrow("checkpoint exceeds the safe model budget");
    await expect(fixture().prepare({ additionalMessages: [user("x".repeat(100_000))] })).rejects.toThrow("checkpoint exceeds the safe model budget");
  });

  it.each([true, false])("propagates cancellation with signal aborted=%s without installing a checkpoint", async abortSignal => {
    const controller = new AbortController();
    const f = fixture(() => {
      if (abortSignal) controller.abort();
      return { ...assistant("Partial handoff"), stopReason: "aborted" };
    });
    await expect(f.prepare({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("passes signed reasoning and its tool exchange to the summarizer unchanged", async () => {
    const signed: AssistantMessage = { ...assistant("", softTokens), api: "anthropic-messages", stopReason: "toolUse", content: [
      { type: "thinking", thinking: "Signed reasoning", thinkingSignature: "opaque-provider-signature" },
      { type: "toolCall", id: "read-1", name: "Read", arguments: { path: "a.ts" } },
    ] };
    const f = fixture();
    const outcome = await f.prepare({ model: { ...model, api: "anthropic-messages" }, messages: [user("Task"), signed, history()[2]] });
    expect(f.requests[0].messages.find(message => message.role === "assistant")).toEqual(signed);
    expect(outcome.kind).toBe("compacted");
    if (outcome.kind !== "compacted") throw new Error("Missing checkpoint");
    expect(outcome.messages.map(message => message.role)).toEqual(["user", "compactionSummary"]);
  });

  it("keeps compatible reasoning replay in provider-valid order after the summary", async () => {
    const reasoningModel: Model<"openai-completions"> = { ...model, api: "openai-completions", compat: { requiresReasoningContentOnAssistantMessages: true } };
    const thought: AssistantMessage = { ...assistant("", softTokens), content: [
      { type: "thinking", thinking: "Plan already executed", thinkingSignature: "reasoning_content" },
      { type: "text", text: "Completed work" },
    ] };
    const f = fixture();
    const result = await f.prepare({ model: reasoningModel, messages: [user("Original task"), thought] });
    expect(result.kind).toBe("compacted");
    if (result.kind !== "compacted") throw new Error("Missing checkpoint");
    expect(result.messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user"]);
    expect(result.messages[1]).toMatchObject({ api: model.api, provider: model.provider, model: model.id, content: thought.content });
  });
});
