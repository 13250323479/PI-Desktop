import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Context, Models, ModelsSimpleStreamOptions, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { getCurrentTools, normalizeContext } from "@earendil-works/pi-ai";
import {
  CODEX_COMPACTION_PROMPT,
  generateCodexCompaction,
  selectCodexRetainedUsers,
  trimOldestCodexInput,
} from "./codex-compaction.js";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { createCompactionSummaryMessage } from "./pi-runtime-messages.js";
import { withCompactionRequestHeaders } from "./compaction-request.js";
import { estimateOutputCapInputTokens } from "./output-cap.js";

const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", modelId: "local-model", baseUrl: "http://127.0.0.1:1/v1",
  apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const model = { ...buildProviderModel(provider), contextWindow: 128_000, maxTokens: 8_192 };
const usage: Usage = {
  input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
function assistant(text: string): AssistantMessage {
  return { role: "assistant", api: model.api, provider: model.provider, model: model.id,
    timestamp: 1, stopReason: "stop", usage, content: [{ type: "text", text }] };
}
function toolCall(): AssistantMessage {
  return { ...assistant(""), stopReason: "toolUse", content: [
    { type: "toolCall", id: "a", name: "Read", arguments: { path: "a.ts" } },
    { type: "toolCall", id: "b", name: "Read", arguments: { path: "b.ts" } },
  ] };
}
const toolResult = (id: string): ToolResultMessage => ({
  role: "toolResult", toolCallId: id, toolName: "Read", timestamp: 1,
  isError: false, content: [{ type: "text", text: `Result ${id}` }],
});
function fixture(reply: (call: number, options?: ModelsSimpleStreamOptions) => AssistantMessage | Promise<AssistantMessage> = () => assistant("Finished work; next step: inspect tests.")) {
  const requests: Context[] = [];
  const options: Array<ModelsSimpleStreamOptions | undefined> = [];
  const completeSimple: Models["completeSimple"] = async (_model, context, opts) => {
    requests.push(structuredClone(context));
    options.push(opts);
    return reply(requests.length, opts);
  };
  const models = new Proxy(createProviderModels(provider, model), {
    get(target, key, receiver) { return key === "completeSimple" ? completeSimple : Reflect.get(target, key, receiver); },
  });
  return { requests, options, models };
}
const budget = { hardLimit: 100_000, requestHeadroom: 28_000 };
const request = (models: Models, messages: AgentMessage[] = [user("old request"), assistant("done"), user("current goal")]) => ({
  models, messages, model, budget, tokensBefore: 50_000, signal: new AbortController().signal,
});

afterEach(() => vi.useRealTimers());

describe("Codex local compaction", () => {
  it("sends chronological messages, prior summary once and a final handoff instruction without tools", async () => {
    const f = fixture();
    const previous = createCompactionSummaryMessage("Previous checkpoint", 100, 1);
    const messages = [previous, user("original goal"), toolCall(), toolResult("a"), toolResult("b"), user("newest goal")];
    const original = structuredClone(messages);
    const result = await generateCodexCompaction({ ...request(f.models, messages), systemPrompt: "Current rules" });
    expect(result.ok).toBe(true);
    expect(f.requests[0]?.messages.map(message => message.role)).toEqual([
      "user", "user", "assistant", "toolResult", "toolResult", "user", "user",
    ]);
    expect(f.requests[0]?.systemPrompt).toBe("Current rules");
    expect(JSON.stringify(f.requests[0]).match(/Previous checkpoint/g)).toHaveLength(1);
    expect(JSON.stringify(f.requests[0]?.messages.at(-1))).toContain(CODEX_COMPACTION_PROMPT.replaceAll("\n", "\\n"));
    expect(f.requests[0]?.tools).toEqual([]);
    expect(f.options[0]).toMatchObject({ cacheRetention: "none", disableContinuation: true });
    if (result.ok) {
      expect(result.value.retainedTail).toEqual([user("original goal"), user("newest goal")]);
      expect(result.value.details).toEqual({ compactionMode: "codex", inputTrimmed: false, omittedMessages: 0 });
      expect(result.value.usage).toEqual(usage);
    }
    expect(messages).toEqual(original);
  });

  it("clears historical system tool catalogs while preserving the instructions", async () => {
    const f = fixture();
    const state: AgentMessage = { role: "system", content: "Rules", sections: { current: "Keep this" }, timestamp: 1,
      toolsAdded: [{ name: "Write", description: "Write files", parameters: { type: "object" } }] };
    expect((await generateCodexCompaction(request(f.models, [state, user("goal")]))).ok).toBe(true);
    const projected = normalizeContext(f.requests[0]!);
    expect(getCurrentTools(projected.messages)).toEqual([]);
    expect(JSON.stringify(projected)).toContain("Keep this");
    expect(f.options[0]?.toolChoice).toBe("none");
    expect(state.toolsAdded).toHaveLength(1);
  });

  it("normalizes repeated completed tool identities before trimming and provider projection", async () => {
    const f = fixture();
    const call = toolCall();
    const result = await generateCodexCompaction(request(f.models, [user("goal"), call, toolResult("a"), toolResult("b"), call, toolResult("a"), toolResult("b"), user("next")]));
    expect(result.ok).toBe(true);
    const messages = f.requests[0]!.messages;
    const calls = messages.flatMap(message => message.role === "assistant" ? message.content.filter(block => block.type === "toolCall").map(block => block.id) : []);
    const results = messages.flatMap(message => message.role === "toolResult" ? [message.toolCallId] : []);
    expect(calls).toHaveLength(4);
    expect(new Set(calls.map(id => id.split("|")[0])).size).toBe(4);
    expect(results).toEqual(calls);
  });

  it("budgets folded system section replacements without dropping conversation history", async () => {
    const f = fixture();
    const states: AgentMessage[] = Array.from({ length: 4 }, (_, index) => ({
      role: "system", content: "", timestamp: index, sections: { instruction: `${index}:` + "x".repeat(12_000) },
    }));
    const result = await generateCodexCompaction({ ...request(f.models, [states[0]!, user("earlier"), ...states.slice(1), user("goal")]),
      budget: { hardLimit: 8_000, requestHeadroom: 8_000 } });
    expect(result.ok).toBe(true);
    expect(JSON.stringify(f.requests[0])).toContain("earlier");
    if (result.ok) expect(result.value.details).toMatchObject({ inputTrimmed: false, omittedMessages: 0 });
  });

  it("preserves provider custom headers and the session identity through the shared boundary", async () => {
    const f = fixture();
    const models = withCompactionRequestHeaders(f.models, { ...provider, headers: { "X-Team": "fixture" } }, "session-a");
    expect((await generateCodexCompaction(request(models))).ok).toBe(true);
    expect(f.options[0]).toMatchObject({ sessionId: "session-a", disableContinuation: true, headers: { "X-Team": "fixture" } });
  });

  it("trims complete parallel tool exchanges while preserving system state and the active goal", () => {
    const state: AgentMessage = { role: "system", content: "", sections: { state: "new rules" }, timestamp: 1 };
    const messages = [user("old"), toolCall(), state, toolResult("a"), toolResult("b"), user("goal"), assistant("latest")];
    const first = trimOldestCodexInput(messages);
    expect(first).toEqual(messages.slice(1));
    const second = trimOldestCodexInput(first ?? []);
    expect(second).toEqual([state, user("goal"), assistant("latest")]);
    expect(trimOldestCodexInput(second ?? [])).toBeUndefined();
    expect(messages).toHaveLength(7);
  });

  it("preflights oversized history, marks omissions and never sends an oversized summary", async () => {
    const f = fixture();
    const removed: number[] = [];
    const input = request(f.models, [user("old ".repeat(20_000)), user("current goal"), assistant("newest evidence")]);
    const result = await generateCodexCompaction({ ...input,
      budget: { hardLimit: 8_000, requestHeadroom: 8_000 }, onInputTrimmed: count => removed.push(count) });
    expect(result.ok).toBe(true);
    expect(f.requests).toHaveLength(1);
    expect(estimateOutputCapInputTokens(f.requests[0] ?? { messages: [] }, model)).toBeLessThan(8_000);
    expect(removed).toEqual([1]);
    if (result.ok) expect(result.value.details).toMatchObject({ inputTrimmed: true, omittedMessages: 1 });
  });

  it("reduces history after a provider context rejection without a chunking fallback", async () => {
    const f = fixture(call => call === 1
      ? { ...assistant(""), stopReason: "error", errorMessage: "maximum context length exceeded" }
      : assistant("Handoff"));
    const result = await generateCodexCompaction(request(f.models));
    expect(result.ok).toBe(true);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]!.messages.length).toBeLessThan(f.requests[0]!.messages.length);
    expect(JSON.stringify(f.requests[1])).not.toContain("old request");
    if (result.ok) expect(result.value.details).toMatchObject({ inputTrimmed: true });
  });

  it("terminates when the active goal alone cannot fit", async () => {
    const f = fixture();
    const result = await generateCodexCompaction({ ...request(f.models, [user("界".repeat(40_000))]),
      budget: { hardLimit: 8_000, requestHeadroom: 8_000 } });
    expect(result.ok).toBe(false);
    expect(f.requests).toHaveLength(0);
  });

  it.each([
    ["empty", assistant("")],
    ["output limit", { ...assistant("partial"), stopReason: "length" as const }],
    ["tools", toolCall()],
    ["authentication", { ...assistant(""), stopReason: "error" as const, errorMessage: "401 invalid API key" }],
    ["quota", { ...assistant(""), stopReason: "error" as const, errorMessage: "insufficient_quota" }],
  ])("reports %s as a failed summary without an installable checkpoint", async (_label, response) => {
    const f = fixture(() => response);
    const result = await generateCodexCompaction(request(f.models));
    expect(result.ok).toBe(false);
    expect(f.requests).toHaveLength(1);
    expect(result).not.toHaveProperty("value");
  });

  it("retries a transient error with the same prompt under the bounded retry policy", async () => {
    vi.useFakeTimers();
    const f = fixture(call => call === 1
      ? { ...assistant(""), stopReason: "error", errorMessage: "503 service unavailable" }
      : assistant("Handoff"));
    const pending = generateCodexCompaction(request(f.models));
    await vi.runAllTimersAsync();
    expect((await pending).ok).toBe(true);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0]).toEqual(f.requests[1]);
  });

  it("stops instead of endlessly retrying when every remaining exchange is protected", async () => {
    const f = fixture(() => ({ ...assistant(""), stopReason: "error", errorMessage: "maximum context length exceeded" }));
    const result = await generateCodexCompaction(request(f.models, [user("goal"), assistant("latest")]));
    expect(result.ok).toBe(false);
    expect(f.requests).toHaveLength(1);
  });

  it("honors cancellation before send and during an active request", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const f = fixture();
    const before = await generateCodexCompaction({ ...request(f.models), signal: stopped.signal });
    expect(before).toMatchObject({ ok: false, error: { code: "aborted" } });
    expect(f.requests).toHaveLength(0);
    const controller = new AbortController();
    const active = fixture((_call, options) => new Promise(resolve => {
      options?.signal?.addEventListener("abort", () => resolve({ ...assistant(""), stopReason: "aborted" }), { once: true });
    }));
    const pending = generateCodexCompaction({ ...request(active.models), signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, error: { code: "aborted" } });
    expect(active.requests).toHaveLength(1);
  });
});

describe("Codex retained user budget", () => {
  it("keeps recent users in source order and excludes assistants, tools and prior summaries", () => {
    const history = [user("first"), assistant("done"), user("second"), createCompactionSummaryMessage("older summary", 1, 1), toolResult("a")];
    expect(selectCodexRetainedUsers(history, budget)).toEqual([user("first"), user("second")]);
  });
  it.each([800, 40_000, 100_000])("bounds ASCII and CJK retention for hard budget %i", hardLimit => {
    for (const text of ["a".repeat(120_000), "界".repeat(30_000)]) {
      const retained = selectCodexRetainedUsers([user("older"), user(text)], { hardLimit });
      expect(retained.length).toBeGreaterThan(0);
      const cost = retained.reduce((sum, message) => sum + estimateOutputCapInputTokens({
        messages: [{ role: message.role, content: "content" in message ? message.content : "" }],
      }), 0);
      expect(cost).toBeLessThanOrEqual(Math.min(20_000, Math.floor(hardLimit / 2)));
      expect(JSON.stringify(retained)).toContain("checkpoint truncated");
    }
  });
});
