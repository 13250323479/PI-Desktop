import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEventEnvelope, ContextCompactionRecord, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime, type AgentRuntimeOptions as DesktopRuntimeOptions } from "./runtime.js";
import { retainedTailForContext } from "./checkpoint-tail.js";
import { buildSessionContext } from "./session-context.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import { automaticCompactionThresholdFor, contextBudgetLimitsFor } from "./context-budget.js";

const history: UiMessage[] = [
  { id: "user-1", role: "user", content: "First historical goal", createdAt: "2026-11-01T00:00:00Z" },
  { id: "assistant-1", role: "assistant", content: "First result", status: "complete", createdAt: "2026-11-01T00:00:01Z" },
  { id: "user-2", role: "user", content: "Second historical goal", createdAt: "2026-11-01T00:00:02Z" },
  { id: "assistant-2", role: "assistant", content: "Second result", status: "complete", createdAt: "2026-11-01T00:00:03Z" },
];
const runtimes: DesktopAgentRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  vi.unstubAllGlobals();
});
function sse(text: string): Response {
  return new Response([
    { id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}
function fixture(overrides: Partial<DesktopRuntimeOptions> = {}) {
  const saved: ContextCompactionRecord[] = [];
  const events: AgentEventEnvelope[] = [];
  const call = vi.fn(async (method: string, params?: unknown) => {
    if (method === "session.appendCompaction") saved.push((params as { compaction: ContextCompactionRecord }).compaction);
    if (method === "project.instructions.resolve") return { entries: [] };
    return undefined;
  });
  const runtime = new DesktopAgentRuntime({
    host: { call } as DesktopRuntimeOptions["host"],
    sessionId: "mode-fixture", mode: "agent", contextCompactionMode: "codex", thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    provider: { id: "fixture", name: "Fixture", apiStyle: "completions", authKind: "none", apiKey: "", modelId: "fixture-model", supportsReasoning: false, supportedThinkingLevels: [], baseUrl: "http://127.0.0.1:1/v1", modelConfig: { source: "generic", name: "Fixture", baseUrl: "http://127.0.0.1:1/v1", reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 8_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } },
    history, onEvent: event => events.push(event), ...overrides,
  });
  runtimes.push(runtime);
  return { runtime, saved, events, call };
}
function capture(text = "HANDOFF_ONE") {
  const requests: Array<{ messages: Array<{ role: string; content: unknown }>; tools?: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    requests.push(request);
    const summary = JSON.stringify(request.messages.at(-1)).includes("CONTEXT CHECKPOINT COMPACTION") || JSON.stringify(request.messages).includes("<conversation>");
    return sse(summary ? text : "TURN_RESULT");
  }));
  return requests;
}

describe("context compaction mode user path", () => {
  it("manually compacts real provider messages, restores all users, and sends the summary once after reload", async () => {
    const requests = capture();
    const { runtime, saved } = fixture();
    await runtime.compactManually();
    expect(saved).toHaveLength(1);
    const checkpoint = saved[0]!;
    expect(checkpoint.details).toMatchObject({ compactionMode: "codex", generation: 1 });
    expect(checkpoint.retainedTail).toMatchObject([{ role: "user", content: "First historical goal" }, { role: "user", content: "Second historical goal" }]);
    expect(requests[0]?.tools).toBeUndefined();
    expect(requests[0]?.messages.filter(message => message.role !== "system").map(message => message.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("CONTEXT CHECKPOINT COMPACTION");
    const restored = fixture({ compaction: checkpoint });
    await restored.runtime.prompt("New goal", "new-user");
    const next = JSON.stringify(requests.at(-1));
    expect(next.split("HANDOFF_ONE")).toHaveLength(2);
    expect(next.indexOf("First historical goal")).toBeLessThan(next.indexOf("Second historical goal"));
    expect(next.indexOf("Second historical goal")).toBeLessThan(next.indexOf("HANDOFF_ONE"));
    expect(next.indexOf("HANDOFF_ONE")).toBeLessThan(next.indexOf("New goal"));
    await restored.runtime.compactManually();
    expect(JSON.stringify(requests.at(-1)).split("HANDOFF_ONE")).toHaveLength(2);
    expect(restored.saved.at(-1)?.details).toMatchObject({ compactionMode: "codex", generation: 2 });
  });

  it("applies a saved mode to an idle runtime and preserves the old checkpoint's projection", async () => {
    const requests = capture();
    const first = fixture();
    await first.runtime.compactManually();
    first.runtime.setContextCompactionMode("default");
    await first.runtime.prompt("Continue after switching", "new-user");
    expect(JSON.stringify(requests.at(-1))).toContain("First historical goal");
    await first.runtime.compactManually();
    expect(first.saved.at(-1)?.details).not.toHaveProperty("compactionMode", "codex");
    expect(JSON.stringify(requests.at(-1))).toContain("<conversation>");
  });

  it("stops a soft-threshold prompt after a Codex summary failure without a normal request or fallback", async () => {
    const requests = capture("");
    const { runtime, saved, events } = fixture({ history: [
      history[0]!, { ...history[1]!, usage: { inputTokens: 105_000, outputTokens: 100, totalTokens: 105_100 } },
    ] });
    await runtime.prompt("New task", "new-user");
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(request => JSON.stringify(request.messages.at(-1)).includes("CONTEXT CHECKPOINT COMPACTION"))).toBe(true);
    expect(saved).toEqual([]);
    const failed = events.map(envelope => envelope.event).find(event => event.type === "compaction_end");
    expect(failed).toMatchObject({ ok: false, tokensBefore: expect.any(Number) });
    const limits = contextBudgetLimitsFor({ contextWindow: 128_000, maxTokens: 8_000 });
    if (failed?.type === "compaction_end") {
      expect(failed.tokensBefore).toBeGreaterThanOrEqual(automaticCompactionThresholdFor(limits));
      expect(failed.tokensBefore).toBeLessThan(limits.hardLimit);
    }
    expect(events.map(envelope => envelope.event)).toContainEqual(expect.objectContaining({ type: "error", error: expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED" }) }));
  });

  it("does not install a fallback or replace the previous checkpoint when summary generation fails", async () => {
    const requests = capture();
    const first = fixture();
    await first.runtime.compactManually();
    const checkpoint = first.saved[0]!;
    const next = fixture({ compaction: checkpoint });
    await next.runtime.prompt("A new turn", "new-user");
    vi.stubGlobal("fetch", vi.fn(async () => sse("")));
    await expect(next.runtime.compactManually()).rejects.toMatchObject({ errorCode: "CONTEXT_COMPACTION_FAILED" });
    expect(next.saved).toEqual([]);
    expect(next.events.map(envelope => envelope.event)).toContainEqual(expect.objectContaining({ type: "compaction_end", ok: false }));
    expect(requests.length).toBeGreaterThan(0);
  });

  it("pins the mode during compaction and aborts without installing a checkpoint", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true });
      markStarted();
    })));
    const { runtime, saved, events } = fixture();
    const pending = runtime.compactManually();
    const rejected = expect(pending).rejects.toMatchObject({ errorCode: "CONTEXT_COMPACTION_FAILED" });
    await started;
    expect(() => runtime.setContextCompactionMode("default")).toThrow("active turn");
    await runtime.abort();
    await rejected;
    expect(saved).toEqual([]);
    expect(events.map(envelope => envelope.event)).toContainEqual(expect.objectContaining({
      type: "compaction_end", ok: false, error: expect.objectContaining({ code: "TURN_ABORTED" }),
    }));
    expect(() => runtime.setContextCompactionMode("default")).not.toThrow();
  });

  it("keeps the old checkpoint when Host rejects persistence", async () => {
    capture();
    const { runtime, saved } = fixture({ host: { call: vi.fn(async (method: string) => {
      if (method === "session.appendCompaction") throw new Error("fixture write failed");
      return undefined;
    }) } as DesktopRuntimeOptions["host"] });
    await expect(runtime.compactManually()).rejects.toMatchObject({ errorCode: "CONTEXT_COMPACTION_FAILED" });
    expect(saved).toEqual([]);
  });
});

