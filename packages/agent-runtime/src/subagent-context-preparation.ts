import type { Agent, AgentMessage, PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ContextCompactionMode, SubagentThinkingLevel } from "@pi-desktop/shared";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import type { UsageObserver } from "./request-usage.js";
import {
  delegateRetentionMode,
  delegateSummaryModels,
  prepareDelegateTurnContext,
} from "./subagent-context.js";

type ContextState = Pick<Agent["state"], "messages" | "model" | "systemPrompt" | "tools" | "thinkingLevel">;

/** Share the run snapshot and live model binding across preflight and loop boundaries. */
export function prepareSubagentContext(input: {
  state?: Partial<ContextState>;
  fallbackModel: () => Model<Api>;
  provider: RuntimeProviderConfig;
  sessionId: string;
  task: string;
  contextCompactionMode?: ContextCompactionMode;
  systemPrompt: string;
  tools: ContextState["tools"];
  thinkingLevel: SubagentThinkingLevel;
  onUsage: UsageObserver;
  signal: AbortSignal;
  turn?: PrepareNextTurnContext;
}) {
  const model = input.state?.model ?? input.fallbackModel();
  const preflight = input.turn === undefined;
  const messages = input.state?.messages ?? [];
  const additionalMessages: AgentMessage[] = preflight
    ? [{ role: "user", content: input.task, timestamp: Date.now() }]
    : [];
  return prepareDelegateTurnContext({
    messages: preflight ? messages.filter(message => message.role !== "system") : messages,
    additionalMessages,
    model,
    taskBrief: input.task,
    contextCompactionMode: input.contextCompactionMode,
    retentionMode: input.turn ? delegateRetentionMode(input.turn) : "active_turn",
    summaryModels: () => delegateSummaryModels(input.provider, model, input.sessionId, input.onUsage),
    systemPrompt: input.state?.systemPrompt ?? input.systemPrompt,
    tools: input.state?.tools ?? input.tools,
    retainTaskBriefOnDegradation: !preflight,
    thinkingLevel: input.state?.thinkingLevel ?? (input.thinkingLevel === "omit" ? "off" : input.thinkingLevel),
    signal: input.signal,
  });
}
