import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import {
  addSummaryUsage,
  compactionSummaryInputLimit,
  compactionSummaryOutputBudget,
  compactionSummaryReserveTokens,
  estimateSummaryPromptTokens,
  planSummaryChunks,
  reduceSummaryInput,
  type CompactionSummaryInput,
} from "./compaction-summary-input.js";
import type { CompactResult, CompactionPreparation, Result } from "./pi-runtime-types.js";

export type SummaryRequestBudget = { hardLimit: number; requestHeadroom: number };
type SummaryModelLimits = { maxTokens: number };

/** The single-request guard and the chunk planner must use the same input allowance. */
export function summaryInputExceedsBudget(
  input: CompactionSummaryInput,
  model: SummaryModelLimits,
  budget: SummaryRequestBudget,
): boolean {
  return estimateSummaryPromptTokens(input) >= compactionSummaryInputLimit({
    ...budget,
    modelMaxTokens: model.maxTokens,
  });
}

/** Try the unchanged prompt, then exactly one bounded reduction without removing messages. */
export function fitSummaryInputToBudget<T extends CompactionSummaryInput>(
  input: T,
  model: SummaryModelLimits,
  budget: SummaryRequestBudget,
): T | undefined {
  if (!summaryInputExceedsBudget(input, model, budget)) return input;
  const reduced = reduceSummaryInput(input);
  return reduced && !summaryInputExceedsBudget(reduced, model, budget) ? reduced : undefined;
}

/** Plan contiguous requests only after the single reduced input still does not fit. */
export function planChunkedSummary(
  input: CompactionSummaryInput,
  model: SummaryModelLimits,
  budget: SummaryRequestBudget,
): AgentMessage[][] | undefined {
  return planSummaryRequestChunks(reduceSummaryInput(input) ?? input, model, budget);
}

/** Shared chunk planning after each caller's existing input-fit decision. */
export function planSummaryRequestChunks(
  input: CompactionSummaryInput,
  model: SummaryModelLimits,
  budget: SummaryRequestBudget,
): AgentMessage[][] | undefined {
  return planSummaryChunks(input, {
    summaryInputLimit: compactionSummaryInputLimit({ ...budget, modelMaxTokens: model.maxTokens }),
    reserveTokens: compactionSummaryReserveTokens({
      previousSummary: input.previousSummary,
      outputBudget: compactionSummaryOutputBudget({
        requestHeadroom: budget.requestHeadroom,
        modelMaxTokens: model.maxTokens,
      }),
    }),
  });
}

/**
 * Chain summaries in source order. Only the last request owns the file list;
 * usage includes every successful request that contributed to the checkpoint.
 * The caller owns request headers, diagnostics, cancellation, and persistence.
 */
export async function runChunkedCompaction<T extends CompactionPreparation>(
  preparation: T,
  chunks: AgentMessage[][],
  request: (input: T) => Promise<Result<CompactResult>>,
): Promise<Result<CompactResult>> {
  let summary = preparation.previousSummary;
  let usage: Usage | undefined;
  let details: unknown;
  for (const [index, messages] of chunks.entries()) {
    const last = index === chunks.length - 1;
    const step = await request({
      ...preparation,
      messagesToSummarize: messages,
      turnPrefixMessages: [],
      isSplitTurn: false,
      previousSummary: summary,
      fileOps: last ? preparation.fileOps : { read: new Set(), written: new Set(), edited: new Set() },
    });
    if (!step.ok) return step;
    summary = step.value.summary;
    usage = addSummaryUsage(usage, step.value.usage);
    if (last) details = step.value.details;
  }
  return {
    ok: true,
    value: {
      summary: summary ?? "",
      tokensBefore: preparation.tokensBefore,
      usage,
      retainedTail: preparation.retainedTail,
      details,
    },
  };
}