describe("checkpoint mode compatibility", () => {
  const users = [{ role: "user", content: "earlier", timestamp: 1 }, { role: "user", content: "latest", timestamp: 2 }];
  it("uses stored Codex mode before the legacy completed-turn narrowing rule", () => {
    expect(retainedTailForContext(users, { compactionMode: "codex", retainedTailMode: "completed_turn" })).toEqual(users);
    expect(retainedTailForContext(users)).toEqual([users[1]]);
    expect(retainedTailForContext(users, { retainedTailMode: "completed_turn" })).toEqual([]);
  });
  it("projects historical users before the handoff and new entries after it", () => {
    const messages = buildSessionContext([{
      id: "checkpoint", parentId: null, seq: 1, type: "compaction", timestamp: 3, summary: "handoff", tokensBefore: 100,
      retainedTail: retainedTailForContext(users, { compactionMode: "codex" })!,
      details: { compactionMode: "codex" },
    }, { id: "new", parentId: "checkpoint", seq: 2, type: "message", timestamp: 4, message: { role: "user", content: "new", timestamp: 4 } }]).messages;
    const projected = JSON.stringify(convertToLlm(messages));
    expect(projected.indexOf("earlier")).toBeLessThan(projected.indexOf("latest"));
    expect(projected.indexOf("latest")).toBeLessThan(projected.indexOf("<summary>"));
    expect(projected.indexOf("handoff")).toBeLessThan(projected.lastIndexOf("new"));
  });
  it("preserves required reasoning signatures and the provider-valid replay order", () => {
    const entry = {
      id: "reasoning-checkpoint", parentId: null, seq: 1, type: "compaction" as const, timestamp: 3,
      summary: "handoff", tokensBefore: 100,
      retainedTail: retainedTailForContext(users, { compactionMode: "codex" })!,
      details: { compactionMode: "codex", retainedReasoning: [{
        thinking: "prior reasoning", text: "prior answer", thinkingSignature: "reasoning_text",
        api: "openai-completions", provider: "local", model: "local-model",
      }] },
    };
    const messages = buildSessionContext([entry], {
      api: "openai-completions", provider: "local", model: "local-model", requiresCompletionsReasoningReplay: true,
    }).messages;
    expect(messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user", "user"]);
    expect(messages[1]).toMatchObject({ api: "openai-completions", provider: "local", model: "local-model", content: expect.arrayContaining([
      expect.objectContaining({ type: "thinking", thinking: "prior reasoning", thinkingSignature: "reasoning_text" }),
    ]) });
    const switched = buildSessionContext([entry], {
      api: "anthropic-messages", provider: "anthropic", model: "claude", requiresCompletionsReasoningReplay: false,
    }).messages;
    expect(switched.map(message => message.role)).toEqual(["user", "user", "compactionSummary"]);
    expect(JSON.stringify(switched)).not.toContain("prior reasoning");
  });
});
