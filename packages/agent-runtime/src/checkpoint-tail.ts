import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isRecord } from "./agent-messages.js";
import { COMPACTION_RETAINED_TAIL_SHAPE, replayRetainedTail } from "./compaction-tail.js";

/** A checkpoint's projection is determined by its persisted mode, not today's settings. */
export function isCodexCompaction(details: unknown): boolean {
  return isRecord(details) && details.compactionMode === "codex";
}

/** Preserve legacy normalization and the two explicitly recorded retained-tail shapes. */
export function retainedTailForContext(value: unknown, details?: unknown): AgentMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (isCodexCompaction(details)) {
    return (replayRetainedTail(value) ?? []).filter(message => message.role === "user");
  }
  if (isRecord(details) && details.retainedTailShape === COMPACTION_RETAINED_TAIL_SHAPE) {
    return replayRetainedTail(value) ?? [];
  }
  const messages = value.filter(isRecord).filter(message => message.role === "user") as unknown as AgentMessage[];
  if (isRecord(details) && details.retainedTailMode === "completed_turn") return [];
  const latestUser = messages.at(-1);
  return latestUser ? [latestUser] : [];
}
