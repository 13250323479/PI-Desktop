import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  isContextOverflow,
  normalizeContext,
  retryAssistantCall,
  type Api,
  type Context,
  type Model,
  type Models,
  type ModelsSimpleStreamOptions,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { classifyAgentError } from "./agent-errors.js";
import { retainedUserMessageBudget, type ContextBudget } from "./context-budget.js";
import { truncateMessageToTail } from "./compaction-tail.js";
import {
  COMPACTION_SUMMARY_RETRY_POLICY,
  compactionSummaryInputLimit,
  compactionSummaryOutputBudget,
} from "./compaction-summary-input.js";
import { estimateOutputCapInputTokens, requestTranscript } from "./output-cap.js";
import { convertToLlm, textFromContent } from "./pi-runtime-messages.js";
import { CompactionError, type CompactResult, type Result, type RuntimeThinkingLevel } from "./pi-runtime-types.js";
import { dedupeToolCallMessages } from "./tool-call-dedupe.js";

/** Local handoff semantics from openai/codex 51957a2, not its remote compaction protocol. */
export const CODEX_COMPACTION_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.
Do not execute tools or continue the task. Distinguish completed requests from unfinished work and follow the newest user goal.`;

export type CodexCompactionRequest = {
  messages: AgentMessage[];
  systemPrompt?: string;
  model: Model<Api>;
  models: Models;
  budget: Pick<ContextBudget, "hardLimit" | "requestHeadroom">;
  tokensBefore: number;
  thinkingLevel?: RuntimeThinkingLevel;
  signal: AbortSignal;
  onInputTrimmed?: (omittedMessages: number) => void;
};

/** A call and all its answers are removed together, including intervening parallel calls. */
function inputGroups(messages: AgentMessage[]): number[][] {
  const groups: number[][] = [];
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]?.role === "system") continue;
    const start = index;
    let end = index;
    for (let cursor = start; cursor <= end; cursor++) {
      const message = messages[cursor];
      if (message?.role !== "assistant") continue;
      const calls = new Set(message.content.filter(block => block.type === "toolCall").map(block => block.id));
      if (calls.size === 0) continue;
      for (let resultIndex = cursor + 1; resultIndex < messages.length; resultIndex++) {
        const result = messages[resultIndex];
        if (result?.role === "toolResult" && calls.has(result.toolCallId)) end = Math.max(end, resultIndex);
      }
    }
    groups.push(Array.from({ length: end - start + 1 }, (_, offset) => start + offset)
      .filter(position => messages[position]?.role !== "system"));
    index = end;
  }
  return groups;
}

/**
 * Progressively remove the oldest complete exchange. System state, the latest
 * user goal, and the newest exchange remain available to the summarizer.
 */
export function trimOldestCodexInput(messages: AgentMessage[]): AgentMessage[] | undefined {
  const groups = inputGroups(messages);
  let latestUser = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") { latestUser = index; break; }
  }
  const removable = groups.slice(0, -1).find(group => !group.includes(latestUser));
  if (!removable) return undefined;
  const removed = new Set(removable);
  return messages.filter((_, index) => !removed.has(index));
}

function retainedUserText(message: UserMessage): UserMessage {
  return {
    role: "user",
    content: typeof message.content === "string" ? message.content : message.content
      .map(block => block.type === "text" ? block.text : `[${block.type} content omitted from checkpoint]`).join("\n"),
    timestamp: message.timestamp,
  };
}

/** Newest first selection, source-order replay, bounded using the CJK-aware request estimator. */
export function selectCodexRetainedUsers(
  messages: AgentMessage[],
  budget: Pick<ContextBudget, "hardLimit">,
): AgentMessage[] {
  let remaining = retainedUserMessageBudget(budget);
  const retained: AgentMessage[] = [];
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index--) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const user = retainedUserText(message);
    const tokens = estimateOutputCapInputTokens({ messages: [user] });
    const selected = tokens > remaining ? truncateMessageToTail(user, remaining) : user;
    const cost = estimateOutputCapInputTokens({ messages: [selected as UserMessage] });
    if (cost <= remaining) retained.unshift(selected);
    remaining = Math.max(0, remaining - Math.max(cost, tokens));
  }
  return retained;
}

function summaryContext(messages: AgentMessage[], systemPrompt?: string): Context {
  return {
    tools: [],
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    messages: convertToLlm([...messages.map(message => message.role === "system"
      ? { role: "system" as const, content: message.content, sections: message.sections, timestamp: message.timestamp }
      : message), {
      role: "user", content: [{ type: "text", text: CODEX_COMPACTION_PROMPT }], timestamp: 0,
    }]),
  };
}

function failure(message: string, aborted = false): Result<CompactResult> {
  return { ok: false, error: new CompactionError(aborted ? "aborted" : "summarization_failed", message) };
}

/** Generate a checkpoint candidate without modifying the conversation or executing tools. */
export async function generateCodexCompaction(input: CodexCompactionRequest): Promise<Result<CompactResult>> {
  let messages = dedupeToolCallMessages(input.messages).messages;
  let omittedMessages = 0;
  const outputBudget = compactionSummaryOutputBudget({
    requestHeadroom: input.budget.requestHeadroom, modelMaxTokens: input.model.maxTokens,
  });
  const inputLimit = Math.min(input.budget.hardLimit, compactionSummaryInputLimit({
    ...input.budget, modelMaxTokens: input.model.maxTokens,
  }));
  const options: ModelsSimpleStreamOptions = {
    maxTokens: outputBudget,
    signal: input.signal,
    cacheRetention: "none",
    disableContinuation: true,
    toolChoice: "none",
    ...(input.model.reasoning && input.thinkingLevel && input.thinkingLevel !== "off"
      ? { reasoning: input.thinkingLevel } : {}),
  };
  const trim = (): boolean => {
    const next = trimOldestCodexInput(messages);
    if (!next) return false;
    omittedMessages += messages.length - next.length;
    messages = next;
    input.onInputTrimmed?.(omittedMessages);
    return true;
  };
  for (;;) {
    if (input.signal.aborted) return failure("Context compaction was stopped", true);
    const context = summaryContext(messages, input.systemPrompt);
    if (estimateOutputCapInputTokens(requestTranscript(input.model, normalizeContext(context)), input.model) >= inputLimit) {
      if (trim()) continue;
      return failure("Codex summary input cannot fit the safe model budget without removing the active goal");
    }
    try {
      const response = await retryAssistantCall(
        () => input.models.completeSimple(input.model, context, options),
        COMPACTION_SUMMARY_RETRY_POLICY, input.signal,
      );
      if (input.signal.aborted || response.stopReason === "aborted") return failure("Context compaction was stopped", true);
      if (isContextOverflow(response, input.model.contextWindow)) {
        if (trim()) continue;
        return failure(response.errorMessage || "Codex summary exceeds the model context window");
      }
      if (response.stopReason === "error") return failure(response.errorMessage || "Codex summary request failed");
      if (response.stopReason === "length") return failure("Codex summary reached its output limit before completing the handoff");
      if (response.content.some(block => block.type === "toolCall")) return failure("Codex summary returned a tool call instead of a handoff");
      const text = textFromContent(response.content);
      if (!text.trim()) return failure("Codex summary returned empty summary text");
      return {
        ok: true,
        value: {
          summary: text,
          tokensBefore: input.tokensBefore,
          retainedTail: selectCodexRetainedUsers(input.messages, input.budget),
          usage: response.usage,
          details: { compactionMode: "codex", inputTrimmed: omittedMessages > 0, omittedMessages },
        },
      };
    } catch (error) {
      if (input.signal.aborted) return failure("Context compaction was stopped", true);
      if (classifyAgentError(error).code === "CONTEXT_TOO_LARGE" && trim()) continue;
      return failure(error instanceof Error ? error.message : String(error));
    }
  }
}
