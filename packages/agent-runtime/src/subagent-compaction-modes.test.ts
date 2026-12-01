import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextCompactionMode } from "@pi-desktop/shared";
import { Type } from "typebox";
import { CODEX_COMPACTION_PROMPT } from "./codex-compaction.js";
import { SubagentRun, type SubagentRunOptions } from "./subagent.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

type Request = {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
  tools?: unknown[];
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function respond(res: ServerResponse, model: string, text: string, tool = false) {
  const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model };
  const delta = tool
    ? { role: "assistant", tool_calls: [{ index: 0, id: "read-1", type: "function", function: { name: "Read", arguments: "{}" } }] }
    : { role: "assistant", content: text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: tool ? 15_000 : 10, completion_tokens: 5, total_tokens: tool ? 15_005 : 15 } })}\n\n`);
  res.end("data: [DONE]\n\n");
}
const seeded: AgentMessage[] = [
  { role: "user", content: "Earlier delegated goal", timestamp: 1 },
  { role: "assistant", api: "openai-completions", provider: "primary", model: "primary", timestamp: 2,
    content: [{ type: "text", text: "Earlier findings" }], stopReason: "stop",
    usage: { input: 15_000, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15_005,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
];
async function fixture(config: {
  summaryFailure?: boolean;
  abortOnSummary?: AbortController;
  failPrimaryNormal?: boolean;
  onSummary?: () => void;
} = {}) {
  const requests: Request[] = [];
  const summaries: Request[] = [];
  const normal: Request[] = [];
  const modelChanges: string[] = [];
  let reads = 0;
  let normalSuccesses = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const request = JSON.parse(raw) as Request;
    requests.push(request);
    const summary = !request.tools?.length;
    if (summary) {
      summaries.push(request);
      config.onSummary?.();
      if (config.abortOnSummary) {
        config.abortOnSummary.abort();
        res.end();
      } else if (config.summaryFailure) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid fixture credentials" } }));
      } else {
        respond(res, request.model, `Delegate handoff ${summaries.length}`);
      }
    } else {
      normal.push(request);
      if (config.failPrimaryNormal && request.model === "primary") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model not found" } }));
      } else {
        normalSuccesses++;
        respond(res, request.model, "Delegate completed.", normalSuccesses === 1);
      }
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close(error => error ? reject(error) : resolve());
  }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const provider = (modelId: string): RuntimeProviderConfig => ({
    id: modelId, name: modelId, modelId, baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiStyle: "openai-chat", apiKey: "fixture", authKind: "api_key_and_base_url",
    supportsReasoning: false, supportedThinkingLevels: ["off"],
    modelConfig: { source: "generic", name: modelId, baseUrl: `http://127.0.0.1:${address.port}/v1`,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 4_096 },
  });
  const options: SubagentRunOptions = {
    definition: { name: "worker", description: "Fixture delegate", tools: ["Read"], prompt: "Report findings", source: "user" },
    sessionId: "compaction-fixture", parentToolCallId: "task", task: "Current delegated goal", systemPrompt: "Delegate rules",
    provider: provider("primary"), thinkingLevel: "off", contextCompactionMode: "codex", initialMessages: seeded,
    signal: config.abortOnSummary?.signal,
    tools: [{ name: "Read", label: "Read", description: "Read fixture contents", parameters: Type.Object({}),
      execute: async () => { reads++; return { content: [{ type: "text", text: "Read exactly once" }], details: {} }; } }],
    fallbackModels: [{ key: "secondary/secondary", provider: provider("secondary") }],
    onModelChange: provider => modelChanges.push(provider.modelId), onEvent: () => {},
  };
  return { options, requests, summaries, normal, modelChanges, reads: () => reads };
}

