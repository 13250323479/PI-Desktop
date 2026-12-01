/** The compaction policy selected for the next Desktop-managed run. */
export type ContextCompactionMode = "default" | "codex";

export function isContextCompactionMode(value: unknown): value is ContextCompactionMode {
  return value === "default" || value === "codex";
}

/** Tolerate older or unknown persisted values without changing the shipped policy. */
export function resolveContextCompactionMode(value: unknown): ContextCompactionMode {
  return isContextCompactionMode(value) ? value : "default";
}