describe("SubagentRun inherited compaction selection over real transport", () => {
  it("uses the inherited Codex snapshot for preflight and later summaries, then reports completed work", async () => {
    let changeParentPreference = () => {};
    const f = await fixture({ onSummary: () => changeParentPreference() });
    const run = new SubagentRun(f.options);
    changeParentPreference = () => { f.options.contextCompactionMode = "default"; };
    const result = await run.run();
    expect(result.status, result.error?.message).toBe("completed");
    expect(result.report).toBe("Delegate completed.");
    expect(result.contextCompactions).toBe(2);
    expect(result.contextDegraded).toBeUndefined();
    expect(result.usage?.outputTokens).toBe(20);
    expect(f.reads()).toBe(1);
    expect(f.summaries).toHaveLength(2);
    for (const summary of f.summaries) {
      expect(JSON.stringify(summary.messages.at(-1)?.content)).toContain(CODEX_COMPACTION_PROMPT.split("\n")[0]);
      expect(summary.tools).toBeUndefined();
    }
    expect(JSON.stringify(f.summaries[0])).not.toContain("Current delegated goal");
    expect(JSON.stringify(f.summaries[1]).split("Delegate handoff 1")).toHaveLength(2);
    expect(f.summaries[1].messages.some(message => message.role === "tool")).toBe(true);
    const firstNormal = JSON.stringify(f.normal[0]);
    expect(firstNormal.indexOf("Earlier delegated goal")).toBeLessThan(firstNormal.indexOf("Delegate handoff 1"));
    expect(firstNormal.indexOf("Delegate handoff 1")).toBeLessThan(firstNormal.indexOf("Current delegated goal"));
    expect(f.normal).toHaveLength(2);
    expect(f.modelChanges).toEqual([]);
  });

  it.each([undefined, "default"] as Array<ContextCompactionMode | undefined>)("keeps the %s delegate path on the existing summary algorithm", async contextCompactionMode => {
    const f = await fixture();
    const result = await new SubagentRun({ ...f.options, contextCompactionMode }).run();
    expect(result.status).toBe("completed");
    expect(result.contextCompactions).toBe(2);
    expect(f.reads()).toBe(1);
    expect(f.summaries).toHaveLength(2);
    expect(JSON.stringify(f.summaries)).not.toContain("CONTEXT CHECKPOINT COMPACTION");
    expect(JSON.stringify(f.normal[0]).indexOf("Delegate handoff 1")).toBeLessThan(JSON.stringify(f.normal[0]).indexOf("Earlier delegated goal"));
  });

  it.each(["preflight", "boundary"])("stops after a %s Codex summary failure without degradation or a fallback request", async phase => {
    const f = await fixture({ summaryFailure: true });
    const result = await new SubagentRun({ ...f.options, infiniteProviderRetry: true, initialMessages: phase === "preflight" ? seeded : [] }).run();
    expect(result.status).toBe("failed");
    expect(result.contextCompactions).toBeUndefined();
    expect(result.contextDegraded).toBeUndefined();
    expect(f.summaries).toHaveLength(1);
    expect(f.normal).toHaveLength(phase === "preflight" ? 0 : 1);
    expect(f.reads()).toBe(phase === "preflight" ? 0 : 1);
    expect(f.modelChanges).toEqual([]);
    expect(f.requests.every(request => request.model === "primary")).toBe(true);
  });

  it.each(["preflight", "boundary"])("aborts a %s summary without continuing or counting a compaction", async phase => {
    const f = await fixture({ abortOnSummary: new AbortController() });
    const result = await new SubagentRun({ ...f.options, initialMessages: phase === "preflight" ? seeded : [] }).run();
    expect(result.status).toBe("aborted");
    expect(result.contextCompactions).toBeUndefined();
    expect(result.contextDegraded).toBeUndefined();
    expect(f.normal).toHaveLength(phase === "preflight" ? 0 : 1);
    expect(f.modelChanges).toEqual([]);
  });

  it("preserves the authorized model fallback for normal provider failures after Codex compaction", async () => {
    const f = await fixture({ failPrimaryNormal: true });
    const result = await new SubagentRun(f.options).run();
    expect(result.status).toBe("completed");
    expect(result.modelId).toBe("secondary");
    expect(f.modelChanges).toEqual(["secondary"]);
    expect(f.reads()).toBe(1);
    expect(f.normal.map(request => request.model)).toEqual(["primary", "secondary", "secondary"]);
    expect(JSON.stringify(f.normal[1])).toContain("Delegate handoff 1");
    expect(f.summaries.map(request => request.model)).toEqual(["primary", "secondary"]);
  });
});
